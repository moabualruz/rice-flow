// PR17 conformance gate on the owned evaluator (acceptance criteria 2 and 3): pinned official TCK with a
// mechanically verified denominator and validator-coded exclusions, the owned edge suite and PC01-PC16.
// The corpus is required: a missing or altered corpus fails, it is never skipped.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadCorpus, RECORDED, RECORDED_CONTENT, RECORDED_GATING } from './tck/corpus.mjs';
import { EDGE_CASES } from './tck/edge-cases.mjs';
import { gateDigest, runGate } from './tck/gate.mjs';
import { POLICY_CASES } from './tck/policy-cases.mjs';

const corpus = loadCorpus();

test('pinned corpus verifies and every recorded denominator matches', () => {
  assert.equal(corpus.provenance.commit, '0456e1a2fa5b9c2382cc7380cc6b95f0031e4793');
  assert.equal(corpus.nodes.length, RECORDED.resultNodesActive);
  assert.equal(corpus.denominators.errorResultActive, RECORDED.errorResultActive);
  assert.equal(corpus.provenance.filesDigest, RECORDED_CONTENT.filesDigest);
  assert.equal(corpus.provenance.provenanceSha256, RECORDED_CONTENT.provenanceSha256);
});

test('owned evaluator passes the entire gate without narrowing the profile', async () => {
  const gate = await runGate('owned', { corpus, deadlineMs: 5000 });
  assert.equal(gate.tck.gating.total + gate.tck.excludedTotal, RECORDED.resultNodesActive);
  // The gating subset is pinned (size and directories), not merely non-empty.
  assert.equal(gate.tck.gating.total, RECORDED_GATING.total);
  assert.deepEqual(gate.tck.gating.directories, RECORDED_GATING.directories);
  assert.equal(gate.tck.gating.matchesRecorded, true);
  assert.deepEqual(
    gate.tck.results.filter((r) => !r.pass).map((r) => r.key),
    [],
  );
  assert.ok(
    gate.tck.excluded.every((r) => /^[a-z]+\.[a-z-]+$/.test(r.code)),
    'every exclusion carries a validator code',
  );
  assert.deepEqual(
    gate.edge.rows.filter((r) => !r.pass).map((r) => r.id),
    [],
  );
  assert.equal(gate.edge.total, EDGE_CASES.length);
  assert.deepEqual(
    gate.policy.rows.filter((r) => !r.pass).map((r) => r.id),
    [],
  );
  assert.deepEqual(
    gate.policy.casesPassing,
    POLICY_CASES.map((c) => c.id),
  );
  assert.equal(gate.passed, true);
  assert.match(await gateDigest(gate), /^[0-9a-f]{64}$/);
});

test('gate results are identical under different process time zones', () => {
  const script = fileURLToPath(new URL('./tck/run-gate.mjs', import.meta.url));
  const digests = ['UTC', 'America/Toronto', 'Asia/Tokyo'].map((tz) => {
    // The 100 ms production deadline is not the property under test: a loaded host must not fail the time-zone proof.
    const child = spawnSync(process.execPath, ['--import', 'tsx', script, 'owned', '--deadline-ms=5000'], { encoding: 'utf8', env: { ...process.env, TZ: tz } });
    assert.equal(child.status, 0, `${tz}: ${child.stderr}${child.stdout.slice(0, 1500)}`);
    const summary = JSON.parse(child.stdout);
    assert.equal(summary.timeZone, tz);
    return summary.digest;
  });
  assert.equal(new Set(digests).size, 1);
});
