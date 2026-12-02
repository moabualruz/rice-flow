// G2 execution half on the reducer: every MIWG reference process compiles, starts and is driven to its end or to idle
// with no incident, except the processes pinned in corpus/miwg-blocked.json with an allowed blocker (JUEL until U14,
// XPath until rice-flow-xpath lands). The pinned list may only shrink: a pinned process that now runs cleanly fails the
// test until it is removed. See tools/miwg-smoke.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { BLOCKED_FILE, isAllowedBlocker, rowKey, runMiwg, VARIABLES_FILE } from '../tools/miwg-smoke.mjs';

const blocked = JSON.parse(readFileSync(BLOCKED_FILE, 'utf8'));
const variables = JSON.parse(readFileSync(VARIABLES_FILE, 'utf8'));
const rows = await runMiwg();
const byKey = new Map(rows.map((row) => [rowKey(row), row]));

test('the MIWG reference models are present (39 processes)', () => {
  assert.equal(rows.length, 39, rows.map(rowKey).join('\n'));
});

test('every pinned process exists and names an allowed blocker', () => {
  for (const [key, blocker] of Object.entries(blocked)) {
    assert.ok(byKey.has(key), `${key} is not an MIWG process`);
    assert.ok(isAllowedBlocker(blocker), `${key}: blocker ${blocker} is not juel, xpath or engine:#<issue>`);
  }
});

test('every variable fixture names an existing MIWG process', () => {
  for (const key of Object.keys(variables)) {
    assert.ok(byKey.has(key), `${key} is not an MIWG process`);
  }
});

test('every unpinned process runs with no incident', () => {
  const failing = rows.filter((row) => !row.ok && !(rowKey(row) in blocked));
  assert.deepEqual(
    failing.map((row) => `${rowKey(row)} ${row.outcome} ${row.detail ?? ''}`),
    [],
  );
});

test('every pinned process still fails for its blocker (unpin it once it runs)', () => {
  const fixed = Object.keys(blocked).filter((key) => byKey.get(key)?.ok);
  assert.deepEqual(fixed, []);
});
