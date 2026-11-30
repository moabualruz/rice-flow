import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expectedAsActual, keyString, loadCorpus, parseResultsCsv, reportRows, runTck, summarize, writeResultsCsv } from '../src/index.ts';
import { echoEngine } from './helpers.mjs';

const corpus = loadCorpus();
const gatedTotal = 3437;
const target = corpus.testCases.find((t) => t.level === 'compliance-level-3' && t.results.some((r) => r.expected.k === 'value' && r.expected.t === 'decimal'));
const targetKey = keyString(target.key);
const errorTarget = corpus.testCases.find((t) => t.level !== 'non-compliant' && t.results.some((r) => r.errorResult));

test('an exactly conforming engine passes every test case, so the comparator accepts every expected value', async () => {
  const report = await runTck(echoEngine(), corpus);
  assert.equal(report.score.gated.total, gatedTotal);
  assert.equal(report.score.gated.passed, gatedTotal);
  assert.equal(report.score.gated.passedExact, gatedTotal);
  assert.equal(report.score.byLevel['non-compliant'].passed, 42);
  assert.equal(report.score.gatePassed, true);
  assert.match(summarize(report), /gate \(levels 2 and 3\): 3437\/3437 PASS/);
});

// Mutation tests: each mutant breaks one test case; the gate must fail and count exactly that case as not passed.
const mutants = {
  unsupported: () => ({ status: 'unsupported', reason: 'not implemented' }),
  throws: () => {
    throw new Error('boom');
  },
  'omitted result': () => ({ status: 'evaluated', results: {} }),
  'no evaluation': () => ({ status: 'other' }),
  'wrong values': (testCase) => ({ status: 'evaluated', results: Object.fromEntries(testCase.results.map((r) => [r.name, { value: { k: 'opaque', description: 'wrong' } }])) }),
};

for (const [name, mutant] of Object.entries(mutants)) {
  test(`mutant: ${name} fails the gate by exactly one test case`, async () => {
    const report = await runTck(
      echoEngine((testCase) => (keyString(testCase.key) === targetKey ? mutant(testCase) : undefined)),
      corpus,
    );
    assert.equal(report.score.gatePassed, false);
    assert.equal(report.score.gated.passed, gatedTotal - 1);
    const outcome = report.score.outcomes.find((o) => keyString(o.key) === targetKey);
    assert.notEqual(outcome.status, 'pass');
  });
}

const only = (key) => ({ select: (t) => keyString(t.key) === key });
const outcomeOf = (report, key) => report.score.outcomes.find((o) => keyString(o.key) === key);
const answer = (node, override) => ({ value: override ?? expectedAsActual(node.expected), ...(node.errorResult ? { errors: ['expected error'] } : {}) });

test('mutant: an expected error left unreported fails under the strict error flag and passes when the flag is ignored', async () => {
  const errorKey = keyString(errorTarget.key);
  const silent = echoEngine((testCase) => ({ status: 'evaluated', results: Object.fromEntries(testCase.results.map((r) => [r.name, { value: expectedAsActual(r.expected) }])) }));
  assert.equal(outcomeOf(await runTck(silent, corpus, only(errorKey)), errorKey).status, 'fail');
  assert.equal(outcomeOf(await runTck(silent, corpus, { ...only(errorKey), errorFlag: 'ignore' }), errorKey).status, 'pass');
});

test('mutant: an error reported on a result that expects none fails under the strict error flag', async () => {
  const noisy = echoEngine((testCase) => ({
    status: 'evaluated',
    results: Object.fromEntries(testCase.results.map((r) => [r.name, { value: expectedAsActual(r.expected), errors: ['spurious'] }])),
  }));
  assert.equal(outcomeOf(await runTck(noisy, corpus, only(targetKey)), targetKey).status, 'fail');
});

test('a number within the 1e-8 tolerance passes but is not counted exact', async () => {
  const nudge = (s) => `${s.includes('.') ? s : `${s}.`}000000000001`;
  const close = echoEngine((testCase) => ({
    status: 'evaluated',
    results: Object.fromEntries(
      testCase.results.map((r) => [r.name, answer(r, r.expected.k === 'value' && r.expected.t === 'decimal' ? { k: 'number', decimal: nudge(r.expected.s) } : undefined)]),
    ),
  }));
  const outcome = outcomeOf(await runTck(close, corpus, only(targetKey)), targetKey);
  assert.equal(outcome.status, 'pass', outcome.message);
  assert.equal(outcome.exact, false);
});

test('a filtered run scores the rest as skipped and never passes the gate', async () => {
  const report = await runTck(echoEngine(), corpus, { select: (t) => t.level === 'compliance-level-2' });
  assert.equal(report.selectionPassed, true);
  assert.equal(report.score.gatePassed, false);
  assert.equal(report.score.gated.skipped, gatedTotal - 116);
});

test('a model that fails to load errors every test case of its file', async () => {
  const engine = {
    ...echoEngine(),
    load: (input) => {
      if (input.folder === target.key.folder) throw new Error('bad model');
      return input.folder;
    },
  };
  const report = await runTck(engine, corpus, { select: (t) => t.key.folder === target.key.folder });
  assert.ok(report.score.outcomes.filter((o) => o.key.folder === target.key.folder).every((o) => o.status === 'error'));
});

test('report rows round trip through the TCK results format', async () => {
  const report = await runTck(echoEngine(), corpus, { select: (t) => t.level === 'compliance-level-2' });
  const rows = parseResultsCsv(writeResultsCsv(reportRows(report)));
  assert.equal(rows.length, corpus.testCases.length);
  assert.equal(rows.filter((r) => r.result === 'SUCCESS').length, 116);
});
