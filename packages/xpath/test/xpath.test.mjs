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
  assert.equal(evaluateXPathValue(compile("bpmn:getActivityProperty('task', 'count')"), e), 7);
  assert.equal(evaluateXPathValue(compile("bpmn:getEventProperty('ev', 'p')"), e), null);
  assert.equal(evaluateXPathValue(compile("bpmn:getDataObject('parent', 'x')"), e), null);
  assert.equal(evaluateXPathValue(compile("bpmn:getChoreographyInstanceAttribute('a')"), e), null);
  assert.equal(evaluateXPathValue(compile("bpmn:getActivityInstanceAttribute('t', 'a')"), e), null);
  assert.ok(calls.includes('getActivityProperty(task,count)'));
});

test('a declared prefix for the BPMN namespace works like bpmn:', () => {
  assert.equal(evaluateXPathValue(compile("model:getDataObject('x')", { model: BPMN_MODEL_NAMESPACE }), env({ x: 1 })), 1);
});

test('the clock reads the injected time, never the host clock; literals are untouched', () => {
  assert.equal(evaluateXPathValue(compile('string(current-dateTime())'), env({})), '2026-12-01T10:00:00Z');
  assert.equal(evaluateXPathValue(compile('string(current-date())'), env({})), '2026-12-01Z');
  assert.equal(evaluateXPathValue(compile('string(fn:current-dateTime())'), env({}, { now: '2030-01-01T00:00:00.000Z' })), '2030-01-01T00:00:00Z');
  assert.equal(deterministicSource("'current-date()' (: current-time() :) current-time()"), "'current-date()'   xs:time($rf-now)");
});

test('no way of writing a clock function reaches the host clock', () => {
  const value = (source, namespaces) => evaluateXPathValue(compile(source, namespaces), env({}));
  for (const call of [
    'current-date()',
    'fn:current-date()',
    'current-date( (: today :) )',
    'current-date (: a (: b :) :) ()',
    'Q{http://www.w3.org/2005/xpath-functions}current-date()',
  ])
    assert.equal(value(`string(${call})`), '2026-12-01Z', call);
  assert.equal(value('let $today := current-date#0 return string($today())'), '2026-12-01Z');
  assert.equal(value('for $f in (current-dateTime#0, fn:current-dateTime # 0) return string($f())').join(), '2026-12-01T10:00:00Z,2026-12-01T10:00:00Z');
  assert.equal(value('let $r := random-number-generator#0 return $r()?number'), value('random-number-generator()?number'));
  const F = 'http://www.w3.org/2005/xpath-functions';
  const refused = (source, namespaces) => compileXPath(source, namespaces).diagnostics?.[0].code;
  for (const call of ['f:current-date()', 'f:current-date#0', 'f:random-number-generator()', 'f:random-number-generator#0', "f:function-lookup(xs:QName('fn:current-date'), 0)"])
    assert.equal(refused(call, { f: F }), 'xpath.host-function', call);
  for (const name of ['', 'fn:', `Q{${F}}`])
    for (const call of [
      `${name}function-lookup(QName('${F}', 'current-date'), 0)()`,
      `${name}function-lookup#2`,
      `QName('${F}', 'current-date') => ${name}function-lookup(0)`,
      `if (true()) then 1 else count((2, ${name}function-lookup(xs:QName('a'), 0)))`,
    ])
      assert.equal(refused(call), 'xpath.host-function', call);
  // `fn` always means the standard functions, also when a model declares it otherwise.
  assert.equal(refused("fn:function-lookup(QName('a', 'b'), 0)", { fn: 'http://example.com' }), 'xpath.host-function');
  assert.equal(refused("'function-lookup(1, 2)'"), undefined);
  assert.equal(refused('random-number-generator(5)?number'), undefined);
  assert.equal(refused("getDataObject('a')/function-lookup"), undefined);
  assert.equal(refused('f:random-number-generator(5)', { f: F }), 'xpath.host-function');
  const unseeded = value('random-number-generator()?number');
  for (const call of [
    "random-number-generator(getDataObject('none')/a)",
    'random-number-generator(())',
    'fn:random-number-generator (())',
    '(() => random-number-generator())',
    'random-number-generator#1(())',
    'random-number-generator(?)(())',
    '(let $f := random-number-generator#1 return $f(()))',
  ])
    assert.equal(value(`${call}?number`), unseeded, call);
  assert.equal(value('(5 => random-number-generator())?number'), value('random-number-generator(5)?number'));
  assert.notEqual(value('random-number-generator(5)?number'), unseeded);
  assert.equal(refused('1 (: not closed'), 'xpath.syntax');
});

test('a selected element maps back to exactly the value it stands for', () => {
  const order = { total: 5, paid: false, note: null, tags: [], empty: {}, one: { item: 1 }, list: [1], deep: [[1, 2], [3]], 'first name': 'A', '2nd': 'B' };
  const value = (path) => evaluateXPathValue(compile(`getDataObject('order')${path}`), env({ order }));
  assert.deepEqual(value(''), order);
  for (const key of ['total', 'paid', 'note', 'tags', 'empty', 'one', 'list', 'deep']) assert.deepEqual(value(`/${key}`), order[key], key);
  assert.deepEqual(value('/deep/item'), order.deep);
  assert.equal(value('/total/text()'), '5');
  assert.equal(value('/total + 1'), 6);
  assert.deepEqual(evaluateXPathValue(compile("map { 'a': 1, 'b': array { 1, 2 } }"), env({})), { a: 1, b: [1, 2] });
  assert.equal(evaluateXPathValue(compile("xs:date('2026-12-01')"), env({})), '2026-12-01');
});

test('a key in any script can be a path step', () => {
  const order = { größe: 'L', الاسم: 'Mo', 数量: 3 };
  for (const [key, expected] of Object.entries(order)) assert.equal(evaluateXPathValue(compile(`getDataObject('order')/${key}`), env({ order })), expected);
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
