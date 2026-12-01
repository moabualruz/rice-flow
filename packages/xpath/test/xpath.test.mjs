import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BPMN_MODEL_NAMESPACE,
  compileXPath,
  deterministicSource,
  evaluateXPathBoolean,
  evaluateXPathValue,
  XPATH_EVALUATOR_IDENTITY,
  xpathCompiler,
  xpathLanguageEvaluator,
} from '../src/index.ts';

const env = (variables, extra = {}) => ({ variables, now: '2026-12-01T10:00:00.000Z', ...extra });
const compile = (source, namespaces = {}) => {
  const program = compileXPath(source, namespaces);
  assert.equal(program.kind, 'xpath', JSON.stringify(program));
  return program;
};

test('compiles to a JSON-plain program with the pinned evaluator, and reports syntax errors', () => {
  const program = compile("bpmn:getDataObject('approved') = 'yes'");
  assert.deepEqual(JSON.parse(JSON.stringify(program)), program);
  assert.deepEqual(program.evaluator, XPATH_EVALUATOR_IDENTITY);
  assert.match(program.evaluator.implementationDigest, /^[0-9a-f]{64}$/);
  const failed = compileXPath('a >');
  assert.equal(failed.kind, 'diagnostics');
  assert.equal(failed.diagnostics[0].code, 'xpath.syntax');
});

test('the MIWG condition forms evaluate over process variables through the BPMN extension functions', () => {
  const variables = { approved: true, clarified: 'yes' };
  assert.equal(evaluateXPathBoolean(compile("bpmn:getDataObject('clarified') = 'yes'"), env(variables)), true);
  assert.equal(evaluateXPathBoolean(compile("bpmn:getDataObject('clarified') = 'no'"), env(variables)), false);
  assert.equal(evaluateXPathBoolean(compile("not(bpmn:getDataObject('approved') = 'true')"), env(variables)), false);
  assert.equal(evaluateXPathBoolean(compile("bpmn:getDataObject('approved') = 'true'"), env(variables)), true);
  assert.equal(evaluateXPathBoolean(compile('true()'), env({})), true);
});

test('XPath 1.0 data binding: a data object is a node set, so its effective boolean value is existence', () => {
  assert.equal(evaluateXPathBoolean(compile("bpmn:getDataObject('approved')"), env({ approved: false })), true);
  assert.equal(evaluateXPathBoolean(compile("bpmn:getDataObject('missing')"), env({})), false);
  // `true` without parentheses is a path step, which selects nothing in the empty context document.
  assert.equal(evaluateXPathBoolean(compile('true'), env({})), false);
});

test('paths navigate JSON objects and arrays; numbers compare numerically; values map back to JSON', () => {
  const variables = { order: { address: { name: 'A', country: 'JO' }, lines: [{ qty: 2 }, { qty: 3 }] }, amount: 1500 };
  assert.equal(evaluateXPathValue(compile("getDataInput('order')/address/country"), env(variables)), 'JO');
  assert.equal(evaluateXPathValue(compile("sum(bpmn:getDataObject('order')/lines/item/qty)"), env(variables)), 5);
  assert.equal(evaluateXPathBoolean(compile("bpmn:getDataObject('amount') > 1000"), env(variables)), true);
  assert.deepEqual(evaluateXPathValue(compile("bpmn:getDataObject('order')/address"), env(variables)), { name: 'A', country: 'JO' });
  assert.equal(evaluateXPathValue(compile("bpmn:getDataObject('missing')"), env({})), null);
});

test('every BPMN 2.0.2 extension function resolves, through the variables or a custom resolver', () => {
  const calls = [];
  const resolve = (fn, args) => {
    calls.push(`${fn}(${args.join(',')})`);
    return fn === 'getActivityProperty' ? 7 : undefined;
  };
  const e = env({ x: 'v' }, { resolve });
  for (const fn of ['getDataObject', 'getDataInput', 'getDataOutput', 'getProcessProperty', 'getProcessInstanceAttribute'])
    assert.equal(evaluateXPathValue(compile(`bpmn:${fn}('x')`), e), 'v');
  assert.equal(evaluateXPathValue(compile("bpmn:getActivityProperty('task', 'count')"), e), '7');
  assert.equal(evaluateXPathValue(compile("bpmn:getEventProperty('ev', 'p')"), e), null);
  assert.equal(evaluateXPathValue(compile("bpmn:getDataObject('parent', 'x')"), e), null);
  assert.equal(evaluateXPathValue(compile("bpmn:getChoreographyInstanceAttribute('a')"), e), null);
  assert.equal(evaluateXPathValue(compile("bpmn:getActivityInstanceAttribute('t', 'a')"), e), null);
  assert.ok(calls.includes('getActivityProperty(task,count)'));
});

test('a declared prefix for the BPMN namespace works like bpmn:', () => {
  assert.equal(evaluateXPathValue(compile("model:getDataObject('x')", { model: BPMN_MODEL_NAMESPACE }), env({ x: 1 })), '1');
});

test('the clock reads the injected time, never the host clock; literals and comments are untouched', () => {
  assert.equal(evaluateXPathValue(compile('string(current-dateTime())'), env({})), '2026-12-01T10:00:00Z');
  assert.equal(evaluateXPathValue(compile('string(current-date())'), env({})), '2026-12-01Z');
  assert.equal(evaluateXPathValue(compile('string(fn:current-dateTime())'), env({}, { now: '2030-01-01T00:00:00.000Z' })), '2030-01-01T00:00:00Z');
  assert.equal(deterministicSource("'current-date()' (: current-time() :) current-time()"), "'current-date()' (: current-time() :) xs:time($rf-now)");
});

test('evaluation is deterministic across runs', () => {
  const program = compile("concat(bpmn:getDataObject('a'), '-', string(current-dateTime()))");
  const first = evaluateXPathValue(program, env({ a: 'x' }));
  assert.equal(evaluateXPathValue(program, env({ a: 'x' })), first);
});

test('the compiler and runtime adapters: result kind, boolean conditions and failures as values', () => {
  const condition = xpathCompiler.compile("bpmn:getDataObject('approved')", {}, 'boolean');
  assert.equal(condition.result, 'boolean');
  assert.deepEqual(xpathLanguageEvaluator.evaluate(condition, { variables: { approved: 'x' }, now: '2026-12-01T10:00:00.000Z' }), { ok: true, value: true });
  const value = xpathCompiler.compile("bpmn:getDataObject('approved')", {}, 'value');
  assert.deepEqual(xpathLanguageEvaluator.evaluate(value, { variables: { approved: 'x' }, now: '2026-12-01T10:00:00.000Z' }), { ok: true, value: 'x' });
  const failing = xpathCompiler.compile("xs:integer('no')", {}, 'value');
  assert.equal(xpathLanguageEvaluator.evaluate(failing, { variables: {}, now: '2026-12-01T10:00:00.000Z' }).ok, false);
});
