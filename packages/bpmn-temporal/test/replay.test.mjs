// The replay gate (plan G7, ADR 0001 section 9): every recorded history in `test/histories` replays on the current
// workflow code without a determinism error. Re-record with RF_RECORD_HISTORIES=1 npm run test:temporal.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { historyFromJSON } from '@temporalio/common/lib/proto-utils.js';
import { DefaultLogger, Runtime, Worker } from '@temporalio/worker';

const here = dirname(fileURLToPath(import.meta.url));
const dir = resolve(here, 'histories');

test('every recorded history replays without a determinism error', { timeout: 120_000 }, async () => {
  Runtime.install({ logger: new DefaultLogger('WARN') });
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  assert.ok(files.length >= 10, `the replay corpus is present (${files.length} files)`);
  const histories = files.map((file) => ({ workflowId: file, history: historyFromJSON(JSON.parse(readFileSync(resolve(dir, file), 'utf8'))) }));
  const failures = [];
  for await (const result of Worker.runReplayHistories({ workflowsPath: resolve(here, 'fixtures/workflows.ts'), replayName: 'rice-flow-bpmn-replay' }, histories)) {
    if (result.error) failures.push(`${result.workflowId}: ${result.error.message}`);
  }
  assert.deepEqual(failures, []);
});
