import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.ts';

const echo = fileURLToPath(new URL('./fixtures/echo-engine.mjs', import.meta.url));
const corpus = fileURLToPath(new URL('../corpus/', import.meta.url));

test('run passes the gate for a conforming engine and writes the report and the TCK results file', async (t) => {
  const out = mkdtempSync(join(tmpdir(), 'rice-flow-dmn-tck-out-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  assert.equal(await main(['run', '--engine', echo, '--out', out]), 0);
  const report = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'));
  assert.equal(report.score.gated.passed, 3437);
  assert.equal(readFileSync(join(out, 'tck_results.csv'), 'utf8').trim().split('\n').length, 3479);
});

test('score fails a published result that does not pass every gated test case', async () => {
  assert.equal(await main(['score', '--results', join(corpus, 'TestResults/Trisotech/13.2.0/tck_results.csv')]), 1);
});

test('verify succeeds and unknown commands are usage errors', async () => {
  assert.equal(await main(['verify']), 0);
  assert.equal(await main(['nope']), 2);
  await assert.rejects(main(['run']), /--engine/);
});
