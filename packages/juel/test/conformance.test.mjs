// Conformance per Jakarta Expression Language 2.2 section, as JUEL (the EL implementation Camunda 7 embeds) behaves.
// Each row: [source, variables, expected], where expected is { value } (the JSON result) or { code } (a failure code).
import assert from 'node:assert/strict';
import test from 'node:test';
import { hostObject, juel, run } from './support.mjs';

function check(rows, options = {}) {
  for (const [source, variables, expected, rowOptions] of rows) {
    const result = run(source, variables, { ...options, ...rowOptions });
    if ('code' in expected) {
      assert.equal(result.ok, false, `${source} should fail with ${expected.code}, got ${JSON.stringify(result)}`);
      assert.equal(result.failure.code, expected.code, `${source}: ${result.failure.message}`);
    } else {
      assert.equal(result.ok, true, `${source}: ${JSON.stringify(result)}`);
      assert.deepEqual(result.value, expected.value, source);
    }
  }
}

const v = (value) => ({ value });
const fails = (code) => ({ code });

function syntaxError(source) {
  const program = juel.compileExpression(source);
  assert.equal(program.kind, 'diagnostics', `${source} should not compile`);
  assert.equal(program.diagnostics[0].code, 'juel.syntax');
  assert.equal(typeof program.diagnostics[0].from, 'number');
}

test('1.2 composite expressions, literal text and escapes', () => {
  check([
    ['hello', {}, v('hello')],
    ['', {}, v('')],
    ['${1}', {}, v(1)],
    ['a${1}b', {}, v('a1b')],
    ['${null}x', {}, v('x')],
    ['${a}${b}', { a: 1, b: 'z' }, v('1z')],
    ['\\${x}', {}, v('${x}')],
    ['\\#{x} and ${1}', {}, v('#{x} and 1')],
    ['a\\b', {}, v('a\\b')],
    ['#{1 + 1}', {}, v(2)],
    ['${"}"}', {}, v('}')],
    ["${'it\\'s'}", {}, v("it's")],
    ['${"say \\"hi\\""}', {}, v('say "hi"')],
    ["${'back\\\\slash'}", {}, v('back\\slash')],
    ['true', {}, v(true), { expectedType: 'boolean' }],
    ['42', {}, v(42), { expectedType: 'long' }],
    ['${1}${2}', {}, v(12), { expectedType: 'long' }],
  ]);
  for (const bad of ['${1}#{2}', '${}', '${1', "${'a\\nb'}", '${1 +}', '${(1}', '${1 2}', '${a.}', '${a[1}', '${"open}']) syntaxError(bad);
  const literal = juel.compileExpression('plain text');
  assert.equal(literal.literal, true);
  assert.equal(juel.compileExpression('${x}').literal, false);
});

test('1.3 literals', () => {
  check([
    ['${true}', {}, v(true)],
    ['${false}', {}, v(false)],
    ['${null}', {}, v(null)],
    ["${'single'}", {}, v('single')],
    ['${"double"}', {}, v('double')],
    ['${123}', {}, v(123)],
    ['${1.5}', {}, v(1.5)],
    ['${1e3}', {}, v(1000)],
    ['${1.5E-1}', {}, v(0.15)],
    ['${.5}', {}, v(0.5)],
    ['${1.}', {}, v(1)],
    ['${9223372036854775807}', {}, v('9223372036854775807')],
  ]);
  syntaxError('${9223372036854775808}');
});

test('1.6 property access with . and [] on maps, lists, value beans and null', () => {
  const vars = { m: { a: { b: 5 }, 'x y': 1 }, l: [10, 20], s: 'abc', n: null };
  check([
    ['${m.a.b}', vars, v(5)],
    ['${m["a"]["b"]}', vars, v(5)],
    ["${m['x y']}", vars, v(1)],
    ['${m.missing}', vars, v(null)],
    ['${m.missing.deeper}', vars, v(null)],
    ['${m[1]}', vars, v(null)],
    ['${m[null]}', vars, v(null)],
    ['${n.anything}', vars, v(null)],
    ['${l[1]}', vars, v(20)],
    ['${l["0"]}', vars, v(10)],
    ['${l[1.9]}', vars, v(20)],
    ['${l[5]}', vars, v(null)],
    ['${l[-1]}', vars, v(null)],
    ['${l["x"]}', vars, fails('juel.coercion')],
    ['${l.size}', vars, fails('juel.coercion')],
    ['${s["empty"]}', vars, v(false)],
    ['${""["empty"]}', vars, v(true)],
    ['${s.bytes}', vars, v([97, 98, 99])],
    ['${s.nope}', vars, fails('juel.property-not-found')],
    ['${missing}', vars, fails('juel.unknown-identifier')],
  ]);
});

test('1.7 arithmetic: Long, Double, BigInteger and BigDecimal rules, overflow and division', () => {
  const big = {
    resolve: (name) =>
      ({ d: { kind: 'bigDecimal', value: '1.10' }, b: { kind: 'bigInteger', value: '10' }, h: { kind: 'bigInteger', value: '123456789012345678901234567890' } })[name],
  };
  check([
    ['${1 + 2}', {}, v(3)],
    ['${1 + 2.0}', {}, v(3)],
    ['${"1" + 2}', {}, v(3)],
    ['${"1.5" + 1}', {}, v(2.5)],
    ['${"1e1" + 1}', {}, v(11)],
    ['${null + null}', {}, v(0)],
    ['${null + 1}', {}, v(1)],
    ['${"" + 1}', {}, v(1)],
    ['${"a" + 1}', {}, fails('juel.coercion')],
    ['${true + 1}', {}, fails('juel.coercion')],
    ['${l + 1}', { l: [1] }, fails('juel.coercion')],
    ['${9223372036854775807 + 1}', {}, v('-9223372036854775808')],
    ['${5 - 7}', {}, v(-2)],
    ['${6 * 7}', {}, v(42)],
    ['${0.1 + 0.2}', {}, v(0.30000000000000004)],
    ['${10 / 4}', {}, v(2.5)],
    ['${10 div 4}', {}, v(2.5)],
    ['${4 / 2}', {}, v(2)],
    ['${null / null}', {}, v(0)],
    ['${1 / 0}', {}, v('Infinity')],
    ['${-1 / 0}', {}, v('-Infinity')],
    ['${0 / 0}', {}, v('NaN')],
    ['${10 % 3}', {}, v(1)],
    ['${10 mod 3}', {}, v(1)],
    ['${-7 % 3}', {}, v(-1)],
    ['${10.5 % 3}', {}, v(1.5)],
    ['${10 % 0}', {}, fails('juel.arithmetic')],
    ['${10.0 % 0}', {}, v('NaN')],
    ['${-"2"}', {}, v(-2)],
    ['${-"2.5"}', {}, v(-2.5)],
    ['${-null}', {}, v(0)],
    ['${-true}', {}, fails('juel.coercion')],
    ['${d + 1}', {}, v('2.10'), { resolver: big, expectedType: 'string' }],
    ['${d + 1}', {}, v(2.1), { resolver: big }],
    ['${d * 2}', {}, v('2.20'), { resolver: big, expectedType: 'string' }],
    ['${d / 3}', {}, v('0.37'), { resolver: big, expectedType: 'string' }],
    ['${d / 0}', {}, fails('juel.arithmetic'), { resolver: big }],
    ['${d % 1}', {}, v(0.10000000000000009), { resolver: big }],
    ['${b / 4}', {}, v(3), { resolver: big }],
    ['${b + 1.5}', {}, v(11.5), { resolver: big }],
    ['${b + 1}', {}, v(11), { resolver: big }],
    ['${b % 3}', {}, v(1), { resolver: big }],
    ['${h + 1}', {}, v('123456789012345678901234567891'), { resolver: big }],
    ['${-h}', {}, v('-123456789012345678901234567890'), { resolver: big }],
    ['${-d}', {}, v('-1.10'), { resolver: big, expectedType: 'string' }],
  ]);
});

test('1.8 relational and equality operators with their coercions', () => {
  check([
    ['${1 < 2}', {}, v(true)],
    ['${1 lt 2}', {}, v(true)],
    ['${2 > 1}', {}, v(true)],
    ['${2 gt 1}', {}, v(true)],
    ['${2 <= 2}', {}, v(true)],
    ['${2 le 1}', {}, v(false)],
    ['${2 >= 3}', {}, v(false)],
    ['${2 ge 2}', {}, v(true)],
    ['${"a" < "b"}', {}, v(true)],
    ['${"B" < "a"}', {}, v(true)],
    ['${"10" < 9}', {}, v(false)],
    ['${1.5 > 1}', {}, v(true)],
    ['${null < 1}', {}, v(false)],
    ['${null <= null}', {}, v(true)],
    ['${null < null}', {}, v(false)],
    ['${true > false}', {}, v(true)],
    ['${"a" < 1}', {}, fails('juel.coercion')],
    ['${l < 1}', { l: [] }, fails('juel.coercion')],
    ['${1 == 1.0}', {}, v(true)],
    ['${"1" == 1}', {}, v(true)],
    ['${"a" == 1}', {}, fails('juel.coercion')],
    ['${null == null}', {}, v(true)],
    ['${null == 0}', {}, v(false)],
    ['${true == "true"}', {}, v(true)],
    ['${true == "yes"}', {}, v(false)],
    ['${"x" == "x"}', {}, v(true)],
    ['${1 eq 1}', {}, v(true)],
    ['${1 ne 2}', {}, v(true)],
    ['${1 != 1}', {}, v(false)],
    ['${a == b}', { a: [1, { k: 'v' }], b: [1, { k: 'v' }] }, v(true)],
    ['${a == b}', { a: { k: 1 }, b: { k: 2 } }, v(false)],
    ['${region == "USA"}', { region: 'USA' }, v(true)],
  ]);
});

test('1.9 logical operators coerce to Boolean and short-circuit', () => {
  check([
    ['${true && false}', {}, v(false)],
    ['${true and true}', {}, v(true)],
    ['${false || true}', {}, v(true)],
    ['${false or false}', {}, v(false)],
    ['${!true}', {}, v(false)],
    ['${not false}', {}, v(true)],
    ['${"true" && true}', {}, v(true)],
    ['${"TRUE" && true}', {}, v(true)],
    ['${null || false}', {}, v(false)],
    ['${1 && true}', {}, fails('juel.coercion')],
    ['${false && missing}', {}, v(false)],
    ['${true || missing}', {}, v(true)],
    ['${true && missing}', {}, fails('juel.unknown-identifier')],
  ]);
});

test('1.10 empty', () => {
  check([
    ['${empty null}', {}, v(true)],
    ['${empty ""}', {}, v(true)],
    ['${empty "a"}', {}, v(false)],
    ['${empty l}', { l: [] }, v(true)],
    ['${empty m}', { m: {} }, v(true)],
    ['${empty 0}', {}, v(false)],
    ['${not empty x}', { x: [1] }, v(true)],
    ['${!empty x}', { x: 'a' }, v(true)],
    ['${empty x.y}', { x: {} }, v(true)],
  ]);
});

test('1.11 conditional operator', () => {
  check([
    ['${true ? 1 : 2}', {}, v(1)],
    ['${"false" ? 1 : 2}', {}, v(2)],
    ['${null ? 1 : 2}', {}, v(2)],
    ['${a ? b ? 1 : 2 : 3}', { a: true, b: false }, v(2)],
    ['${a ? 1 : b ? 2 : 3}', { a: false, b: true }, v(2)],
    ['${false ? missing : "ok"}', {}, v('ok')],
    ['${1 ? 1 : 2}', {}, fails('juel.coercion')],
  ]);
});

test('1.12 operator precedence and associativity', () => {
  check([
    ['${1 + 2 * 3}', {}, v(7)],
    ['${(1 + 2) * 3}', {}, v(9)],
    ['${1 + 2 == 3}', {}, v(true)],
    ['${!true == false}', {}, v(true)],
    ['${-2 * -3}', {}, v(6)],
    ['${10 - 2 - 3}', {}, v(5)],
    ['${100 / 10 / 2}', {}, v(5)],
    ['${true || false && false}', {}, v(true)],
    ['${1 < 2 == 2 > 1}', {}, v(true)],
    ['${empty "" && true}', {}, v(true)],
    ['${- - 2}', {}, v(2)],
    ['${a.b[0].c}', { a: { b: [{ c: 'deep' }] } }, v('deep')],
  ]);
});

test('1.15 functions through the function mapper', () => {
  const functions = {
    'fn:upper': ([s]) => ({ ok: true, value: String(s).toUpperCase() }),
    now: () => ({ ok: true, value: { kind: 'long', value: '1700000000000' } }),
    'fn:fail': () => ({ ok: false, failure: { code: 'juel.host', message: 'boom' } }),
  };
  check(
    [
      ['${fn:upper("a")}', {}, v('A')],
      ['${now()}', {}, v(1700000000000)],
      ['${fn:missing()}', {}, fails('juel.unknown-function')],
      ['${fn:fail()}', {}, fails('juel.host')],
    ],
    { functions },
  );
  check([['${now()}', {}, fails('juel.unknown-function')]]);
  const program = juel.compileExpression('${fn:upper(a) + now() + b.c}');
  assert.deepEqual(program.functions, ['fn:upper', 'now']);
  assert.deepEqual(program.identifiers, ['a', 'b']);
});

test('1.17 reserved words', () => {
  for (const bad of ['${and}', '${a instanceof b}', '${x.empty()}'.replace('empty', 'and'), '${div}', '${null.true}', '${s.empty}']) syntaxError(bad);
});

test('1.18 coercion to the expected type, and Java string forms', () => {
  check([
    ['${"5"}', {}, v(5), { expectedType: 'long' }],
    ['${"x"}', {}, fails('juel.coercion'), { expectedType: 'long' }],
    ['${"1.5"}', {}, fails('juel.coercion'), { expectedType: 'long' }],
    ['${1.9}', {}, v(1), { expectedType: 'long' }],
    ['${-1.9}', {}, v(-1), { expectedType: 'long' }],
    ['${null}', {}, v(0), { expectedType: 'long' }],
    ['${true}', {}, fails('juel.coercion'), { expectedType: 'long' }],
    ['${"1.5"}', {}, v(1.5), { expectedType: 'double' }],
    ['${" 2 "}', {}, v(2), { expectedType: 'double' }],
    ['${"2d"}', {}, v(2), { expectedType: 'double' }],
    ['${null}', {}, v(''), { expectedType: 'string' }],
    ['${null}', {}, v(false), { expectedType: 'boolean' }],
    ['${"yes"}', {}, v(false), { expectedType: 'boolean' }],
    ['${"True"}', {}, v(true), { expectedType: 'boolean' }],
    ['${1}', {}, fails('juel.coercion'), { expectedType: 'boolean' }],
    ['${3}', {}, v('3'), { expectedType: 'string' }],
    ['${1.0}', {}, v('1.0'), { expectedType: 'string' }],
    ['${1e7}', {}, v('1.0E7'), { expectedType: 'string' }],
    ['${1234567.5}', {}, v('1234567.5'), { expectedType: 'string' }],
    ['${0.001}', {}, v('0.001'), { expectedType: 'string' }],
    ['${0.0001}', {}, v('1.0E-4'), { expectedType: 'string' }],
    ['${-0.0}', {}, v('-0.0'), { expectedType: 'string' }],
    ['${1.5e300 * 1e10}', {}, v('Infinity'), { expectedType: 'string' }],
    ['${l}', { l: [1, null, 'a', 2.5] }, v('[1, null, a, 2.5]'), { expectedType: 'string' }],
    ['${m}', { m: { a: 1, b: [true] } }, v('{a=1, b=[true]}'), { expectedType: 'string' }],
    ['${true}', {}, v('true'), { expectedType: 'string' }],
    ['x=${1.0}', {}, v('x=1.0')],
  ]);
});

test('1.19 method calls on values through the fixed Java method table', () => {
  const vars = { l: [1, 2, 3], m: { a: 1 }, n: 5, d: 2.5, s: 'abc', none: null };
  check([
    ['${"abc".length()}', vars, v(3)],
    ['${s.toUpperCase()}', vars, v('ABC')],
    ['${"A".toLowerCase()}', vars, v('a')],
    ['${"a,b,,".split(",")}', vars, v(['a', 'b'])],
    ['${",a".split(",")}', vars, v(['', 'a'])],
    ['${"a1b2".split("[0-9]", 2)}', vars, v(['a', 'b2'])],
    ['${s.substring(1)}', vars, v('bc')],
    ['${s.substring(1, 2)}', vars, v('b')],
    ['${s.substring(5)}', vars, fails('juel.invocation')],
    ['${s.contains("b")}', vars, v(true)],
    ['${s.contains(1)}', vars, fails('juel.coercion')],
    ['${s.startsWith("a")}', vars, v(true)],
    ['${s.startsWith("b", 1)}', vars, v(true)],
    ['${s.endsWith("c")}', vars, v(true)],
    ['${s.indexOf("c")}', vars, v(2)],
    ['${s.indexOf(98)}', vars, v(1)],
    ['${s.lastIndexOf("a")}', vars, v(0)],
    ['${" x ".trim()}', vars, v('x')],
    ['${" x ".strip()}', vars, v('x')],
    ['${s.replace("b", "X")}', vars, v('aXc')],
    ['${"a1b22".replaceAll("[0-9]+", "#")}', vars, v('a#b#')],
    ['${"a1b22".replaceFirst("([0-9])", "<$1>")}', vars, v('a<1>b22')],
    ['${s.matches("a.c")}', vars, v(true)],
    ['${s.matches("b")}', vars, v(false)],
    ['${s.matches("(")}', vars, fails('juel.invocation')],
    ['${s.equals("abc")}', vars, v(true)],
    ['${"Abc".equalsIgnoreCase("aBC")}', vars, v(true)],
    ['${s.compareTo("abd")}', vars, v(-1)],
    ['${s.charAt(1)}', vars, v('b')],
    ['${s.concat(1)}', vars, v('abc1')],
    ['${s.isEmpty()}', vars, v(false)],
    ['${"  ".isBlank()}', vars, v(true)],
    ['${"ab".repeat(2)}', vars, v('abab')],
    ['${s.hashCode()}', vars, v(96354)],
    ['${s.toString()}', vars, v('abc')],
    ['${s.nope()}', vars, fails('juel.method-not-found')],
    ['${s.length(1)}', vars, fails('juel.method-not-found')],
    ['${s["length"]()}', vars, v(3)],
    ['${none.anything()}', vars, fails('juel.property-not-found')],
    ['${s[none]()}', vars, fails('juel.property-not-found')],
    ['${"a".compareTo("abc")}', vars, v(-2)],
    ['${"b".compareTo("a")}', vars, v(1)],
    ['${"a".compareTo("c")}', vars, v(-2)],
    ['${l.size()}', vars, v(3)],
    ['${l.contains(2)}', vars, v(true)],
    ['${l.contains("2")}', vars, v(false)],
    ['${l.containsAll(l)}', vars, v(true)],
    ['${l.get(0)}', vars, v(1)],
    ['${l.get(9)}', vars, fails('juel.invocation')],
    ['${l.indexOf(3)}', vars, v(2)],
    ['${l.lastIndexOf(9)}', vars, v(-1)],
    ['${l.subList(1, 3)}', vars, v([2, 3])],
    ['${l.isEmpty()}', vars, v(false)],
    ['${l.toString()}', vars, v('[1, 2, 3]')],
    ['${m.containsKey("a")}', vars, v(true)],
    ['${m.containsValue(1)}', vars, v(true)],
    ['${m.get("a")}', vars, v(1)],
    ['${m.get("z")}', vars, v(null)],
    ['${m.getOrDefault("z", 5)}', vars, v(5)],
    ['${m.keySet()}', vars, v(['a'])],
    ['${m.values()}', vars, v([1])],
    ['${m.size()}', vars, v(1)],
    ['${m.isEmpty()}', vars, v(false)],
    ['${n.doubleValue()}', vars, v(5)],
    ['${n.doubleValue()}', vars, v('5.0'), { expectedType: 'string' }],
    ['${n.toString()}', vars, v('5')],
    ['${n.intValue()}', vars, v(5)],
    ['${d.intValue()}', vars, v(2)],
    ['${d.longValue()}', vars, v(2)],
    ['${d.isNaN()}', vars, v(false)],
    ['${n.equals(5)}', vars, v(true)],
    ['${n.equals(5.0)}', vars, v(false)],
    ['${n.compareTo(7)}', vars, v(-1)],
    ['${n.compareTo(7.0)}', vars, fails('juel.invocation')],
    ['${n.hashCode()}', vars, v(5)],
    ['${true.toString()}', vars, v('true')],
    ['${true.booleanValue()}', vars, v(true)],
    ['${false.hashCode()}', vars, v(1237)],
  ]);
  const big = { resolve: (name) => ({ d: { kind: 'bigDecimal', value: '2.345' }, b: { kind: 'bigInteger', value: '7' } })[name] };
  check(
    [
      ['${d.setScale(2, 4)}', {}, v('2.35'), { expectedType: 'string' }],
      ['${d.setScale(2, 6)}', {}, v('2.34'), { expectedType: 'string' }],
      ['${d.setScale(1, 1)}', {}, v('2.3'), { expectedType: 'string' }],
      ['${d.setScale(1)}', {}, fails('juel.invocation')],
      ['${d.setScale(4)}', {}, v('2.3450'), { expectedType: 'string' }],
      ['${d.scale()}', {}, v(3)],
      ['${d.precision()}', {}, v(4)],
      ['${d.negate()}', {}, v(-2.345)],
      ['${d.add(1)}', {}, v(3.345)],
      ['${d.toPlainString()}', {}, v('2.345')],
      ['${d.toBigInteger()}', {}, v(2)],
      ['${b.pow(3)}', {}, v(343)],
      ['${b["mod"](3)}', {}, v(1)],
      ['${b.signum()}', {}, v(1)],
      ['${b.intValue()}', {}, v(7)],
    ],
    { resolver: big },
  );
});

test('identifiers: context names, then variables, then the resolver; host objects report effects', () => {
  const log = [];
  const execution = hostObject(
    'execution',
    {
      properties: { processInstanceId: 'pi-1' },
      methods: {
        getVariable: (name) => ({ ok: true, value: name === 'a' ? 'A' : null }),
        setVariable: (name, value) => ({
          ok: true,
          value: null,
          effects: [{ kind: 'setVariable', name, value: value?.kind === 'long' ? Number(value.value) : value, local: false }],
        }),
      },
    },
    log,
  );
  const mailer = hostObject('bean:mailer', { methods: { send: (to) => ({ ok: true, value: `sent to ${to}` }) } }, log);
  const resolver = {
    contextNames: ['execution'],
    resolve: (name) => (name === 'execution' ? { kind: 'object', object: execution } : name === 'mailer' ? { kind: 'object', object: mailer } : undefined),
  };
  const shadowed = { execution: 'a variable', mailer: 'a variable wins over a bean' };
  assert.deepEqual(run('${execution.processInstanceId}', shadowed, { resolver }), { ok: true, value: 'pi-1', effects: [] });
  assert.deepEqual(run('${mailer}', shadowed, { resolver }), { ok: true, value: 'a variable wins over a bean', effects: [] });
  assert.deepEqual(run('${mailer.send("x")}', {}, { resolver }), { ok: true, value: 'sent to x', effects: [] });
  assert.deepEqual(run('${execution.getVariable("a")}', {}, { resolver }), { ok: true, value: 'A', effects: [] });
  assert.deepEqual(run('${execution.setVariable("b", 2)}', {}, { resolver }), {
    ok: true,
    value: null,
    effects: [{ kind: 'setVariable', name: 'b', value: 2, local: false }],
  });
  const failed = run('${execution.setVariable("b", 2) == null && execution.nope}', {}, { resolver });
  assert.equal(failed.ok, false);
  assert.equal(failed.failure.code, 'juel.property-not-found');
  assert.equal('effects' in failed, false, 'effects are reported only on success');
  const object = run('${mailer}', {}, { resolver });
  assert.equal(object.failure.code, 'juel.coercion');
  assert.ok(log.includes('bean:mailer.send(1)'));
});

test('limits bound steps, depth and string length', () => {
  const limits = { maxSteps: 10, maxDepth: 200, maxStringLength: 1000 };
  check([['${1+1+1+1+1+1+1+1+1+1+1+1}', {}, fails('juel.limit')]], { limits });
  check([['${-(-(-(-(-(-(-(-1)))))))}', {}, fails('juel.limit')]], { limits: { maxSteps: 1000, maxDepth: 5, maxStringLength: 1000 } });
  check([['${"aaaa".repeat(1000)}', {}, fails('juel.limit')]], { limits: { maxSteps: 1000, maxDepth: 50, maxStringLength: 100 } });
  check([['${a}${a}${a}', { a: 'x'.repeat(40) }, fails('juel.limit')]], { limits: { maxSteps: 1000, maxDepth: 50, maxStringLength: 100 } });
  const big = { resolve: (name) => (name === 'b' ? { kind: 'bigInteger', value: '12345' } : undefined) };
  check(
    [
      ['${b.pow(2147483647)}', {}, fails('juel.limit')],
      ['${b.pow(3)}', {}, v(1881365963625)],
      ['${"x".repeat(2147483647)}', {}, fails('juel.limit')],
      ['${"1E-999999999" + 1.5}', {}, v(1.5)],
      ['${b + "1E-999999999"}', {}, fails('juel.coercion')],
    ],
    { resolver: big, limits: { maxSteps: 1000, maxDepth: 50, maxStringLength: 100 } },
  );
  const deep = `\${${'('.repeat(5000)}1${')'.repeat(5000)}}`;
  const program = juel.compileExpression(deep);
  assert.equal(program.kind, 'diagnostics');
  assert.match(program.diagnostics[0].message, /nest deeper/);
  assert.equal(juel.compileExpression(`\${${'-'.repeat(5000)}1}`).kind, 'diagnostics');
  assert.equal(juel.compileExpression(`\${${'a ? '.repeat(5000)}1${' : 2'.repeat(5000)}}`).kind, 'diagnostics');
  const wide = run(`\${${Array(3000).fill('1').join(' + ')}}`, {}, { limits: { maxSteps: 100_000, maxDepth: 100, maxStringLength: 100 } });
  assert.equal(wide.failure.code, 'juel.limit', 'a long left-associative chain hits maxDepth, not the host stack');
});

test('programs are JSON and evaluate the same after a round trip', () => {
  const program = juel.compileExpression('${a.b[0] > 1 ? "yes" : fn:no()}', { expectedType: 'string' });
  const copy = JSON.parse(JSON.stringify(program));
  assert.deepEqual(copy, program);
  const env = { variables: { a: { b: [2] } }, limits: { maxSteps: 100, maxDepth: 50, maxStringLength: 100 } };
  assert.deepEqual(juel.evaluate(copy, env), juel.evaluate(program, env));
  assert.equal(program.evaluator.id, 'rice-flow.juel');
  assert.match(program.evaluator.implementationDigest, /^[0-9a-f]{64}$/);
});

test('toFeel translates only constant programs, where the translation is exact', () => {
  const feel = (source, expectedType) => juel.toFeel(juel.compileExpression(source, expectedType ? { expectedType } : undefined));
  assert.equal(feel('${1 + 2}'), '3');
  assert.equal(feel('${10 / 4}'), '2.5');
  assert.equal(feel('abc'), '"abc"');
  assert.equal(feel('say "${1}"'), '"say \\"1\\""');
  assert.equal(feel('${"a"}', 'boolean'), 'false');
  assert.equal(feel('${null}'), 'null');
  assert.equal(feel('${1e21}'), '1000000000000000000000');
  assert.equal(feel('${x}'), undefined);
  assert.equal(feel('${x > 5}', 'boolean'), undefined);
  assert.equal(feel('${fn:f()}'), undefined);
  assert.equal(feel('${1 % 0}'), undefined);
});
