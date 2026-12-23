// The consumer of consumer-check.mjs: it runs in a project of its own, never here. It loads every entry point of every installed
// package and runs one small model through FEEL, DMN and the BPMN engine.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { dependencies } = JSON.parse(readFileSync('package.json', 'utf8'));
let entries = 0;
for (const name of Object.keys(dependencies)) {
  const manifest = JSON.parse(readFileSync(`node_modules/${name}/package.json`, 'utf8'));
  const paths = typeof manifest.exports === 'string' || manifest.exports['.'] === undefined ? ['.'] : Object.keys(manifest.exports);
  for (const path of paths) {
    const specifier = path === '.' ? name : `${name}/${path.slice(2)}`;
    // Loading is the check: an entry point with only types exports nothing.
    await (path.endsWith('.json') ? import(specifier, { with: { type: 'json' } }) : import(specifier));
    entries += 1;
  }
}

const { context, createFeelEvaluator, DEFAULT_LIMITS, fromJson, parseDateTime, toJson } = await import('@moabualruz/rice-flow-feel');
const { parseBpmn, parseDmn } = await import('@moabualruz/rice-flow-interchange');
const { compileBpmn } = await import('@moabualruz/rice-flow-bpmn');
const { fromFeelEvaluator, initialState, step } = await import('@moabualruz/rice-flow-bpmn-runtime');
const { createDmnEvaluator } = await import('@moabualruz/rice-flow-dmn');

const feel = createFeelEvaluator();
const now = '2026-01-01T00:00:00Z';
const sum = feel.evaluate(feel.compileExpression('sum(for i in [1, 2, 3] return i * 2)', []), { variables: context([]), now: parseDateTime(now), limits: DEFAULT_LIMITS });
assert.equal(toJson(sum.value), 12);

const decision = await parseDmn(`<definitions xmlns="https://www.omg.org/spec/DMN/20191111/MODEL/" id="d" name="d" namespace="https://example.test/d">
  <inputData id="amount" name="amount"><variable name="amount" typeRef="number"/></inputData>
  <decision id="level" name="level"><variable name="level" typeRef="string"/>
    <informationRequirement id="r"><requiredInput href="#amount"/></informationRequirement>
    <literalExpression><text>if amount > 100 then "high" else "low"</text></literalExpression>
  </decision></definitions>`);
const dmn = createDmnEvaluator(feel);
const level = dmn.evaluateDecision(dmn.compile(decision.definitions, []), 'level', fromJson({ amount: 250 }), { now: parseDateTime(now), limits: DEFAULT_LIMITS });
assert.equal(level.outputs.level, 'high');

const { definitions } = await parseBpmn(`<definitions xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  id="b" targetNamespace="https://example.test/b" expressionLanguage="https://www.omg.org/spec/DMN/20191111/FEEL/">
  <process id="order" isExecutable="true"><startEvent id="start"/><exclusiveGateway id="big" default="small"/>
    <endEvent id="review"/><endEvent id="done"/>
    <sequenceFlow id="in" sourceRef="start" targetRef="big"/>
    <sequenceFlow id="large" sourceRef="big" targetRef="review"><conditionExpression xsi:type="tFormalExpression">amount &gt; 100</conditionExpression></sequenceFlow>
    <sequenceFlow id="small" sourceRef="big" targetRef="done"/></process></definitions>`);
const [{ ir, diagnostics }] = compileBpmn(definitions, { feel, resourceSha256: '0'.repeat(64) });
assert.deepEqual(diagnostics, []);
const env = { now, feel: fromFeelEvaluator(feel, { toJson, context: (variables) => fromJson(variables), dateTime: (iso) => parseDateTime(iso) }) };
const start = (amount) => step(ir, initialState(), { type: 'start', variables: { amount }, key: { start: '1', end: '1000' } }, env);
assert.equal(start(250).state.status, 'completed');
assert.notDeepEqual(start(250).commands, start(50).commands);
console.log(`consumer: ${Object.keys(dependencies).length} packages, ${entries} entry points loaded; FEEL, DMN and BPMN ran`);
