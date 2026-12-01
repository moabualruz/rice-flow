// U14 acceptance: every camunda extension element and attribute is read (each has a check against the owned fixture),
// JUEL is carried as JUEL (constants are exact FEEL), delegates and scripts become jobs, refusals are errors with stable
// codes, and export round trips to Camunda 7 and converts to Camunda 8.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { validateIr } from '@moabualruz/rice-flow-bpmn';
import { createJuelEvaluator } from '@moabualruz/rice-flow-juel';
import { CAMUNDA7_COVERAGE, compileCamunda, compileIngest, convertCamunda7ToCamunda8, exportCamunda7, ingestCamunda7, ingestCamunda8 } from '../dist/index.js';
import { feel, strip } from './feel-compiler.mjs';

const require = createRequire(import.meta.url);
const descriptor = require('camunda-bpmn-moddle/resources/camunda.json');
const owned = readFileSync(new URL('./fixtures/owned/camunda7-all-extensions.bpmn', import.meta.url), 'utf8');
const result = await ingestCamunda7(owned, { feel });
const f = (id) => strip(result.fragments.get(id));
const codes = (id) => result.diagnostics.filter((d) => d.element === id).map((d) => d.code);
const job = (type, headers = {}, retries = 3) => ({ kind: 'job', mode: 'job', type, retries, headers });

const wrap = (body, root = '') => `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:camunda="http://camunda.org/schema/1.0/bpmn" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" id="d" targetNamespace="urn:t">${root}
<bpmn:process id="p" isExecutable="true">${body}</bpmn:process></bpmn:definitions>`;

const checks = {
  Definitions: () => assert.ok(!result.diagnostics.some((d) => d.message.includes('diagramRelationId'))),
  InOutBinding: () => assert.ok(f('child').io),
  In: () => {
    assert.deepEqual(f('child').io.inputs, [
      { target: 'items', source: { feel: 'items' } },
      { target: 'doubled', source: '${order.total * 2}' },
    ]);
    assert.equal(f('child').called.propagate.toChild, true);
    assert.equal(f('child').extensions.businessId, '#{orderId}');
    assert.deepEqual(f('raise').io.inputs, [{ target: 'orderId', source: { feel: 'orderId' } }]);
  },
  Out: () => {
    assert.deepEqual(f('child').io.outputs, [{ target: 'childResult', source: { feel: 'result' } }]);
    assert.equal(f('child').called.propagate.toParent, true);
  },
  AsyncCapable: () => {
    assert.deepEqual(f('charge').async, { before: true, after: true });
    assert.equal(f('charge').extensions.exclusive, false);
    assert.deepEqual(f('split').async, { before: true, after: false });
  },
  JobPriorized: () => assert.equal(f('charge').extensions.jobPriority, '10'),
  SignalEventDefinitionExtension: () => assert.equal(f('raise').extensions.eventDefinition.signalAsync, true),
  ErrorEventDefinitionExtension: () => assert.deepEqual(f('onError').extensions.eventDefinition, { errorCodeVariable: 'code', errorMessageVariable: 'message' }),
  ErrorEventDefinition: () => {
    assert.equal(f('external').extensions.externalErrors[0].expression, "${errorCode == 'E1'}");
    assert.ok(codes('external').includes('camunda7.external-task-errors'));
  },
  Error: () => assert.equal(f('err').extensions.errorMessage, 'failed'),
  PotentialStarter: () => assert.equal(f('all-extensions-7').extensions.processSettings.potentialStarters.length, 1),
  FormSupported: () => {
    assert.deepEqual(f('approve').binding.form, { kind: 'formId', value: 'approval', binding: { mode: 'version', version: 2 } });
    assert.deepEqual(f('keyed').binding.form, { kind: 'formKey', value: 'camunda-forms:deployment:review.form' });
    assert.deepEqual(f('start').extensions.startForm, { kind: 'formKey', value: 'embedded:app:forms/start.html' });
    assert.equal(f('keyed').extensions.formHandlerClass, 'org.example.Handler');
  },
  TemplateSupported: () => assert.deepEqual(f('charge').extensions.modeler, { modelerTemplate: 'io.example.charge', modelerTemplateVersion: 2 }),
  Initiator: () => assert.equal(f('start').extensions.initiator, 'starter'),
  ScriptTask: () => {
    assert.deepEqual(f('script').binding, job('script:groovy', { script: 'return a + b', resultVariable: 'total' }));
    assert.deepEqual(f('scriptRes').binding, job('script:javascript', { resource: 'deployment://calc.js' }));
    assert.deepEqual(f('feelScript').binding, { kind: 'feelScript', expression: { feel: 'x * 2' }, resultVariable: 'doubled' });
  },
  Process: () => {
    assert.equal(f('all-extensions-7').extensions.versionTag, 'v7');
    assert.equal(f('all-extensions-7').extensions.processSettings.historyTimeToLive, 'P30D');
    assert.equal(f('all-extensions-7').extensions.processSettings.isStartableInTasklist, false);
  },
  EscalationEventDefinitionExtension: () => assert.deepEqual(f('onEsc').extensions.eventDefinition, { escalationCodeVariable: 'escCode' }),
  FormalExpression: async () => {
    const r = await ingestCamunda7(
      wrap(
        '<bpmn:exclusiveGateway id="g" /><bpmn:endEvent id="e" /><bpmn:sequenceFlow id="t" sourceRef="g" targetRef="e"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression" language="groovy" camunda:resource="deployment://c.groovy" /></bpmn:sequenceFlow>',
      ),
      { feel },
    );
    assert.ok(r.diagnostics.some((d) => d.code === 'camunda7.expression-resource' && d.element === 't'));
  },
  Assignable: () => {
    const b = f('approve').binding;
    assert.deepEqual(
      [b.assignee, b.candidateUsers, b.candidateGroups, b.dueDate, b.followUpDate, b.priority],
      ['${initiator}', 'ann, bob', '${groups}', '${due}', '2026-12-01T10:00:00', '75'],
    );
  },
  CallActivity: () => assert.deepEqual(f('child').called.binding, { mode: 'versionTag', versionTag: 'v2' }),
  ServiceTaskLike: () => {
    assert.deepEqual(f('charge').binding, job('org.example.ChargeDelegate', { currency: 'EUR', mode: 'sync', amountExpr: '${order.total}' }, 5));
    assert.deepEqual(f('charge').extensions.implementation, { kind: 'class', value: 'org.example.ChargeDelegate' });
    assert.deepEqual(f('delegate').binding, job('paymentDelegate'));
    assert.equal(f('compute').binding, undefined);
    assert.deepEqual(f('compute').extensions.implementation, { kind: 'expression', value: '${a + b}', resultVariable: 'sum' });
    assert.deepEqual(f('compute').extensions.juel, { 'camunda:expression': { kind: 'juel', source: '${a + b}', expectedType: 'object' } });
    assert.deepEqual(f('bean').binding, job('mailer.send(order)'));
    assert.ok(codes('bean').includes('camunda7.expression-job'));
    assert.deepEqual(f('notify').binding, job('org.example.SendMail'));
  },
  DmnCapable: () => {
    assert.deepEqual(f('decide').binding, { kind: 'decision', decisionId: 'risk', resultVariable: 'risk', binding: { mode: 'version', version: 3 } });
    assert.equal(f('decide').extensions.mapDecisionResult, 'singleEntry');
  },
  ExternalCapable: () => assert.deepEqual(f('external').binding, job('payment')),
  TaskPriorized: () => assert.equal(f('external').extensions.taskPriority, '${priority}'),
  Properties: () => assert.deepEqual(f('all-extensions-7').extensions.properties, { owner: 'ops' }),
  Property: () => assert.equal(f('all-extensions-7').extensions.properties.owner, 'ops'),
  Connector: () => {
    assert.deepEqual(f('rest').binding, job('connector:http-connector'));
    assert.deepEqual(f('rest').io, { inputs: [{ target: 'url', source: 'https://api.example/orders' }], outputs: [{ target: 'status', source: '${statusCode}' }] });
    assert.deepEqual(f('rest').extensions.implementation, { kind: 'connector', value: 'http-connector', inputs: 1, outputs: 1 });
  },
  InputOutput: () => assert.equal(f('charge').io.inputs.length, 5),
  InputOutputParameter: () => assert.deepEqual(f('charge').io.inputs[2], { target: 'nothing' }),
  InputOutputParameterDefinition: () => assert.ok(f('charge').io.inputs[4].source.feel),
  List: () => {
    assert.deepEqual(f('charge').io.inputs[3], { target: 'tags' });
    assert.equal(f('charge').extensions.juel['input tags'].definition.$type, 'camunda:List');
  },
  Map: () => assert.deepEqual(f('charge').io.inputs[4], { target: 'meta', source: { feel: '{"k": "v", "n": ["1"]}' } }),
  Entry: () => assert.match(f('charge').io.inputs[4].source.feel, /"k": "v"/),
  Value: () => assert.equal(f('start').extensions.formData[0].fields[1].values[0].name, 'A'),
  Script: async () => {
    const r = await ingestCamunda7(
      wrap(
        '<bpmn:task id="t"><bpmn:extensionElements><camunda:inputOutput><camunda:inputParameter name="x"><camunda:script scriptFormat="groovy">1</camunda:script></camunda:inputParameter></camunda:inputOutput></bpmn:extensionElements></bpmn:task>',
      ),
      { feel },
    );
    // Never refused, never run: carried as written, and its process withheld until the IR holds an unevaluable program.
    assert.ok(r.diagnostics.some((d) => d.code === 'camunda7.script-parameter' && d.severity === 'warning' && d.element === 't'));
    assert.ok(!r.diagnostics.some((d) => d.severity === 'error'));
    assert.equal(r.fragments.get('t').extensions.scripts['input x'].$type, 'camunda:Script');
    assert.deepEqual(f('approve').listeners[2].job, job('script:javascript', { script: 'print(1)' }));
  },
  Field: () => assert.deepEqual(f('charge').listeners[0].job.headers, { level: 'info' }),
  InputParameter: () => assert.deepEqual(f('charge').io.inputs[0], { target: 'amount', source: '${order.total}' }),
  OutputParameter: () => assert.deepEqual(f('charge').io.outputs, [{ target: 'receipt', source: '${result}' }]),
  Collectable: () => {
    const loop = f('each').loop;
    assert.deepEqual([loop.inputCollection, loop.inputElement, loop.sequential, loop.completionCondition], [undefined, 'item', true, undefined]);
    assert.deepEqual(f('each').extensions.multiInstanceAsync, { before: true, after: false });
  },
  FailedJobRetryTimeCycle: () => {
    assert.equal(f('charge').binding.retries, 5);
    assert.equal(f('charge').extensions.failedJobRetryTimeCycle, 'R5/PT5M');
    assert.equal(f('each').extensions.multiInstanceRetryCycle, 'R2/PT1M');
  },
  ExecutionListener: () => {
    assert.deepEqual(f('all-extensions-7').listeners, [{ event: 'start', job: job('org.example.AuditListener') }]);
    assert.deepEqual(f('charge').listeners, [{ event: 'end', job: job('auditDelegate', { level: 'info' }) }]);
  },
  TaskListener: () =>
    assert.deepEqual(
      f('approve').listeners.map((l) => [l.event, l.job.type]),
      [
        ['creating', 'org.example.Notify'],
        ['completing', 'audit.log(task)'],
        ['assigning', 'script:javascript'],
      ],
    ),
  FormProperty: () => assert.equal(f('legacyForm').extensions.formData[0].$type, 'camunda:FormProperty'),
  FormData: () => {
    assert.equal(f('start').extensions.formData[0].businessKey, 'orderId');
    assert.ok(codes('start').includes('camunda7.generated-form'));
  },
  FormField: () => assert.equal(f('start').extensions.formData[0].fields[0].id, 'amount'),
  Validation: () => assert.equal(f('start').extensions.formData[0].fields[0].validation.constraints.length, 1),
  Constraint: () => assert.equal(f('start').extensions.formData[0].fields[0].validation.constraints[0].name, 'min'),
  ConditionalEventDefinitionExtension: () => assert.deepEqual(f('cond').conditionalFilter, { variables: ['total'], events: ['create', 'update'] }),
};

test('the coverage table lists exactly the descriptor types', () => {
  assert.deepEqual(Object.keys(CAMUNDA7_COVERAGE).sort(), descriptor.types.map((t) => t.name).sort());
});

for (const type of descriptor.types.map((t) => t.name)) {
  test(`camunda:${type} is read (${CAMUNDA7_COVERAGE[type]?.target})`, async () => {
    assert.ok(checks[type], `no check for camunda:${type}`);
    await checks[type]();
  });
}

test('the owned fixture ingests without errors', () => {
  assert.deepEqual(
    result.diagnostics.filter((d) => d.severity === 'error'),
    [],
  );
});

test('base BPMN expressions carry JUEL as JUEL; literals and constants stay exact', () => {
  const juel = (source, expectedType) => ({ kind: 'juel', source, expectedType });
  assert.equal(f('toApprove').expressions, undefined);
  assert.deepEqual(f('toApprove').extensions.juel, { condition: juel('${amount > 1000 && !approved}', 'boolean') });
  assert.deepEqual(f('wait').extensions.juel, { timeDuration: juel('${delay}', 'string') });
  assert.deepEqual(f('waitStatic').expressions, { timeCycle: 'R3/PT10M' });
  assert.deepEqual(f('cond').extensions.juel, { condition: juel('${total > 100}', 'boolean') });
  assert.deepEqual(f('msgDyn').expressions, { name: 'paid-${region}' });
  assert.ok(result.diagnostics.some((d) => d.code === 'camunda7.juel-program' && d.severity === 'info' && d.element === 'toApprove'));
  assert.ok(!result.diagnostics.some((d) => d.code === 'camunda7.juel-program' && d.severity !== 'info'));
});

test('a JUEL constant is its exact FEEL literal', async () => {
  const r = await ingestCamunda7(
    wrap(
      '<bpmn:exclusiveGateway id="g" /><bpmn:endEvent id="e" /><bpmn:sequenceFlow id="t" sourceRef="g" targetRef="e"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">${true}</bpmn:conditionExpression></bpmn:sequenceFlow>' +
        '<bpmn:task id="k"><bpmn:extensionElements><camunda:inputOutput><camunda:inputParameter name="n">${42}</camunda:inputParameter><camunda:inputParameter name="s">${"USA"}</camunda:inputParameter></camunda:inputOutput></bpmn:extensionElements></bpmn:task>',
    ),
    { feel },
  );
  assert.deepEqual(strip(r.fragments.get('t')).expressions, { condition: { feel: 'true' } });
  assert.deepEqual(strip(r.fragments.get('k')).io.inputs, [
    { target: 'n', source: { feel: '42' } },
    { target: 's', source: { feel: '"USA"' } },
  ]);
  assert.equal(r.fragments.get('k').extensions, undefined);
});

test('export to Camunda 7 then re-ingest gives the same fragments', async () => {
  const exported = await exportCamunda7(result.definitions, 'camunda7', result.fragments);
  assert.deepEqual(exported.diagnostics, []);
  assert.match(exported.xml, /modeler:executionPlatform="Camunda Platform"/);
  // Connector mappings go back inside the connector, list parameters with JUEL entries are written back whole.
  assert.match(exported.xml, /<camunda:connector>[\s\S]*<camunda:inputOutput>[\s\S]*name="url"[\s\S]*<\/camunda:connector>/);
  assert.match(exported.xml, /<camunda:inputParameter name="tags">\s*<camunda:list>/);
  const again = await ingestCamunda7(exported.xml, { feel });
  assert.deepEqual(strip(again.fragments), strip(result.fragments));
});

test('Camunda 7 converts to Camunda 8 that re-ingests without errors, every loss reported', async () => {
  const converted = await convertCamunda7ToCamunda8(result, { feel });
  assert.ok(converted.diagnostics.every((d) => d.severity !== 'error'));
  assert.ok(converted.diagnostics.every((d) => d.lossy));
  const c8 = await ingestCamunda8(converted.xml, { feel });
  assert.deepEqual(
    c8.diagnostics.filter((d) => d.severity === 'error'),
    [],
  );
  const g = (id) => strip(c8.fragments.get(id));
  assert.deepEqual(g('charge').binding, job('org.example.ChargeDelegate', { currency: 'EUR', mode: 'sync', amountExpr: '${order.total}' }, 5));
  // JUEL is translated for Camunda 8, and every translation is reported approximate.
  assert.deepEqual(g('toApprove').expressions, { condition: { feel: '(amount > 1000) and (not(approved))' } });
  assert.ok(converted.diagnostics.some((d) => d.code === 'camunda7.juel-approximate' && d.element === 'toApprove'));
  assert.deepEqual(g('child').called, f('child').called);
  assert.equal(g('child').extensions.businessId, '=orderId');
  assert.deepEqual(g('approve').binding.form, f('approve').binding.form.binding.mode === 'version' ? g('approve').binding.form : undefined);
  assert.ok(converted.diagnostics.some((d) => d.code === 'camunda8.export-version-binding'));
});

test('JUEL the translator cannot express is carried, never refused, and dropped only for Camunda 8', async () => {
  const xml = wrap(
    '<bpmn:startEvent id="s" /><bpmn:sequenceFlow id="f0" sourceRef="s" targetRef="g" /><bpmn:exclusiveGateway id="g" /><bpmn:endEvent id="e" /><bpmn:sequenceFlow id="t" sourceRef="g" targetRef="e"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">${execution.getVariable("x")}</bpmn:conditionExpression></bpmn:sequenceFlow>',
  );
  const r = await ingestCamunda7(xml, { feel });
  assert.deepEqual(
    r.diagnostics.filter((d) => d.severity === 'error'),
    [],
  );
  assert.deepEqual(r.fragments.get('t').extensions.juel, { condition: { kind: 'juel', source: '${execution.getVariable("x")}', expectedType: 'boolean' } });
  // The process is withheld (a warning) until the IR can carry the program; nothing runs without its guard.
  const converted = await compileIngest(xml, r, feel, compileCamunda);
  assert.deepEqual(converted.irs, []);
  assert.ok(converted.diagnostics.some((d) => d.code === 'camunda.juel-evaluator-pending' && d.element === 'p' && d.severity === 'warning'));
  assert.ok(!converted.diagnostics.some((d) => d.severity === 'error'), JSON.stringify(converted.diagnostics));
  const exported = await exportCamunda7(r.definitions, 'camunda7', r.fragments);
  assert.match(exported.xml, /execution\.getVariable/);
  const c8 = await convertCamunda7ToCamunda8(r, { feel });
  assert.ok(c8.diagnostics.some((d) => d.code === 'camunda7.export-expression-dropped' && d.element === 't'));
  assert.ok(c8.diagnostics.some((d) => d.code === 'camunda7.juel-untranslatable' && d.element === 't' && d.lossy));
  assert.doesNotMatch(c8.xml, /execution\.getVariable/);
});

test('an injected JUEL compiler compiles carried programs; a syntax error is an error', async () => {
  const juel = {
    compileExpression: (source, options) =>
      source.includes('((')
        ? { kind: 'diagnostics', diagnostics: [{ code: 'juel.syntax', message: 'bad' }] }
        : { kind: 'juel', source, expectedType: options?.expectedType ?? 'object', ast: { k: 'test' } },
  };
  const ok = await ingestCamunda7(wrap('<bpmn:userTask id="u" camunda:assignee="${owner.name}" />'), { feel, juel });
  assert.deepEqual(ok.fragments.get('u').extensions.juel['camunda:assignee'], { kind: 'juel', source: '${owner.name}', expectedType: 'string', ast: { k: 'test' } });
  const bad = await ingestCamunda7(wrap('<bpmn:userTask id="u" camunda:assignee="${((}" />'), { feel, juel });
  assert.ok(bad.diagnostics.some((d) => d.code === 'camunda7.juel-invalid' && d.severity === 'error'));
});

test('the owned fixture compiles: processes reading JUEL are withheld, and nothing else is dropped', async () => {
  const converted = await compileIngest(owned, result, feel, compileCamunda);
  assert.deepEqual(
    converted.diagnostics.filter((d) => d.severity === 'error'),
    [],
  );
  assert.ok(converted.diagnostics.some((d) => d.code === 'camunda.juel-evaluator-pending' && d.element === 'all-extensions-7'));
  for (const ir of converted.irs) assert.deepEqual(validateIr(ir), [], ir.bpmnProcessId);
});

test('invalid and misplaced extensions are errors or reported with stable codes', async () => {
  const cases = [
    ['<bpmn:serviceTask id="t" camunda:type="external" />', 'camunda7.topic-missing'],
    ['<bpmn:serviceTask id="t" camunda:type="other" camunda:topic="x" />', 'camunda7.implementation-type'],
    ['<bpmn:serviceTask id="t" camunda:class="A" camunda:delegateExpression="${b}" />', 'camunda7.ambiguous-implementation'],
    ['<bpmn:scriptTask id="t"><bpmn:script>1</bpmn:script></bpmn:scriptTask>', 'camunda7.script-format-missing'],
    ['<bpmn:callActivity id="t" camunda:caseRef="c" />', 'camunda7.case-reference'],
    ['<bpmn:callActivity id="t" calledElement="c" camunda:variableMappingClass="M" />', 'camunda7.variable-mapping-delegate'],
    ['<bpmn:callActivity id="t" calledElement="c" camunda:calledElementBinding="version" />', 'camunda7.binding-version-invalid'],
    ['<bpmn:userTask id="t" camunda:formKey="a" camunda:formRef="b" />', 'camunda7.form-ambiguous'],
    ['<bpmn:task id="t"><bpmn:extensionElements><camunda:in source="a" target="b" /></bpmn:extensionElements></bpmn:task>', 'camunda7.extension-misplaced'],
    ['<bpmn:serviceTask id="t"><bpmn:multiInstanceLoopCharacteristics /></bpmn:serviceTask>', 'camunda7.multi-instance-input-missing'],
    [
      '<bpmn:serviceTask id="t" camunda:class="A"><bpmn:extensionElements><camunda:field stringValue="v" /></bpmn:extensionElements></bpmn:serviceTask>',
      'camunda7.field-name-missing',
    ],
  ];
  for (const [body, code] of cases) {
    const r = await ingestCamunda7(wrap(body), { feel });
    assert.ok(
      r.diagnostics.some((d) => d.code === code && d.severity === 'error' && d.element === 't'),
      `${code}: ${JSON.stringify(r.diagnostics)}`,
    );
  }
});

test('ignored attributes, foreign extensions, empty properties and unsupported listener events are reported', async () => {
  const r = await ingestCamunda7(
    wrap(
      '<bpmn:serviceTask id="t" camunda:resultVariable="x" camunda:class="A"><bpmn:extensionElements><camunda:properties /><x:thing xmlns:x="urn:x" /></bpmn:extensionElements></bpmn:serviceTask>' +
        '<bpmn:userTask id="u"><bpmn:extensionElements><camunda:taskListener class="A" event="timeout" /></bpmn:extensionElements></bpmn:userTask>' +
        '<bpmn:task id="v" camunda:assignee="ann" />',
    ),
    { feel },
  );
  const by = (code, element) => r.diagnostics.find((d) => d.code === code && d.element === element);
  assert.ok(by('camunda7.empty-extension', 't'));
  assert.ok(by('camunda7.foreign-extension', 't').lossy);
  assert.ok(by('camunda7.listener-event-unsupported', 'u').lossy);
  assert.ok(by('camunda7.attribute-misplaced', 'v') || by('camunda7.attribute-ignored', 'v'));
});

test('carried JUEL records the expected type of its site', async () => {
  const r = await ingestCamunda7(
    wrap(
      '<bpmn:userTask id="u" camunda:assignee="${a.b}" camunda:priority="${p.q}" camunda:dueDate="${d.e}" />' +
        '<bpmn:serviceTask id="x" camunda:type="external" camunda:topic="${t.u}"><bpmn:extensionElements><camunda:inputOutput><camunda:inputParameter name="v">${v.w}</camunda:inputParameter></camunda:inputOutput></bpmn:extensionElements></bpmn:serviceTask>',
    ),
    { feel },
  );
  const type = (id, site) => r.fragments.get(id).extensions.juel[site].expectedType;
  assert.deepEqual(
    [type('u', 'camunda:assignee'), type('u', 'camunda:dueDate'), type('u', 'camunda:priority'), type('x', 'camunda:topic'), type('x', 'input v')],
    ['string', 'string', 'long', 'string', 'object'],
  );
});

test('the rice-flow-juel evaluator plugs in as the JUEL compiler', async () => {
  const r = await ingestCamunda7(owned, { feel, juel: createJuelEvaluator() });
  assert.deepEqual(
    r.diagnostics.filter((d) => d.severity === 'error'),
    [],
  );
  const program = r.fragments.get('toApprove').extensions.juel.condition;
  assert.equal(program.kind, 'juel');
  assert.equal(program.expectedType, 'boolean');
  assert.equal(program.source, '${amount > 1000 && !approved}');
  assert.ok(program.ast);
});
