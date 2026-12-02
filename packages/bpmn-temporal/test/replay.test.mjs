// The replay gate (plan G7, ADR 0001 section 9): every recorded history in `test/histories` replays on the current
// workflow code without a determinism error. Append new histories with RF_RECORD_HISTORIES=1 npm run test:temporal.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { historyFromJSON } from '@temporalio/common/lib/proto-utils.js';
import { DefaultLogger, Runtime, Worker } from '@temporalio/worker';
import { recordHistories } from './temporal/harness.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const dir = resolve(here, 'histories');

function walkHistories(root) {
  const out = [];
  for (const name of readdirSync(root).sort()) {
    const path = join(root, name);
    if (statSync(path).isDirectory()) out.push(...walkHistories(path));
    else if (name.endsWith('.json')) out.push(path);
  }
  return out;
}

test('every recorded history replays without a determinism error', { timeout: 120_000 }, async () => {
  Runtime.install({ logger: new DefaultLogger('WARN') });
  const files = walkHistories(dir);
  assert.ok(files.length >= 10, `the replay corpus is present (${files.length} files)`);
  const histories = files.map((file) => ({ workflowId: relative(dir, file), history: historyFromJSON(JSON.parse(readFileSync(file, 'utf8'))) }));
  const failures = [];
  for await (const result of Worker.runReplayHistories({ workflowsPath: resolve(here, 'fixtures/workflows.ts'), replayName: 'rice-flow-bpmn-replay' }, histories)) {
    if (result.error) failures.push(`${result.workflowId}: ${result.error.message}`);
  }
  assert.deepEqual(failures, []);
});

test('recordHistories appends new recordings without removing or overwriting older releases', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'rf-histories-'));
  try {
    const prior = resolve(scratch, 'bpmnProcessInstance-linear-01.json');
    const legacy = resolve(scratch, 'v0-bpmnProcessInstance-legacy-01.json');
    writeFileSync(prior, '{"events":[]}\n');
    writeFileSync(legacy, '{"events":[]}\n');
    const sampleHistory = historyFromJSON(JSON.parse(readFileSync(resolve(dir, 'bpmnProcessInstance-linear-01.json'), 'utf8')));
    const fakeClient = {
      workflow: {
        async *list() {
          yield { type: 'bpmnProcessInstance', workflowId: 'pi-1', runId: 'r1', startTime: new Date('2026-12-01T00:00:00Z'), searchAttributes: { RfBpmnProcessId: ['linear'] } };
        },
        getHandle: () => ({ fetchHistory: async () => sampleHistory }),
      },
    };
    const count = await recordHistories(fakeClient, { dir: scratch, force: true });
    assert.equal(count, 1);
    assert.equal(readFileSync(prior, 'utf8'), '{"events":[]}\n', 'existing ordinal is preserved');
    assert.equal(readFileSync(legacy, 'utf8'), '{"events":[]}\n', 'prior release history is preserved');
    assert.ok(readdirSync(scratch).includes('bpmnProcessInstance-linear-02.json'), 'new recording appends at the next ordinal');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
