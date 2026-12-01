// Gate G1 (plan U04 acceptance): every compliance level 2 and 3 test case of the pinned DMN TCK passes through the
// shared harness with the `expected` error flag (owner ruling, ADR 0001).
import assert from 'node:assert/strict';
import test from 'node:test';
import { keyString, loadCorpus, runTck } from '@moabualruz/rice-flow-dmn-tck';
import { createTckEngine } from './tck-engine.mjs';

test('G1: every compliance level 2 and 3 DMN TCK test case passes (error flag: expected)', { timeout: 1_200_000 }, async () => {
  const report = await runTck(createTckEngine(), loadCorpus(), { errorFlag: 'expected' });
  const failing = report.score.outcomes.filter((o) => o.level !== 'non-compliant' && o.status !== 'pass').map((o) => `${keyString(o.key)}: ${o.status} ${o.message ?? ''}`);
  assert.deepEqual(failing, []);
  assert.equal(report.score.gatePassed, true);
});
