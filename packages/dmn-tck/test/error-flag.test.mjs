// The error flag modes. The corpus holds pairs of test cases with the same FEEL expression where one side expects an
// error and the other a plain null, so no engine passes both under 'strict'; 'expected' (an errorResult node needs an
// error, other nodes may report one) matches how every full published result passes both sides.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CORPUS_DIR, expectedAsActual, keyString, loadCorpus, parseResultsCsv, runTck } from '../src/index.ts';
import { echoEngine, publishedResults } from './helpers.mjs';

const corpus = loadCorpus();

/** [no error expected, error expected]: the same expression class with opposite error flags. */
const PAIRS = [
  ['compliance-level-2/0105-feel-math|0105-feel-math-test-01|023', 'compliance-level-3/0100-arithmetic|0100-arithmetic-test-01|error_when_add_lhs_number_to_rhs_null'],
  ['compliance-level-2/0105-feel-math|0105-feel-math-test-01|024', 'compliance-level-3/0100-arithmetic|0100-arithmetic-test-01|error_when_add_lhs_null_to_rhs_number'],
  ['compliance-level-2/0105-feel-math|0105-feel-math-test-01|016', 'compliance-level-3/0100-arithmetic|0100-arithmetic-test-01|divide_lhs_number_by_rhs_number_002'],
  ['compliance-level-3/0077-feel-nan|0077-feel-nan-test-01|decision_001', 'compliance-level-3/0100-arithmetic|0100-arithmetic-test-01|divide_lhs_number_by_rhs_number_002'],
];

const caseOf = (key) => corpus.testCases.find((t) => keyString(t.key) === key);
const keyOf = (key) => {
  const [folder, testFile, id] = key.split('|');
  return { folder, testFile, id };
};

/** An engine that answers every expected value and reports an error on every null result: an engine that treats the
 * operations behind each pair consistently. */
const consistent = echoEngine((testCase) => ({
  status: 'evaluated',
  results: Object.fromEntries(testCase.results.map((r) => [r.name, { value: expectedAsActual(r.expected), ...(r.expected.k === 'null' ? { errors: ['null result'] } : {}) }])),
}));

test('the pinned pairs exist, evaluate to null and carry opposite error flags', () => {
  for (const [plain, error] of PAIRS) {
    const a = caseOf(keyString(keyOf(plain)));
    const b = caseOf(keyString(keyOf(error)));
    assert.ok(a && b, `${plain} / ${error}`);
    assert.ok(
      a.results.every((r) => !r.errorResult && r.expected.k === 'null'),
      plain,
    );
    assert.ok(
      b.results.every((r) => r.errorResult && r.expected.k === 'null'),
      error,
    );
  }
});

test('a consistent engine fails one side of every pair under strict and passes both under expected', async () => {
  const keys = new Set(PAIRS.flat().map((k) => keyString(keyOf(k))));
  const select = (t) => keys.has(keyString(t.key));
  const status = (report, key) => report.score.outcomes.find((o) => keyString(o.key) === keyString(keyOf(key))).status;
  const strict = await runTck(consistent, corpus, { select });
  const expected = await runTck(consistent, corpus, { select, errorFlag: 'expected' });
  for (const [plain, error] of PAIRS) {
    assert.deepEqual([status(strict, plain), status(strict, error)], ['fail', 'pass']);
    assert.deepEqual([status(expected, plain), status(expected, error)], ['pass', 'pass']);
  }
});

test('expected still fails an errorResult node that reports no error', async () => {
  const [, error] = PAIRS[0];
  const silent = echoEngine((testCase) => ({ status: 'evaluated', results: Object.fromEntries(testCase.results.map((r) => [r.name, { value: expectedAsActual(r.expected) }])) }));
  const report = await runTck(silent, corpus, { select: (t) => keyString(t.key) === keyString(keyOf(error)), errorFlag: 'expected' });
  assert.equal(report.score.outcomes.find((o) => keyString(o.key) === keyString(keyOf(error))).status, 'fail');
});

test('every full published result passes both sides of every pair', () => {
  const full = publishedResults(CORPUS_DIR).filter((r) => parseResultsCsv(r.csv).length > 3000);
  assert.ok(full.length >= 7);
  for (const result of full) {
    const rows = new Map(parseResultsCsv(result.csv).map((row) => [keyString(row.key), row.result]));
    for (const key of PAIRS.flat()) assert.equal(rows.get(keyString(keyOf(key))), 'SUCCESS', `${result.vendor} ${result.version}: ${key}`);
  }
});
