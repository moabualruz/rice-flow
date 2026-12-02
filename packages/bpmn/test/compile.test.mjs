import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { BpmnModdle } from 'bpmn-moddle';
import { BPMN_COMPILE_CODES, compileBpmn, compileCodeClass, FEEL_LANGUAGE, isCron, validateIr } from '../src/index.ts';
import { fakeJuel, fakeXPath } from './support/fake-languages.mjs';
import { standInFeel } from './support/feelin-compiler.mjs';

const options = { feel: standInFeel, resourceSha256: 'b'.repeat(64) };
const parse = async (xml) => {
  const { rootElement, warnings } = await new BpmnModdle().fromXML(xml);
  assert.deepEqual(
    warnings.map((warning) => warning.message),
    [],
  );
  return rootElement;
};
const allElements = readFileSync(new URL('./fixtures/all-elements.bpmn', import.meta.url), 'utf8');

/** A one-process model; `body` goes inside the process, `defs` sets definitions attributes. */
const model = (body, defs = '') => `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  id="d" targetNamespace="https://rice-flow.invalid/t" ${defs}><process id="p" isExecutable="true">${body}</process></definitions>`;
const FEEL_DEFS = `expressionLanguage="${FEEL_LANGUAGE}"`;
const codesOf = (result) => result.diagnostics.map((entry) => `${entry.code}@${entry.element ?? ''}`).sort();

test('the all-elements model compiles to a valid IR covering every element kind and event definition', async () => {
  const [result] = compileBpmn(await parse(allElements), options);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.bpmnProcessId, 'order');
  assert.equal(result.isExecutable, true);
  const ir = result.ir;
  assert.deepEqual(validateIr(ir), []);
  const element = (id) => ir.elements.find((entry) => entry.id === id);

  assert.deepEqual(
    new Set(ir.elements.map((entry) => entry.kind)),
    new Set(['startEvent', 'endEvent', 'intermediateCatch', 'intermediateThrow', 'boundaryEvent', 'task', 'gateway', 'subProcess', 'callActivity']),
  );
  assert.deepEqual(
    new Set(ir.elements.filter((entry) => entry.kind === 'gateway').map((entry) => entry.gatewayType)),
    new Set(['exclusive', 'parallel', 'inclusive', 'complex', 'eventBased']),
  );
  assert.deepEqual(
    new Set(ir.elements.filter((entry) => entry.kind === 'task').map((entry) => entry.taskType)),
    new Set(['service', 'send', 'receive', 'user', 'manual', 'script', 'businessRule', 'none']),
  );

  assert.equal(element('start').event.type, 'multiple');
  assert.deepEqual(
    element('start').event.definitions.map((definition) => definition.type),
    ['message', 'signal'],
  );
  assert.deepEqual(element('chargeTimeout').event, { type: 'timer', timer: { kind: 'duration', value: 'PT5M' } });
  assert.equal(element('chargeTimeout').interrupting, false);
  assert.equal(element('chargeFailed').interrupting, true);
  assert.equal(element('wait').event.timer.value.kind, 'expression');
  assert.equal(element('whenReady').event.type, 'conditional');
  assert.deepEqual(element('jump').event, { type: 'link', name: 'next', target: 'land' });
  assert.deepEqual(element('onCancelEnd').event, { type: 'compensation', activity: 'charge', waitForCompletion: true });
  assert.equal(element('onCancelStart').interrupting, false);
  assert.deepEqual(element('bookingCancel').event, { type: 'cancel' });
  assert.deepEqual(element('done').event, { type: 'terminate' });
  assert.deepEqual(element('fulfilEnd').event, { type: 'escalation', escalation: 'escLate' });

  const charge = element('charge');
  assert.equal(charge.compensation, 'refund');
  assert.equal(element('refund').isForCompensation, true);
  assert.equal(charge.loop.kind, 'multiInstance');
  assert.equal(charge.loop.sequential, true);
  assert.equal(charge.loop.body, 'charge#body');
  assert.equal(charge.loop.inputElement, 'item');
  assert.equal(charge.loop.inputCollection.source, 'items');
  assert.equal(charge.io.inputs[0].target, 'lineItems');
  assert.equal(charge.io.inputs[0].source.source, 'items');
  assert.deepEqual(element('retry').loop.testBefore, true);
  assert.equal(element('retry').loop.maximum, 3);
  assert.deepEqual(element('notify').binding, { kind: 'job', mode: 'job', type: 'script:javascript', retries: 3, headers: { script: 'console.log(1)' } });
  assert.equal(element('awaitAck').message, 'msgCancel');
  assert.deepEqual(element('ship').binding, { mode: 'latest' });
  assert.equal(element('choice').default, 'toManual');
  assert.equal(ir.flows.find((flow) => flow.id === 'toManual').isDefault, true);
  assert.equal(ir.flows.find((flow) => flow.id === 'f03').condition.source, 'total > 100');
  assert.equal(element('complexJoin').activation.source, '_activeTokens = 1');
  assert.deepEqual(element('extras').adHoc.ordering, 'sequential');
  assert.equal(element('extras').adHoc.cancelRemainingInstances, false);

  const scope = (id) => ir.scopes.find((entry) => entry.id === id);
  assert.equal(scope('order').kind, 'process');
  assert.equal(scope('fulfil').kind, 'subProcess');
  assert.equal(scope('booking').kind, 'transaction');
  assert.equal(scope('onCancel').kind, 'eventSubProcess');
  assert.equal(scope('extras').kind, 'adHocSubProcess');
  assert.deepEqual(scope('charge#body'), { id: 'charge#body', kind: 'multiInstanceBody', parent: 'order', owner: 'charge', elements: [], startEvents: [] });

  assert.deepEqual(
    ir.messages.map((message) => [message.id, message.name]),
    [
      ['msgCancel', 'order cancelled'],
      ['msgPaid', 'order paid'],
    ],
  );
  assert.deepEqual(ir.errors, [{ id: 'errCharge', code: 'CHARGE_FAILED', name: 'Charge failed' }]);
  assert.deepEqual(ir.escalations, [{ id: 'escLate', code: 'LATE', name: 'Late' }]);
  assert.deepEqual(ir.signals, [{ id: 'sigHalt', name: 'halt' }]);
  assert.deepEqual(ir.dataObjects, [{ id: 'itemsObject', scope: 'order', variable: 'items', isCollection: true }]);
  assert.deepEqual(ir.dataStores, [{ id: 'store', name: 'Ledger', capacity: 10, isUnlimited: false }]);
  assert.deepEqual(ir.collaboration.messageFlows, [{ id: 'mfPaid', source: 'partCustomer', target: 'receivePayment', message: 'msgPaid' }]);
  assert.equal(ir.source.resourceSha256, 'b'.repeat(64));
});

test('the IR hash is stable across separate parses and compiles', async () => {
  const [first] = compileBpmn(await parse(allElements), options);
  const [second] = compileBpmn(await parse(allElements), options);
  assert.equal(first.ir.sha256, second.ir.sha256);
  assert.deepEqual(first.ir, second.ir);
});

const flowWith = (condition, attributes = '') =>
  model(
    `<startEvent id="s"/><endEvent id="e"/><sequenceFlow id="f" sourceRef="s" targetRef="e"><conditionExpression xsi:type="tFormalExpression"${attributes}>${condition}</conditionExpression></sequenceFlow>`,
  );
const JUEL_BODY = ['$', '{approved}'].join('');
const withLanguages = { ...options, languages: { xpath: fakeXPath, juel: fakeJuel } };
const conditionOf = (result) => result.ir.flows.find((flow) => flow.id === 'f').condition;

test('an undeclared expression language is XPath per BPMN 2.0.2, compiled by the injected XPath compiler and pinned in the IR', async () => {
  const [result] = compileBpmn(await parse(flowWith("bpmn:getDataObject('ok')")), withLanguages);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual({ kind: conditionOf(result).kind, result: conditionOf(result).result }, { kind: 'xpath', result: 'boolean' });
  assert.deepEqual(result.ir.evaluators, { xpath: fakeXPath.identity });
  const [feel] = compileBpmn(await parse(flowWith('ok')), { ...withLanguages, defaultExpressionLanguage: FEEL_LANGUAGE });
  assert.deepEqual(feel.diagnostics, []);
  assert.equal(conditionOf(feel).kind, 'expression');
  assert.equal(feel.ir.evaluators, undefined);
});

test('namespace declarations reach XPath programs', async () => {
  const xml = flowWith("m:getDataObject('ok')").replace('id="d"', 'id="d" xmlns:m="http://www.omg.org/spec/BPMN/20100524/MODEL"');
  const [result] = compileBpmn(await parse(xml), withLanguages);
  assert.equal(conditionOf(result).namespaces.m, 'http://www.omg.org/spec/BPMN/20100524/MODEL');
});

const warnings = [
  ['a Camunda 8 = body is FEEL', flowWith('= amount &gt; 3'), 'expression', ['bpmn.expression.language-inferred@f']],
  ['a $-brace body is JUEL', flowWith(JUEL_BODY), 'juel', ['bpmn.expression.language-inferred@f']],
  ['an undeclared non-XPath body is FEEL', flowWith('Vacation Approval = "Approved"'), 'expression', ['bpmn.expression.language-inferred@f']],
  [
    'a DMN MODEL literal expression unwraps to FEEL',
    flowWith(
      '&lt;dmn:literalExpression xmlns:dmn="https://www.omg.org/spec/DMN/20191111/MODEL/" expressionLanguage="https://www.omg.org/spec/DMN/20191111/FEEL/"&gt;&lt;dmn:text&gt;x &amp;gt; 1&lt;/dmn:text&gt;&lt;/dmn:literalExpression&gt;',
      ' language="https://www.omg.org/spec/DMN/20191111/MODEL/"',
    ),
    'expression',
    ['bpmn.expression.language-inferred@f'],
  ],
  ['a body valid in no language is unevaluable', flowWith("Service Level == 'Premium'"), 'unevaluable', ['bpmn.expression.unevaluable@f']],
  ['a language no compiler handles is unevaluable', flowWith('x', ' language="http://groovy.codehaus.org/"'), 'unevaluable', ['bpmn.expression.unevaluable@f']],
];

for (const [label, xml, kind, expected] of warnings) {
  test(`compiles with a warning: ${label}`, async () => {
    const [result] = compileBpmn(await parse(xml), withLanguages);
    assert.deepEqual(codesOf(result), expected);
    for (const entry of result.diagnostics) assert.equal(entry.severity, 'warning');
    assert.equal(conditionOf(result).kind, kind);
    // Camunda 7 coerces a JUEL condition to boolean.
    if (kind === 'juel') assert.equal(conditionOf(result).expectedType, 'boolean');
  });
}

test('the DMN literal expression text is decoded before compiling', async () => {
  const xml = flowWith(
    '&lt;dmn:literalExpression xmlns:dmn="https://www.omg.org/spec/DMN/20191111/MODEL/"&gt;&lt;dmn:text&gt;x &amp;gt; 1&lt;/dmn:text&gt;&lt;/dmn:literalExpression&gt;',
    ' language="https://www.omg.org/spec/DMN/20191111/MODEL/"',
  );
  const [result] = compileBpmn(await parse(xml), withLanguages);
  assert.equal(conditionOf(result).source, 'x > 1');
});

test('empty conditions are no condition, empty timers and conditions never fire, each with a warning', async () => {
  const xml = model(
    '<startEvent id="s"/><endEvent id="e"/><sequenceFlow id="f" sourceRef="s" targetRef="e"><conditionExpression xsi:type="tFormalExpression"/></sequenceFlow>' +
      '<intermediateCatchEvent id="t1"><timerEventDefinition><timeDate/></timerEventDefinition></intermediateCatchEvent>' +
      '<intermediateCatchEvent id="t2"><timerEventDefinition/></intermediateCatchEvent>' +
      '<intermediateCatchEvent id="c"><conditionalEventDefinition><condition xsi:type="tFormalExpression"/></conditionalEventDefinition></intermediateCatchEvent>',
    FEEL_DEFS,
  );
  const [result] = compileBpmn(await parse(xml), withLanguages);
  assert.deepEqual(codesOf(result), ['bpmn.expression.empty-ignored@c', 'bpmn.expression.empty-ignored@f', 'bpmn.timer.never-fires@t1', 'bpmn.timer.never-fires@t2']);
  const element = (id) => result.ir.elements.find((entry) => entry.id === id);
  assert.equal(conditionOf(result), undefined);
  assert.deepEqual(element('t1').event, { type: 'timer', timer: { kind: 'date' } });
  assert.deepEqual(element('t2').event, { type: 'timer', timer: {} });
  assert.deepEqual(element('c').event, { type: 'conditional' });
});

test('a producer can ask for errors instead of unevaluable programs, and JUEL needs a JUEL compiler', async () => {
  const [strict] = compileBpmn(await parse(flowWith('a &gt;', ' language="https://www.omg.org/spec/DMN/20191111/FEEL/"')), { ...withLanguages, onInvalidExpression: 'error' });
  assert.deepEqual(codesOf(strict), ['bpmn.expression.syntax@f']);
  assert.equal(strict.ir, undefined);
  const [noJuel] = compileBpmn(await parse(flowWith(JUEL_BODY)), { ...options, languages: { xpath: fakeXPath } });
  assert.deepEqual(codesOf(noJuel), ['bpmn.expression.language@f']);
  assert.equal(noJuel.ir, undefined);
});

const failing = [
  ['a conditional event with no condition', `<intermediateCatchEvent id="c"><conditionalEventDefinition/></intermediateCatchEvent>`, ['bpmn.condition.missing@c']],
  [
    'a timer value that is neither an ISO 8601 literal nor a valid expression',
    '<startEvent id="s"><timerEventDefinition><timeCycle xsi:type="tFormalExpression">@@@ not a timer</timeCycle></timerEventDefinition></startEvent>',
    ['bpmn.timer.value@s'],
  ],
  ['a call activity with no called element', `<callActivity id="c"/>`, ['bpmn.call.called-element-missing@c']],
  ['a script with no format', `<scriptTask id="t"><script>x</script></scriptTask>`, ['bpmn.script.format-missing@t']],
  ['an unresolved link', `<intermediateThrowEvent id="l"><linkEventDefinition name="nowhere"/></intermediateThrowEvent>`, ['bpmn.link.unresolved@l']],
  [
    'a sequence flow crossing into a subprocess',
    `<startEvent id="s"/><subProcess id="sp"><task id="inner"/></subProcess><sequenceFlow id="f" sourceRef="s" targetRef="inner"/>`,
    ['bpmn.flow.cross-scope@f'],
  ],
  ['a choreography task inside a process', `<choreographyTask id="ct" initiatingParticipantRef="x"/>`, ['bpmn.element.unsupported@ct']],
];

for (const [label, body, expected] of failing) {
  test(`fails with a stable code: ${label}`, async () => {
    const [result] = compileBpmn(await parseLenient(model(body, FEEL_DEFS)), withLanguages);
    assert.deepEqual(codesOf(result), expected);
    assert.equal(result.ir, undefined);
    for (const entry of result.diagnostics) assert.ok(compileCodeClass(entry.code), `${entry.code} is a documented code`);
  });
}

async function parseLenient(xml) {
  return (await new BpmnModdle().fromXML(xml)).rootElement;
}

test('every code is documented with a class, and codes are unique', () => {
  const codes = Object.values(BPMN_COMPILE_CODES).map((entry) => entry.code);
  assert.equal(new Set(codes).size, codes.length);
  for (const entry of Object.values(BPMN_COMPILE_CODES)) assert.match(entry.class, /^(expression|value|structure|warning)$/);
});

test('a non-executable process still compiles and reports isExecutable', async () => {
  const xml = model('<startEvent id="s"/>', FEEL_DEFS).replace('isExecutable="true"', 'isExecutable="false"');
  const [result] = compileBpmn(await parse(xml), options);
  assert.equal(result.isExecutable, false);
  assert.ok(result.ir);
});

test('a definitions tree of the wrong type is refused', () => {
  const [result] = compileBpmn({ $type: 'dmn:Definitions' }, options);
  assert.deepEqual(codesOf(result), ['bpmn.element.unsupported@']);
});

test('token quantities and instantiating receive tasks are carried into the IR', async () => {
  const xml = model('<task id="t" startQuantity="2" completionQuantity="3"/><receiveTask id="r" instantiate="true"/><task id="plain" startQuantity="1"/>', FEEL_DEFS);
  const [result] = compileBpmn(await parse(xml), options);
  assert.deepEqual(result.diagnostics, []);
  const element = (id) => result.ir.elements.find((entry) => entry.id === id);
  assert.equal(element('t').startQuantity, 2);
  assert.equal(element('t').completionQuantity, 3);
  assert.equal(element('r').instantiate, true);
  assert.equal('startQuantity' in element('plain'), false);
});

test('multi-instance behavior event definitions are refused with a stable code', async () => {
  const xml = model(
    '<task id="t"><multiInstanceLoopCharacteristics behavior="Complex"><complexBehaviorDefinition id="cb"><condition xsi:type="tFormalExpression">true</condition></complexBehaviorDefinition></multiInstanceLoopCharacteristics></task>',
    FEEL_DEFS,
  );
  const [result] = compileBpmn(await parseLenient(xml), options);
  assert.deepEqual(codesOf(result), ['bpmn.attribute.unsupported@t']);
});

test('ISO 8601 timer literals stay static values in FEEL definitions; other bodies compile as FEEL', async () => {
  const timers = [
    ['td', 'timeDate', '2026-03-01T09:00:00Z', 'date'],
    ['u', 'timeDuration', 'PT1H30M', 'duration'],
    ['c', 'timeCycle', 'R3/PT10M', 'cycle'],
  ];
  const body = timers
    .map(
      ([id, key, value]) =>
        `<intermediateCatchEvent id="${id}"><timerEventDefinition><${key} xsi:type="tFormalExpression">${value}</${key}></timerEventDefinition></intermediateCatchEvent>`,
    )
    .join('');
  const [result] = compileBpmn(
    await parse(
      model(
        `${body}<intermediateCatchEvent id="x"><timerEventDefinition><timeDuration xsi:type="tFormalExpression">delay</timeDuration></timerEventDefinition></intermediateCatchEvent>`,
        FEEL_DEFS,
      ),
    ),
    options,
  );
  assert.deepEqual(result.diagnostics, []);
  const event = (id) => result.ir.elements.find((entry) => entry.id === id).event;
  for (const [id, , value, kind] of timers) assert.deepEqual(event(id), { type: 'timer', timer: { kind, value } });
  assert.equal(event('x').timer.value.kind, 'expression');
});

test('a correlation subscription binding gives the message its correlation key (BPMN key-based correlation)', async () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  id="d" targetNamespace="https://rice-flow.invalid/t" ${FEEL_DEFS}>
  <message id="m_paid" name="paid"/>
  <message id="m_other" name="other"/>
  <correlationProperty id="cp_order" name="orderId">
    <correlationPropertyRetrievalExpression messageRef="m_paid"><messagePath xsi:type="tFormalExpression">orderId</messagePath></correlationPropertyRetrievalExpression>
  </correlationProperty>
  <collaboration id="c"><participant id="pp" processRef="p"/><correlationKey id="ck" name="order"><correlationPropertyRef>cp_order</correlationPropertyRef></correlationKey></collaboration>
  <process id="p" isExecutable="true">
    <startEvent id="s"/><receiveTask id="r" messageRef="m_paid"/><receiveTask id="o" messageRef="m_other"/><endEvent id="e"/>
    <sequenceFlow id="f1" sourceRef="s" targetRef="r"/><sequenceFlow id="f2" sourceRef="r" targetRef="o"/><sequenceFlow id="f3" sourceRef="o" targetRef="e"/>
    <correlationSubscription id="cs" correlationKeyRef="ck">
      <correlationPropertyBinding id="cpb" correlationPropertyRef="cp_order"><dataPath xsi:type="tFormalExpression">order.id</dataPath></correlationPropertyBinding>
    </correlationSubscription>
  </process>
</definitions>`;
  const [result] = compileBpmn(await parse(xml), options);
  assert.deepEqual(result.diagnostics, []);
  const message = (id) => result.ir.messages.find((m) => m.id === id);
  assert.equal(message('m_paid').correlationKey.source, 'order.id');
  assert.equal(message('m_other').correlationKey, undefined);
});

test('plan C5 default bindings: plain service and business rule tasks are jobs, plain user tasks are user tasks', async () => {
  const xml = model('<serviceTask id="svc"/><businessRuleTask id="rule"/><userTask id="human"/><sendTask id="notify"/><task id="plain"/>', FEEL_DEFS);
  const [result] = compileBpmn(await parse(xml), options);
  const element = (id) => result.ir.elements.find((entry) => entry.id === id);
  assert.deepEqual(element('svc').binding, { kind: 'job', mode: 'job', type: 'svc', retries: 3, headers: {} });
  assert.deepEqual(element('rule').binding, { kind: 'job', mode: 'job', type: 'rule', retries: 3, headers: {} });
  assert.deepEqual(element('human').binding, { kind: 'userTask', headers: {} });
  assert.deepEqual(element('notify').binding, { kind: 'job', mode: 'job', type: 'notify', retries: 3, headers: {} });
  assert.equal(element('plain').binding, undefined);
  const [withMessage] = compileBpmn(await parse(model('<sendTask id="send" messageRef="m"/>', FEEL_DEFS).replace('<process', '<message id="m" name="shipped"/><process')), options);
  assert.equal(withMessage.ir.elements.find((entry) => entry.id === 'send').binding, undefined);
  const [off] = compileBpmn(await parse(xml), { ...options, defaultTaskBindings: false });
  assert.equal(off.ir.elements.find((entry) => entry.id === 'svc').binding, undefined);
});

test('a cron timeCycle (Quartz and Spring, five to seven fields) compiles to a cron timer', async () => {
  const cycles = ['0/5 0/1 * 1/1 * ?', '0 0 9-17 * * MON-FRI', '*/15 * * * *', '0 0 12 ? * WED 2027', '0 15 10 L * ?', '0 15 10 ? * 6#3'];
  const xml = model(
    cycles
      .map((cycle, index) => `<startEvent id="s${index}"><timerEventDefinition><timeCycle xsi:type="tFormalExpression">${cycle}</timeCycle></timerEventDefinition></startEvent>`)
      .join(''),
    FEEL_DEFS,
  );
  const [result] = compileBpmn(await parse(xml), options);
  assert.deepEqual(result.diagnostics, []);
  cycles.forEach((cycle, index) => {
    assert.deepEqual(result.ir.elements.find((entry) => entry.id === `s${index}`).event.timer, { kind: 'cycle', value: cycle, syntax: 'cron' });
  });
  for (const notCron of ['R/PT1H', '* * * *', 'every five minutes now ok']) assert.equal(isCron(notCron), false, notCron);
  assert.deepEqual(validateIr(result.ir), []);
});

test('a data reference whose name is not a FEEL name compiles to a variable reference (#57)', async () => {
  const xml = model(
    '<dataObject id="o1" name="DataOutput_ID-ee74"/><dataObjectReference id="r1" dataObjectRef="o1"/><dataObject id="o2" name="plain"/><dataObjectReference id="r2" dataObjectRef="o2"/>' +
      '<task id="t"><ioSpecification><dataInput id="in1" name="a"/><dataInput id="in2" name="b"/><inputSet><dataInputRefs>in1</dataInputRefs><dataInputRefs>in2</dataInputRefs></inputSet><outputSet/></ioSpecification>' +
      '<dataInputAssociation><sourceRef>r1</sourceRef><targetRef>in1</targetRef></dataInputAssociation><dataInputAssociation><sourceRef>r2</sourceRef><targetRef>in2</targetRef></dataInputAssociation></task>',
    FEEL_DEFS,
  );
  const [result] = compileBpmn(await parse(xml), options);
  assert.deepEqual(result.diagnostics, []);
  const inputs = result.ir.elements.find((entry) => entry.id === 't').io.inputs;
  assert.deepEqual(inputs[0], { target: 'a', source: { kind: 'variable', source: 'DataOutput_ID-ee74' } });
  assert.equal(inputs[1].source.kind, 'expression');
  assert.equal(inputs[1].source.source, 'plain');
  assert.deepEqual(validateIr(result.ir), []);
});
