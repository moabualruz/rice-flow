import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { compileCamunda, compileIngest, convertCamunda7ToCamunda8, exportCamunda7, exportCamunda8, fragmentsFromIr, ingestCamunda7, ingestCamunda8 } from '../dist/index.js';
import { feel } from './feel-compiler.mjs';

const wrap = (body) => `<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:camunda="http://camunda.org/schema/1.0/bpmn" targetNamespace="urn:t">
<bpmn:process id="p" isExecutable="true">${body}</bpmn:process></bpmn:definitions>`;
const read7 = (body) => ingestCamunda7(wrap(body), { feel });
const convert = async (body) => convertCamunda7ToCamunda8(await read7(body), { feel });
const round7 = async (body) => {
  const r = await read7(body);
  return (await exportCamunda7(r.definitions, r.dialect, r.fragments)).xml;
};

// The version and the digest of the evaluator change with its code; what the converter makes of a file does not.
const withoutIdentity = (_key, value) => (value?.implementationDigest ? { ...value, version: undefined, implementationDigest: undefined } : value);

for (const [dialect, read, write, baseline] of [
  ['camunda7', ingestCamunda7, exportCamunda7, '8577c5c12ecf0ebad3950787c1daee3e705ffb6a4a2f95b429fa938158cd21bc'],
  ['camunda8', ingestCamunda8, exportCamunda8, 'f179b86b8672b37f69df0027dbd7c235504d60c1189d6a27140428e106db1d33'],
]) {
  test(`${dialect} fixture fragments retain their pre-repair identity`, async () => {
    const root = new URL('./fixtures/', import.meta.url);
    const files = readdirSync(new URL(`${dialect}/`, root))
      .filter((name) => /\.bpmn(20\.xml)?$/.test(name) && !name.endsWith('.part.bpmn'))
      .sort()
      .map((name) => `${dialect}/${name}`);
    files.push(`owned/${dialect}-all-extensions.bpmn`);
    const hash = createHash('sha256');
    for (const file of files) {
      const { fragments } = await read(readFileSync(new URL(file, root), 'utf8'), { feel });
      hash.update(JSON.stringify([...fragments], withoutIdentity));
    }
    assert.equal(hash.digest('hex'), baseline);
  });
  test(`${dialect} keeps separate timer values and reports the extra definition`, async () => {
    const timer = (id, value) => `<bpmn:timerEventDefinition id="${id}"><bpmn:timeDuration>${value}</bpmn:timeDuration></bpmn:timerEventDefinition>`;
    const r = await read(wrap(`<bpmn:startEvent id="t">${timer('a', 'PT1M')}${timer('b', 'PT2H')}</bpmn:startEvent>`), { feel });
    const { xml } = await write(r.definitions, r.dialect, r.fragments);
    assert.deepEqual(xml.match(/PT1M|PT2H/g), ['PT1M', 'PT2H']);
    assert.ok(r.diagnostics.some((d) => d.lossy && d.element === 't' && /timer/i.test(d.message)));
  });
}

test('fixed leading equals signs become FEEL strings while headers stay literal', async () => {
  const fields = ['assignee', 'candidateGroups', 'candidateUsers', 'dueDate', 'followUpDate', 'priority'];
  const { xml } = await convert(`<bpmn:userTask id="t" ${fields.map((k) => `camunda:${k}="=manager"`).join(' ')}/>
 <bpmn:serviceTask id="s" camunda:class="org.Send"><bpmn:extensionElements><camunda:field name="h" stringValue="=literal"/></bpmn:extensionElements></bpmn:serviceTask>`);
  const { fragments } = await ingestCamunda8(xml, { feel });
  const lists = ['candidateGroups', 'candidateUsers'];
  for (const field of fields) assert.equal(fragments.get('t').binding[field].source, lists.includes(field) ? '["=manager"]' : '"=manager"');
  assert.equal(fragments.get('s').binding.headers.h, '=literal');
});

test('a fixed candidate list with a leading equals sign becomes a FEEL list', async () => {
  const { xml } = await convert('<bpmn:userTask id="t" camunda:candidateGroups="=a, b" camunda:candidateUsers="c,=d"/>');
  const { binding } = (await ingestCamunda8(xml, { feel })).fragments.get('t');
  assert.equal(binding.candidateGroups.source, '["=a","b"]');
  assert.equal(binding.candidateUsers, 'c,=d');
});

test('listener implementation kinds survive ambiguous job names', async () => {
  const xml = await round7(
    `<bpmn:userTask id="t"><bpmn:extensionElements><camunda:executionListener event="start" delegateExpression="\${audit.handler}"/><camunda:taskListener event="create" expression="#{audit.handler}"/><camunda:taskListener event="complete" class="Audit"/></bpmn:extensionElements></bpmn:userTask>`,
  );
  assert.match(xml, /delegateExpression="\$\{audit.handler\}"/);
  assert.match(xml, /expression="#\{audit.handler\}"/);
  assert.match(xml, /class="Audit"/);
});

for (const mapping of ['out source="cost"', 'in source="cost"', `in sourceExpression="\${cost}"`]) {
  test(`local scope is reported for ${mapping}`, async () => {
    const { diagnostics, xml } = await convert(
      `<bpmn:callActivity id="t" calledElement="child"><bpmn:extensionElements><camunda:${mapping} target="total" local="true"/></bpmn:extensionElements></bpmn:callActivity>`,
    );
    assert.ok(diagnostics.some((d) => d.lossy && d.element === 't' && /local/i.test(d.message) && d.message.includes('total')));
    assert.match(xml, /target="total"/);
  });
}

test('delegate fields keep literal placeholders and expressions without placeholders', async () => {
  const xml = await round7(
    `<bpmn:serviceTask id="t" camunda:class="org.Send"><bpmn:extensionElements><camunda:field name="template" stringValue="\${customer}"/><camunda:field name="other" expression="fixed"/></bpmn:extensionElements></bpmn:serviceTask>`,
  );
  assert.match(xml, /stringValue="\$\{customer\}"/);
  assert.match(xml, /<camunda:expression>fixed<\/camunda:expression>/);
});

test('class listeners keep resource and script as ordinary fields', async () => {
  const xml = await round7(
    '<bpmn:task id="t"><bpmn:extensionElements><camunda:executionListener event="start" class="org.Audit"><camunda:field name="resource" stringValue="orders"/><camunda:field name="script" stringValue="#{value}"/></camunda:executionListener></bpmn:extensionElements></bpmn:task>',
  );
  assert.match(xml, /name="resource"/);
  assert.match(xml, /stringValue="#\{value\}"/);
});

for (const [kind, attr] of [
  ['message', 'class'],
  ['signal', 'async'],
  ['error', 'errorCodeVariable'],
  ['escalation', 'escalationCodeVariable'],
]) {
  test(`Camunda 7 keeps each ${kind} definition on its own element`, async () => {
    const event = kind === 'message' ? 'endEvent' : 'startEvent';
    const def = (id, value) => `<bpmn:${kind}EventDefinition id="${id}" camunda:${attr}="${value}"/>`;
    const a = kind === 'signal' ? 'false' : 'one';
    const b = kind === 'signal' ? 'true' : 'two';
    const r = await read7(`<bpmn:${event} id="t">${def('a', a)}${def('b', b)}</bpmn:${event}>`);
    const { xml } = await exportCamunda7(r.definitions, r.dialect, r.fragments);
    assert.ok(xml.includes(`id="b" camunda:${attr}="${b}"`), xml);
    assert.ok(!xml.includes(`id="a" camunda:${attr}="${b}"`));
    assert.ok(r.diagnostics.some((d) => d.lossy && d.element === 't' && d.code === 'camunda7.multiple-event-definitions'));
  });
}
test('conversion leaves later timers with a different site intact', async () => {
  const { xml } = await convert(
    '<bpmn:startEvent id="t"><bpmn:timerEventDefinition><bpmn:timeDuration>PT1M</bpmn:timeDuration></bpmn:timerEventDefinition><bpmn:timerEventDefinition><bpmn:timeCycle>R3/PT2H</bpmn:timeCycle></bpmn:timerEventDefinition></bpmn:startEvent>',
  );
  assert.equal(xml.match(/R3\/PT2H/g)?.length, 1);
});

test('script listeners distinguish their own body from injected fields', async () => {
  const xml = await round7(
    '<bpmn:task id="t"><bpmn:extensionElements><camunda:executionListener event="end"><camunda:field name="script" stringValue="param"/><camunda:field name="resource" stringValue="orders"/><camunda:script scriptFormat="groovy">run()</camunda:script></camunda:executionListener></bpmn:extensionElements></bpmn:task>',
  );
  assert.match(xml, /name="script" stringValue="param"/);
  assert.match(xml, /name="resource" stringValue="orders"/);
  assert.match(xml, /<camunda:script scriptFormat="groovy">run\(\)<\/camunda:script>/);
});

test('Camunda 7 static root names and codes stay fixed on conversion', async () => {
  const roots = '<bpmn:message id="m" name="=msg"/><bpmn:signal id="s" name="=sig"/><bpmn:error id="e" errorCode="=err"/><bpmn:escalation id="x" escalationCode="=esc"/>';
  const source = await ingestCamunda7(wrap('').replace('<bpmn:process', `${roots}<bpmn:process`), { feel });
  const { xml } = await convertCamunda7ToCamunda8(source, { feel });
  const { fragments } = await ingestCamunda8(xml, { feel });
  for (const [id, key, value] of [
    ['m', 'name', 'msg'],
    ['s', 'name', 'sig'],
    ['e', 'errorCode', 'err'],
    ['x', 'escalationCode', 'esc'],
  ]) {
    assert.equal(fragments.get(id).expressions[key].source, `"=${value}"`);
  }
});

for (const read of [ingestCamunda7, ingestCamunda8]) {
  test(`${read.name} keeps independent message references without a loss warning`, async () => {
    const { diagnostics } = await read(
      wrap('<bpmn:startEvent id="t"><bpmn:messageEventDefinition messageRef="a"/><bpmn:messageEventDefinition messageRef="b"/></bpmn:startEvent>').replace(
        '<bpmn:process',
        '<bpmn:message id="a" name="one"/><bpmn:message id="b" name="two"/><bpmn:process',
      ),
      { feel },
    );
    assert.ok(!diagnostics.some((d) => d.lossy));
  });
}

test('IR export selects the first timer and never spreads a conditional filter to siblings', async () => {
  const xml = wrap(`<bpmn:startEvent id="t">
 <bpmn:timerEventDefinition><bpmn:timeDuration>PT1M</bpmn:timeDuration></bpmn:timerEventDefinition>
 <bpmn:timerEventDefinition><bpmn:timeDuration>PT2H</bpmn:timeDuration></bpmn:timerEventDefinition>
 <bpmn:conditionalEventDefinition camunda:variableName="item"><bpmn:condition>\${true}</bpmn:condition></bpmn:conditionalEventDefinition>
 <bpmn:conditionalEventDefinition><bpmn:condition>true</bpmn:condition></bpmn:conditionalEventDefinition>
 </bpmn:startEvent>`);
  const r = await ingestCamunda7(xml, { feel });
  const { irs, diagnostics } = await compileIngest(xml, r, feel, compileCamunda);
  assert.ok(irs.length, JSON.stringify(diagnostics));
  const fragment = fragmentsFromIr(irs[0]).get('t');
  assert.equal(fragment.expressions.timeDuration, 'PT1M');
  const definitions = irs[0].elements.find((e) => e.id === 't').event.definitions;
  assert.deepEqual(definitions[2].variableNames, ['item']);
  assert.equal(definitions[3].variableNames, undefined);
});

test('an empty named delegate field still reads as empty text', async () => {
  const r = await read7('<bpmn:serviceTask id="t" camunda:class="org.Send"><bpmn:extensionElements><camunda:field name="empty"/></bpmn:extensionElements></bpmn:serviceTask>');
  assert.equal(r.fragments.get('t').binding.headers.empty, '');
});
