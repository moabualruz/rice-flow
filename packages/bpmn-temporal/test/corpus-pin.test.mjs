// The pinned adapter corpus outcomes (written by the chunked time-skipping run, `npm run test:corpus`) against the pure
// reducer's ratchet: the adapter must not lose a case the reducer passes. Runs without a server.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { KNOWN } from './corpus-known.mjs';

const PINNED = new URL('./corpus-expected.json', import.meta.url);

test('every case the reducer baseline passes also passes through the adapter, outside the known Temporal-only failures', () => {
  const pinned = JSON.parse(readFileSync(PINNED, 'utf8'));
  const reducer = new Set(JSON.parse(readFileSync(new URL('../../../bpmn-corpus/corpus/reducer-passing.json', import.meta.url), 'utf8')));
  const disagree = Object.entries(pinned)
    .filter(([id]) => !KNOWN[id])
    .filter(([id, v]) => reducer.has(id) && (typeof v === 'string' ? v : v.status) !== 'passed')
    .map(([id]) => `${id}: passes on the reducer, fails through the adapter`);
  // The reducer ratchet only grows when U09 re-pins, so an adapter pass the ratchet lacks is not a disagreement.
  assert.deepEqual(disagree, [], 'the adapter loses a case the pure reducer passes: an adapter defect');
});

