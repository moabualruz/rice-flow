// The corpus gate on the pure reducer (U07, U08) through the BPMN compiler (U05): every case listed in
// corpus/reducer-passing.json must pass, and a case that passes but is not listed fails the test until it is added, so
// the list only grows and records exactly what the engine conforms to. Unlisted failing cases are the open work the
// per-clause report (`npm run reducer-report`) shows.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CORPUS_DIR, formatReport, loadCorpus, runCorpus } from '../src/index.ts';
import { reducerSubject } from '../tools/reducer-subject.mjs';

const corpus = loadCorpus();
const pinned = JSON.parse(readFileSync(join(CORPUS_DIR, 'reducer-passing.json'), 'utf8'));
const report = await runCorpus(reducerSubject, {}, corpus);
const passed = new Set(report.outcomes.filter((outcome) => outcome.status === 'passed').map((outcome) => outcome.id));

test('the pinned list names existing cases, sorted and without duplicates', () => {
  const ids = new Set(corpus.cases.map((testCase) => testCase.id));
  assert.deepEqual(
    pinned.filter((id) => !ids.has(id)),
    [],
  );
  assert.deepEqual(pinned, [...new Set(pinned)].sort());
});

test('every pinned case passes on the reducer', () => {
  const regressed = pinned.filter((id) => !passed.has(id));
  assert.deepEqual(regressed, [], `regressed:\n${formatReport({ ...report, outcomes: report.outcomes.filter((outcome) => regressed.includes(outcome.id)) })}`);
});

test('every passing case is pinned (add newly passing ids to corpus/reducer-passing.json)', () => {
  assert.deepEqual(
    [...passed].filter((id) => !pinned.includes(id)).sort(),
    [],
  );
});
