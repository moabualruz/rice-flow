// Runner and matcher behavior, including mutation checks: a subject replaying each expected trace passes every case (so
// every expected trace is satisfiable), and dropping, reordering or relabeling an entry, or reporting unsupported or an
// error, fails the case.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CorpusError, deepSubset, formatReport, isUnordered, loadCorpus, matchTrace, runCorpus } from '../src/index.ts';

const corpus = loadCorpus();

/** One linearization of an expected trace: branches of a group in order, labels used as instance numbers. */
function linearize(entries) {
  return entries.flatMap((entry) => {
    if (isUnordered(entry)) return entry.unordered.flatMap(linearize);
    if ('transition' in entry) return [entry];
    return [{ command: entry.command, ...entry.match }];
  });
}

const replay = (mutate = (trace) => trace) => ({ name: 'replay', run: (testCase) => ({ status: 'ran', observations: mutate(linearize(testCase.expected)) }) });

test('every expected trace is satisfied by its own linearization', async () => {
  const report = await runCorpus(replay(), {}, corpus);
  assert.equal(report.failed, 0, formatReport(report));
  assert.equal(report.total, corpus.cases.length);
});

test('dropping any single observation fails every case', async () => {
  for (const testCase of corpus.cases) {
    const trace = linearize(testCase.expected);
    for (let index = 0; index < trace.length; index += 1) {
      const dropped = trace.filter((_, at) => at !== index);
      assert.notDeepEqual(matchTrace(testCase.expected, dropped), [], `${testCase.id} without entry ${index}`);
    }
  }
});

test('an extra observation fails', () => {
  const testCase = corpus.cases[0];
  const trace = linearize(testCase.expected);
  assert.notDeepEqual(matchTrace(testCase.expected, [...trace, { command: 'terminate' }]), []);
  assert.notDeepEqual(matchTrace(testCase.expected, [...trace, { element: 'x', transition: 'activated', instance: 1 }]), []);
});

test('project commands are ignored', () => {
  const testCase = corpus.cases[0];
  assert.deepEqual(matchTrace(testCase.expected, [{ command: 'project', records: [] }, ...linearize(testCase.expected)]), []);
});

test('ordered element entries may not swap; unordered branches may interleave', () => {
  const expected = [
    { element: 'a', transition: 'activated', instance: 1 },
    {
      unordered: [
        [
          { element: 'b', transition: 'activated', instance: 1 },
          { element: 'b', transition: 'completed', instance: 1 },
        ],
        [
          { element: 'c', transition: 'activated', instance: 1 },
          { element: 'c', transition: 'completed', instance: 1 },
        ],
      ],
    },
    { element: 'a', transition: 'completed', instance: 1 },
  ];
  const e = (element, transition, instance = 1) => ({ element, transition, instance });
  assert.deepEqual(matchTrace(expected, [e('a', 'activated'), e('c', 'activated'), e('b', 'activated'), e('b', 'completed'), e('c', 'completed'), e('a', 'completed')]), []);
  assert.notDeepEqual(matchTrace(expected, [e('a', 'activated'), e('b', 'completed'), e('b', 'activated'), e('c', 'activated'), e('c', 'completed'), e('a', 'completed')]), []);
  assert.notDeepEqual(matchTrace(expected, [e('a', 'completed'), e('a', 'activated'), e('b', 'activated'), e('b', 'completed'), e('c', 'activated'), e('c', 'completed')]), []);
});

test('instance labels bind one to one per element', () => {
  const e = (element, transition, instance) => ({ element, transition, instance });
  const expected = [{ unordered: [[e('t', 'activated', 1)], [e('t', 'activated', 2)]] }, e('t', 'completed', 1), e('t', 'completed', 2)];
  assert.deepEqual(matchTrace(expected, [e('t', 'activated', 1), e('t', 'activated', 2), e('t', 'completed', 1), e('t', 'completed', 2)]), []);
  assert.deepEqual(matchTrace(expected, [e('t', 'activated', 2), e('t', 'activated', 1), e('t', 'completed', 2), e('t', 'completed', 1)]), []);
  assert.notDeepEqual(matchTrace([e('t', 'activated', 1), e('t', 'completed', 1)], [e('t', 'activated', 1), e('t', 'completed', 2)]), []);
  assert.notDeepEqual(matchTrace([e('t', 'activated', 1), e('t', 'activated', 2)], [e('t', 'activated', 1), e('t', 'activated', 1)]), []);
});

test('command match is a deep subset', () => {
  assert.ok(deepSubset({ a: 1, b: { c: [1, { d: 2 }] } }, { a: 1, z: 0, b: { c: [1, { d: 2, e: 3 }], y: 1 } }));
  assert.ok(!deepSubset({ a: 1 }, { a: 2 }));
  assert.ok(!deepSubset({ c: [1] }, { c: [1, 2] }));
  assert.ok(!deepSubset({ a: null }, {}));
  const expected = [{ command: 'scheduleJob', match: { element: 't' } }];
  assert.deepEqual(matchTrace(expected, [{ command: 'scheduleJob', element: 't', jobType: 'x' }]), []);
  assert.notDeepEqual(matchTrace(expected, [{ command: 'scheduleJob', element: 'u' }]), []);
});

test('unsupported, erroring and throwing subjects fail every case', async () => {
  for (const subject of [
    { name: 'unsupported', run: () => ({ status: 'unsupported', reason: 'not yet' }) },
    { name: 'error', run: () => ({ status: 'error', reason: 'boom' }) },
    {
      name: 'throws',
      run: () => {
        throw new Error('boom');
      },
    },
  ]) {
    const report = await runCorpus(subject, {}, corpus);
    assert.equal(report.passed, 0, subject.name);
    assert.equal(report.ok, false);
  }
});

test('a selection that matches nothing is an error, and reports group by clause', async () => {
  await assert.rejects(runCorpus(replay(), { tags: ['no-such-tag'] }, corpus), /matches no case/);
  const report = await runCorpus(replay(), { tags: ['core'] }, corpus);
  assert.ok(report.total > 0);
  assert.ok(report.clauses.every((clause) => clause.clause.tags.includes('core') || clause.total > 0));
  assert.equal(
    report.clauses.reduce((sum, clause) => sum + clause.total, 0),
    report.total,
  );
});

test('a missing corpus refuses to load', () => {
  const empty = mkdtempSync(join(tmpdir(), 'bpmn-corpus-'));
  try {
    assert.throws(() => loadCorpus(empty), CorpusError);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});
