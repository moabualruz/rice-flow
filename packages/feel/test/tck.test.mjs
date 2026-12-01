// The DMN TCK FEEL slice gate (plan U01 acceptance) through the shared harness: every slice test case of compliance
// levels 2 and 3 passes. The error flag is 'expected' (an errorResult node needs a reported error); strict mode cannot
// be satisfied in full because the corpus pins opposite error flags on the same expressions (see
// packages/dmn-tck/test/error-flag.test.mjs), and the run below also records how many slice cases pass under strict.
import assert from 'node:assert/strict';
import test from 'node:test';
import { feelSliceEngine, isFeelSliceCase, keyString, loadCorpus, runTck } from '@moabualruz/rice-flow-dmn-tck';
import { createFeelSliceEvaluator } from './tck-slice-engine.mjs';

const corpus = loadCorpus();
const engine = feelSliceEngine(createFeelSliceEvaluator());

/** The strict failures: exactly the slice sides of the contradictory pairs, nothing else. */
const STRICT_ONLY = [
  'compliance-level-2/0105-feel-math|0105-feel-math-test-01|023',
  'compliance-level-2/0105-feel-math|0105-feel-math-test-01|024',
  'compliance-level-2/0105-feel-math|0105-feel-math-test-01|025',
  'compliance-level-2/0105-feel-math|0105-feel-math-test-01|026',
  'compliance-level-2/0105-feel-math|0105-feel-math-test-01|027',
  'compliance-level-2/0105-feel-math|0105-feel-math-test-01|028',
  'compliance-level-2/0105-feel-math|0105-feel-math-test-01|029',
  'compliance-level-2/0105-feel-math|0105-feel-math-test-01|030',
  'compliance-level-2/0105-feel-math|0105-feel-math-test-01|016',
  'compliance-level-3/0077-feel-nan|0077-feel-nan-test-01|decision_001',
  'compliance-level-3/0078-feel-infinity|0078-feel-infinity-test-01|decision_001',
  'compliance-level-3/0078-feel-infinity|0078-feel-infinity-test-01|decision_002',
].map((k) => {
  const [folder, testFile, id] = k.split('|');
  return keyString({ folder, testFile, id });
});

test('every FEEL slice test case passes (error flag: expected)', { timeout: 600_000 }, async () => {
  const report = await runTck(engine, corpus, { select: isFeelSliceCase, errorFlag: 'expected' });
  const failing = report.score.outcomes.filter((o) => o.status !== 'pass' && o.status !== 'skipped').map((o) => `${keyString(o.key)}: ${o.message}`);
  assert.deepEqual(failing, []);
  assert.equal(report.selectionPassed, true);
  assert.ok(report.selected >= 2400, `slice size ${report.selected}`);
});

test('under the strict error flag only the contradictory pairs fail', { timeout: 600_000 }, async () => {
  const report = await runTck(engine, corpus, { select: isFeelSliceCase });
  const failing = report.score.outcomes.filter((o) => o.status !== 'pass' && o.status !== 'skipped').map((o) => keyString(o.key));
  assert.deepEqual(failing.sort(), [...STRICT_ONLY].sort());
});
