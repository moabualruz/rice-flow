// Bounded Java regex for String.matches, replaceAll, replaceFirst and split: RE2-expressible patterns run on re2js in
// linear time; backreferences, lookaround, atomic groups and possessive quantifiers run on the step-bounded backtracker.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_JUEL_LIMITS } from '../dist/index.js';
import { regexEngineKind } from '../dist/regex/engine.js';
import { run } from './support.mjs';

const v = (value) => ({ ok: true, value, effects: [] });
const evaluate = (source, variables = {}, limits = DEFAULT_JUEL_LIMITS) => run(source, variables, { limits });

test('a catastrophic pattern finishes quickly with the right answer on the linear path', () => {
  const input = `${'a'.repeat(40)}!`;
  const started = performance.now();
  assert.deepEqual(evaluate('${s.matches("(a+)+$")}', { s: input }), v(false));
  assert.deepEqual(evaluate('${s.replaceAll("(a+)+$", "x")}', { s: input }), v(input));
  assert.deepEqual(evaluate('${s.matches("(a|aa)+b")}', { s: 'a'.repeat(5000) }), v(false));
  assert.deepEqual(evaluate('${s.split("(x+x+)+y")}', { s: 'x'.repeat(2000) }), v(['x'.repeat(2000)]));
  assert.ok(performance.now() - started < 2000, 'linear time');
  assert.deepEqual(regexEngineKind('(a+)+$'), { find: 'backtrack', whole: 're2' });
  assert.deepEqual(regexEngineKind('(a|aa)+b'), { find: 're2', whole: 're2' });
});

test('a catastrophic pattern on the backtracking path fails with juel.limit instead of hanging', () => {
  const input = `${'a'.repeat(40)}!`;
  const started = performance.now();
  // `(a+)+$` searched (not a whole match) needs Java's `$`, which RE2 lacks, so it runs on the backtracker.
  const found = evaluate('${s.replaceAll("(a+)+$", "x")}', { s: input }, { maxSteps: 100_000, maxDepth: 200, maxStringLength: 1_000_000 });
  assert.equal(found.ok, false);
  assert.equal(found.failure.code, 'juel.limit');
  const backref = evaluate('${s.matches("(a+)+\\\\1b")}', { s: input }, { maxSteps: 50_000, maxDepth: 200, maxStringLength: 1_000_000 });
  assert.equal(backref.ok, false);
  assert.equal(backref.failure.code, 'juel.limit');
  assert.ok(performance.now() - started < 2000, 'bounded by maxSteps');
});

test('backreferences, lookaround, atomic groups and possessive quantifiers run (bounded) with Java semantics', () => {
  check([
    ['${"abab".matches("(ab)\\\\1")}', true],
    ['${"abac".matches("(ab)\\\\1")}', false],
    ['${"aA".matches("(?i)(a)\\\\1")}', true],
    ['${"xyzxyz".matches("(?<w>x.z)\\\\k<w>")}', true],
    ['${"the the cat".replaceAll("\\\\b(\\\\w+) \\\\1\\\\b", "$1")}', 'the cat'],
    ['${"price: 30 USD, 40 EUR".replaceAll("\\\\d+(?= EUR)", "#")}', 'price: 30 USD, # EUR'],
    ['${"foobar barbar".replaceAll("(?<=foo)bar", "X")}', 'fooX barbar'],
    ['${"foobar barbar".replaceAll("(?<!foo)bar", "X")}', 'foobar XX'],
    ['${"aaa".matches("a*+a")}', false],
    ['${"aaa".matches("(?>a*)a")}', false],
    ['${"aaab".matches("a++b")}', true],
    ['${s.matches("abc$")}', false, { s: 'abc\n' }],
    ['${s.replaceAll("c$", "C")}', 'abC\n', { s: 'abc\n' }],
    ['${s.replaceAll("(?m)^l", "L")}', 'L1\nL2', { s: 'l1\nl2' }],
  ]);
  assert.deepEqual(regexEngineKind('(ab)\\1'), { find: 'backtrack', whole: 'backtrack' });
});

test('Java semantics: whole-string matches, $n and ${name} replacements, escapes, split rules, classes', () => {
  check([
    ['${"abc".matches("a.c")}', true],
    ['${"abc".matches("b")}', false],
    ['${"abc".matches("^[a-c]+$")}', true],
    ['${s.matches("a.c")}', false, { s: 'a\nc' }],
    ['${s.matches("(?s)a.c")}', true, { s: 'a\nc' }],
    ['${"ABC".matches("(?i)abc")}', true],
    ['${"2026-12-01".replaceAll("(\\\\d+)-(\\\\d+)-(\\\\d+)", "$3/$2/$1")}', '01/12/2026'],
    ['${"2026-12".replaceAll("(?<y>\\\\d+)-(?<m>\\\\d+)", "${m}.${y}")}', '12.2026'],
    ['${"a1b22".replaceFirst("([0-9])", "<$1>")}', 'a<1>b22'],
    ['${"cost".replaceAll("cost", "\\\\$5")}', '$5'],
    ['${"a1b2".replaceAll("([0-9])", "$10")}', 'a10b20'],
    ['${"a1b2".replaceAll("[0-9]", "$10")}', { code: 'juel.invocation' }],
    ['${"abc".replaceAll("", "-")}', '-a-b-c-'],
    ['${"boo:and:foo".split("o")}', ['b', '', ':and:f']],
    ['${"boo:and:foo".split("o", -1)}', ['b', '', ':and:f', '', '']],
    ['${"boo:and:foo".split("o", 2)}', ['b', 'o:and:foo']],
    ['${"abc".split("")}', ['a', 'b', 'c']],
    ['${"".split(",")}', ['']],
    ['${",a,,b,".split(",")}', ['', 'a', '', 'b']],
    ['${"a1b2c3".replaceAll("[a-z&&[^b]]", "_")}', '_1b2_3'],
    ['${"a.b".split("\\\\.")}', ['a', 'b']],
    ['${"x\\\\Qa.b\\\\E".matches("x\\\\Qa.b\\\\E")}', false],
    ['${"xa.b".matches("x\\\\Qa.b\\\\E")}', true],
    ['${"Ab9_".matches("\\\\p{Upper}\\\\p{Lower}\\\\d\\\\w")}', true],
    ['${"é".matches("\\\\p{L}")}', true],
    ['${s.replaceAll("\\\\s+", " ")}', 'tab here', { s: 'tab\there' }],
  ]);
  for (const [source, code] of [
    ['${"a".matches("(")}', 'juel.invocation'],
    ['${"a".matches("a{2,1}")}', 'juel.invocation'],
    ['${"a".replaceAll("a", "$2")}', 'juel.invocation'],
    ['${"a".replaceAll("a", "${nope}")}', 'juel.invocation'],
    ['${"a".replaceAll("a", "\\\\")}', 'juel.invocation'],
    ['${"a".matches("\\\\p{NoSuchProperty}")}', 'juel.invocation'],
  ]) {
    const result = evaluate(source);
    assert.equal(result.ok, false, source);
    assert.equal(result.failure.code, code, `${source}: ${result.failure.message}`);
  }
});

test('a replacement result is held to maxStringLength', () => {
  const result = evaluate('${s.replaceAll("a", "aaaaaaaaaa")}', { s: 'a'.repeat(50) }, { maxSteps: 100_000, maxDepth: 200, maxStringLength: 100 });
  assert.equal(result.ok, false);
  assert.equal(result.failure.code, 'juel.limit');
});

function check(rows) {
  for (const [source, expected, variables] of rows) {
    const result = evaluate(source, variables);
    if (expected !== null && typeof expected === 'object' && 'code' in expected) {
      assert.equal(result.ok, false, source);
      assert.equal(result.failure.code, expected.code, source);
    } else assert.deepEqual(result, v(expected), source);
  }
}

test('the method table is unchanged: the regex methods keep their names and arities', async () => {
  const { METHOD_TABLE } = await import('../dist/index.js');
  assert.deepEqual(
    METHOD_TABLE,
    [
      'BigDecimal.abs/0',
      'BigDecimal.add/1',
      'BigDecimal.compareTo/1',
      'BigDecimal.multiply/1',
      'BigDecimal.negate/0',
      'BigDecimal.precision/0',
      'BigDecimal.scale/0',
      'BigDecimal.setScale/1',
      'BigDecimal.setScale/2',
      'BigDecimal.signum/0',
      'BigDecimal.stripTrailingZeros/0',
      'BigDecimal.subtract/1',
      'BigDecimal.toBigInteger/0',
      'BigDecimal.toPlainString/0',
      'BigInteger.abs/0',
      'BigInteger.add/1',
      'BigInteger.divide/1',
      'BigInteger.mod/1',
      'BigInteger.multiply/1',
      'BigInteger.negate/0',
      'BigInteger.pow/1',
      'BigInteger.remainder/1',
      'BigInteger.signum/0',
      'BigInteger.subtract/1',
      'Boolean.booleanValue/0',
      'Boolean.compareTo/1',
      'Boolean.hashCode/0',
      'Double.isInfinite/0',
      'Double.isNaN/0',
      'List.contains/1',
      'List.containsAll/1',
      'List.get/1',
      'List.indexOf/1',
      'List.isEmpty/0',
      'List.lastIndexOf/1',
      'List.size/0',
      'List.subList/2',
      'Long.hashCode/0',
      'Map.containsKey/1',
      'Map.containsValue/1',
      'Map.get/1',
      'Map.getOrDefault/2',
      'Map.isEmpty/0',
      'Map.keySet/0',
      'Map.size/0',
      'Map.values/0',
      'Number.byteValue/0',
      'Number.compareTo/1',
      'Number.doubleValue/0',
      'Number.floatValue/0',
      'Number.intValue/0',
      'Number.longValue/0',
      'Number.shortValue/0',
      'Object.equals/1',
      'Object.toString/0',
      'String.charAt/1',
      'String.compareTo/1',
      'String.compareToIgnoreCase/1',
      'String.concat/1',
      'String.contains/1',
      'String.endsWith/1',
      'String.equalsIgnoreCase/1',
      'String.hashCode/0',
      'String.indexOf/1',
      'String.indexOf/2',
      'String.isBlank/0',
      'String.isEmpty/0',
      'String.lastIndexOf/1',
      'String.lastIndexOf/2',
      'String.length/0',
      'String.matches/1',
      'String.repeat/1',
      'String.replace/2',
      'String.replaceAll/2',
      'String.replaceFirst/2',
      'String.split/1',
      'String.split/2',
      'String.startsWith/1',
      'String.startsWith/2',
      'String.strip/0',
      'String.substring/1',
      'String.substring/2',
      'String.toLowerCase/0',
      'String.toUpperCase/0',
      'String.trim/0',
    ].sort(),
  );
});
