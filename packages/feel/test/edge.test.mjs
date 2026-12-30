// The owned FEEL edge suite: decimal arithmetic, temporal values and DST, ranges, names, null and error propagation,
// unary tests, limits and program serializability. The DMN TCK FEEL slice is the conformance gate; these cases pin the
// semantics the slice touches only lightly.
import assert from 'node:assert/strict';
import test from 'node:test';
import { env, evaluator, feel, n, run, show, test as unary } from './helpers.mjs';

const cases = (name, table) =>
  test(name, () => {
    for (const [source, expected, vars] of table) assert.equal(show(source, vars ?? {}), expected, source);
  });

cases('decimal128 arithmetic is exact and rounds half even at 34 digits', [
  ['0.1 + 0.2', '0.3'],
  ['0.1 + 0.2 = 0.3', 'true'],
  ['1 / 3', '0.3333333333333333333333333333333333'],
  ['2 / 3', '0.6666666666666666666666666666666667'],
  ['10000000000000000000000000000000000 + 1', '1E+34'],
  ['1.10 * 3', '3.3'],
  ['decimal(2.5, 0)', '2'],
  ['decimal(3.5, 0)', '4'],
  ['decimal(-2.5, 0)', '-2'],
  ['round half up(-2.5, 0)', '-3'],
  ['round half down(2.5, 0)', '2'],
  ['round up(1.1, 0)', '2'],
  ['round down(-1.9, 0)', '-1'],
  ['floor(-1.5)', '-2'],
  ['ceiling(-1.5)', '-1'],
  ['floor(1.567, 2)', '1.56'],
  ['decimal(1234.5, -2)', '1200'],
  ['modulo(-12, 5)', '3'],
  ['modulo(12, -5)', '-3'],
  ['2 ** 10', '1024'],
  ['2 ** -1', '0.5'],
  ['1 / 0', 'null'],
  ['10 ** 10000', 'null'],
  ['-0 = 0', 'true'],
  ['sqrt(2)', '1.414213562373095048801688724209698'],
  ['exp(1)', '2.718281828459045235360287471352662'],
  ['log(10)', '2.302585092994045684017991454684364'],
  ['1.23e4', '12300'],
  ['.5 + 1', '1.5'],
  ['string(1.50)', '"1.5"'],
  ['number("1.000,5", ".", ",")', '1000.5'],
]);

cases('dates cover the full FEEL year range with proleptic Gregorian rules', [
  ['date("999999999-12-31")', '999999999-12-31'],
  ['date("-999999999-01-01")', '-999999999-01-01'],
  ['date("1000000000-01-01")', 'null'],
  ['date("2024-02-29")', '2024-02-29'],
  ['date("2023-02-29")', 'null'],
  ['date("1900-02-29")', 'null'],
  ['date("2000-02-29")', '2000-02-29'],
  ['date("2024-01-31") + duration("P1M")', '2024-02-29'],
  ['date("2023-01-31") + duration("P1M")', '2023-02-28'],
  ['date("2024-03-01") - date("2024-02-01")', 'P29D'],
  ['date("2024-03-01") - duration("P1D")', '2024-02-29'],
  ['date(2024, 12, 30).weekday', '1'],
  ['week of year(date(2021, 1, 3))', '53'],
  ['week of year(date(2024, 12, 30))', '1'],
  ['day of year(date(2024, 12, 31))', '366'],
  ['day of week(date(2026, 11, 30))', '"Monday"'],
  ['month of year(date(2026, 11, 30))', '"November"'],
  ['years and months duration(date("2011-08-25"), date("2015-08-24"))', 'P3Y11M'],
  ['years and months duration(date("2015-08-25"), date("2011-08-26"))', '-P3Y11M'],
]);

cases('times, offsets, zones and DST', [
  ['time("10:30:00+02:00") = time("08:30:00Z")', 'true'],
  ['time("10:30:00") = time("10:30:00Z")', 'null'],
  ['time("23:00:00") + duration("PT2H")', '01:00:00'],
  ['time("10:30:00.123456789").second', '0.123456789'],
  ['time(10, 30, 0, duration("PT2H"))', '10:30:00+02:00'],
  ['date and time("2018-10-28T01:30:00@Europe/Paris") + duration("PT2H")', '2018-10-28T02:30:00@Europe/Paris'],
  ['date and time("2018-03-25T01:30:00@Europe/Paris") + duration("PT1H")', '2018-03-25T03:30:00@Europe/Paris'],
  ['date and time("2018-10-08T00:00:00+02:00") = date and time("2018-10-08T00:00:00@Europe/Paris")', 'true'],
  ['date and time("2018-02-08T00:00:00+01:00") = date and time("2018-02-08T00:00:00@Europe/Paris")', 'true'],
  ['date and time("2018-12-08T00:00:00") = date and time("2018-12-08T00:00:00Z")', 'null'],
  ['date and time("2018-12-08T00:00:00.9") = date and time("2018-12-08T00:00:00")', 'true'],
  ['is(date and time("2018-12-08T00:00:00Z"), date and time("2018-12-08T01:00:00+01:00"))', 'false'],
  ['date and time("2018-12-08T00:00:00Z") - date and time("2018-12-07T23:00:00-02:00")', '-PT1H'],
  ['date and time("2018-12-08T10:00:00@Asia/Tokyo").time offset', 'null'],
  ['date and time("2018-12-08T10:00:00-05:30").time offset', '-PT5H30M'],
  ['date and time("2018-12-08T10:00:00@Asia/Tokyo").timezone', '"Asia/Tokyo"'],
  ['date and time("2018-12-08T10:00:00@Mars/Olympus")', 'null'],
  ['date and time(date("2018-12-08"), time("10:00:00Z"))', '2018-12-08T10:00:00Z'],
  ['date and time("2018-12-08")', '2018-12-08T00:00:00'],
]);

cases('durations normalize and format canonically', [
  ['duration("P1DT25H")', 'P2DT1H'],
  ['duration("PT90M")', 'PT1H30M'],
  ['duration("P0D")', 'PT0S'],
  ['duration("P14M")', 'P1Y2M'],
  ['duration("P1Y2D")', 'null'],
  ['duration("P1W")', 'null'],
  ['duration("PT0.5S") * 3', 'PT1.5S'],
  ['duration("P1Y") / 2', 'P6M'],
  ['duration("P1D") / duration("PT1H")', '24'],
  ['duration("P1D") = duration("PT24H")', 'true'],
  ['duration("P1Y") = duration("P365D")', 'null'],
  ['-duration("P1D")', '-P1D'],
  ['duration("-PT1H30M").minutes', '-30'],
  ['abs(duration("-P1Y"))', 'P1Y'],
]);

cases('null and error propagation', [
  ['null + 1', 'null'],
  ['"a" + 1', 'null'],
  ['1 = "1"', 'null'],
  ['null = null', 'true'],
  ['null != 1', 'true'],
  ['1 < null', 'null'],
  ['true and null', 'null'],
  ['false and null', 'false'],
  ['true or null', 'true'],
  ['null or false', 'null'],
  ['not(null)', 'null'],
  ['if null then 1 else 2', '2'],
  ['unknown name', 'null'],
  ['[1, 2, 3][4]', 'null'],
  ['[1, 2, 3][-1]', '3'],
  ['[1, 2, 3][0]', 'null'],
  ['{a: 1}.b', 'null'],
  ['substring("abc", 0)', 'null'],
  ['abs("x")', 'null'],
  ['all([true, null])', 'null'],
  ['all([false, null])', 'false'],
  ['some x in [1, null] satisfies x > 1', 'null'],
  ['every x in [] satisfies x > 1', 'true'],
]);

cases('lists, contexts, ranges and functions', [
  ['[1, 2, 3][item > 1]', '[2, 3]'],
  ['[{a: 1}, {a: 2}][a > 1].a', '[2]'],
  ['{a b: 1, c: a b + 1}.c', '2'],
  ['{"x y": 5}.x y', '5'],
  ['for i in 1..3 return i * i', '[1, 4, 9]'],
  ['for i in 3..1 return i', '[3, 2, 1]'],
  ['for x in [1, 2], y in [10, 20] return x + y', '[11, 21, 12, 22]'],
  ['for i in 0..4 return if i = 0 then 1 else i * partial[-1]', '[1, 1, 2, 6, 24]'],
  ['5 in [1..10]', 'true'],
  ['5 in (5..10]', 'false'],
  ['5 in (< 5, > 8)', 'false'],
  ['5 in (null..10]', 'null'],
  ['5 in < 10', 'true'],
  ['[1..10] = [1..10]', 'true'],
  ['(< 10) = (null..10)', 'false'],
  ['[5..1]', 'null'],
  ['before(1, [2..3])', 'true'],
  ['overlaps([1..5], [5..10])', 'true'],
  ['overlaps([1..5), [5..10])', 'false'],
  ['includes([1..10], [2..3])', 'true'],
  ['finishes(10, [1..10])', 'true'],
  ['coincides([1..2], [1..2])', 'true'],
  ['[1..10].start included', 'true'],
  ['(function(a, b) a * b)(3, 4)', '12'],
  ['(function(a, b) a - b)(b: 1, a: 5)', '4'],
  ['sort([3, 1, 2], function(x, y) x > y)', '[3, 2, 1]'],
  ['list replace([1, 2, 3], function(item, newItem) item = 2, 9)', '[1, 9, 3]'],
  ['substring(string: "foobar", start position: 3, length: 2)', '"ob"'],
  ['string length("💩")', '1'],
  ['string join(["a", null, "b"], "-")', '"a-b"'],
  ['replace("abcd", "(ab)|(a)", "[1=$1][2=$2]")', '"[1=ab][2=]cd"'],
  ['matches("Hello", "^h", "i")', 'true'],
  ['split("a1b22c", "\\d+")', '["a", "b", "c"]'],
  ['context put({a: 1}, ["b", "c"], 2)', 'null'],
  ['context merge([{a: 1}, {a: 2, b: 3}])', '{a: 2, b: 3}'],
  ['get entries({a: 1})', '[{key: "a", value: 1}]'],
  ['range("[1..3)") = [1..3)', 'true'],
  ['3 instance of number', 'true'],
  ['[1, 2] instance of list<number>', 'true'],
  ['[1, "a"] instance of list<number>', 'false'],
  ['{a: 1} instance of context<a: number>', 'true'],
  ['(function(x) x) instance of function<Any> -> Any', 'true'],
  ['null instance of Any', 'false'],
  ['@"P1Y" instance of years and months duration', 'true'],
  ['now()', '2026-11-30T10:15:00Z'],
  ['today()', '2026-11-30'],
  ['// a comment\n 1 + /* inline */ 2', '3'],
]);

test('names with spaces, keywords and symbols resolve against the scope', () => {
  assert.equal(show('Monthly Salary * 12', { 'Monthly Salary': n('100') }), '1200');
  assert.equal(show('Applicant-Age + 1', { 'Applicant-Age': n('30') }), '31');
  assert.equal(show('for i in days in weekend return i', { 'days in weekend': feel.list(['sat', 'sun']) }), '["sat", "sun"]');
  assert.equal(show('Extra days case 1 + 1', { 'Extra days case 1': n('2') }), '3');
  assert.equal(show('date and time("2020-01-01T00:00:00Z").year'), '2020');
});

test('unary tests: wildcard, negation, comparisons, intervals, lists and ? expressions', () => {
  assert.equal(unary('-', n('5')), true);
  assert.equal(unary('< 10', n('5')), true);
  assert.equal(unary('[1..5), > 9', n('5')), false);
  assert.equal(unary('not(1, 2)', n('3')), true);
  assert.equal(unary('not(1, 2)', n('2')), false);
  assert.equal(unary('"a", "b"', 'b'), true);
  assert.equal(unary('? > 3 and ? < 6', n('5')), true);
  assert.equal(unary('true', false), false);
  assert.equal(unary('[1, 2]', n('2')), true);
  assert.equal(unary('count(?) = 2', feel.list([n('1'), n('2')])), true);
  assert.equal(unary('< Limit', n('5'), { Limit: n('4') }), false);
  assert.equal(unary('null', null), true);
});

test('a ? condition that cannot be decided does not match a missing value', () => {
  for (const source of ['? > 3', '? > 3 and ? < 6', 'starts with(?, "x")', 'not(? > 3)', 'not(starts with(?, "x"))', '? > 3, ? < 2'])
    assert.equal(unary(source, null), null, source);
  assert.equal(unary('? = null', null), true);
  assert.equal(unary('? > 3, null', null), true);
  assert.equal(unary('? > 3, "x"', 'x'), true);
});

test('runtime errors evaluate to null with a coded warning; syntax errors are coded diagnostics', () => {
  const r = run('"a" + 1');
  assert.equal(r.value, null);
  assert.equal(r.warnings[0].code, 'feel.invalid-type');
  assert.equal(run('nope').warnings[0].code, 'feel.no-variable-found');
  const d = evaluator.compileExpression('1 +', []);
  assert.equal(d.kind, 'diagnostics');
  assert.equal(d.diagnostics[0].code, 'feel.syntax');
  assert.ok(feel.isDiagnostics(evaluator.compileExpression('{a: }', [])));
});

test('a warning names the values as FEEL writes them', () => {
  const messages = (source, variables) => run(source, variables).warnings.map((warning) => warning.message);
  assert.deepEqual(messages('1.50 * x', { x: null }), ["Can't * '1.5' and 'null'"]);
  assert.deepEqual(messages('date("2026-12-29") + 1'), ["Can't + '2026-12-29' and '1'"]);
  assert.deepEqual(messages('duration("P1D") < [1..5)'), ["Cannot compare 'P1D' < '[1..5)'"]);
  assert.deepEqual(messages('x - 1', { x: 'a $& b' }), [`Can't - '"a $& b"' and '1'`]);
});

test('limits abort evaluation with a failure instead of running away', () => {
  const tight = { limits: { maxSteps: 1000, maxListLength: 100, maxDepth: 50 } };
  assert.equal(run('for i in 1..100000 return i', {}, tight).failure.code, 'feel.limit.length');
  assert.equal(run('for i in 1..50, j in 1..50 return i', {}, { limits: { maxSteps: 1000, maxListLength: 10000, maxDepth: 50 } }).failure.code, 'feel.limit.steps');
  const recursion = '{f: function(n) if n = 0 then 0 else f(n - 1), r: f(1000)}.r';
  assert.equal(run(recursion, {}, tight).failure.code, 'feel.limit.depth');
  const ok = run('{f: function(n) if n = 0 then 0 else 1 + f(n - 1), r: f(10)}.r');
  assert.equal(feel.literal(ok.value), '10');
});

test('compiled programs are plain JSON and evaluate identically after a round trip', () => {
  const source = 'for x in [1.5, 2] return {v: x * 2, d: date("2020-01-01") + duration("P1D"), r: [1..x]}';
  const program = evaluator.compileExpression(source, []);
  const copy = JSON.parse(JSON.stringify(program));
  assert.deepEqual(copy, program);
  assert.equal(feel.literal(evaluator.evaluate(copy, env()).value), feel.literal(evaluator.evaluate(program, env()).value));
  assert.equal(program.evaluator.id, 'rice-flow.feel');
  assert.match(program.evaluator.implementationDigest, /^[0-9a-f]{64}$/);
});

test('toJson and fromJson map plain JSON variables', () => {
  const variables = { constructor: 'builder', ['__proto__']: { toString: 'text' } };
  assert.deepEqual(feel.toJson(feel.fromJson(variables)), variables);
  const value = feel.fromJson({ a: 1.5, b: [true, null, 'x'], c: { d: 10000000000000000000000 } });
  assert.equal(feel.literal(value), '{a: 1.5, b: [true, null, "x"], c: {d: 10000000000000000000000}}');
  assert.deepEqual(feel.toJson(run('{n: 0.1 + 0.2, big: 1 / 3, d: date("2020-01-02"), r: [1..2)}').value), {
    n: 0.3,
    big: '0.3333333333333333333333333333333333',
    d: '2020-01-02',
    r: { start: 1, end: 2, startIncluded: true, endIncluded: false },
  });
});

test('external java functions resolve only through the fixed java.lang registry', () => {
  assert.equal(show('{max: function(a, b) external {java: {class: "java.lang.Math", method signature: "max(double, double)"}}, r: max(1, 2)}.r'), '2');
  assert.equal(show('{f: function(a) external {java: {class: "java.lang.System", method signature: "exit(int)"}}, r: f(1)}.r'), 'null');
});

test('regular expressions are bounded: catastrophic patterns answer or fail with a limit, never hang (#47)', () => {
  const evil = `${'a'.repeat(40)}!`;
  const started = performance.now();
  assert.equal(show('matches(s, "(a+)+$")', { s: evil }), 'false');
  assert.equal(show('replace(s, "(a+)+$", "x")', { s: evil }), JSON.stringify(evil));
  assert.equal(show('split(s, "(x+x+)+y")', { s: 'x'.repeat(2000) }), `[${JSON.stringify('x'.repeat(2000))}]`);
  // A backreference runs on the backtracker, which charges the evaluation's step budget.
  const tight = { limits: { maxSteps: 50_000, maxListLength: 1_000_000, maxDepth: 512 } };
  const bounded = run('matches(s, "(a+)+\\\\1b")', { s: evil }, tight);
  assert.equal(bounded.value, null);
  assert.equal(bounded.failure.code, 'feel.limit.steps');
  assert.ok(performance.now() - started < 2000, `bounded: ${(performance.now() - started).toFixed(0)} ms`);
  assert.equal(show('matches("aA", "(a)\\\\1", "i")'), 'true');
});
