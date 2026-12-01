// Plan U11 acceptance: history stays below Temporal's limits for a 100,000-step instance. Every step is a broadcast
// signal the reducer consumes; continue-as-new keeps each run small and the instance completes with its trace intact.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { broadcastSignal, stateQuery } from '../../dist/index.js';
import { irOf, startHarness, until } from './harness.mjs';

const STEPS = Number(process.env.RF_LONG_RUN_STEPS ?? 100_000);
let h;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h?.stop();
});

test(`a ${STEPS}-step instance continues as new and stays under the history limits`, { timeout: 30 * 60_000 }, async () => {
  const ir = irOf('long-run', [{ kind: 'signal', id: 'count', name: 'tick', times: STEPS }]);
  const { handle, processInstanceKey } = await h.start(ir, {});
  // A producer that never pauses starves continue-as-new: the server refuses to close a run while new signals are
  // buffered. Batches with a pause until the instance consumed them are the realistic shape and leave room for it.
  const width = 100;
  const batch = 1_000;
  for (let sent = 0; sent < STEPS; ) {
    const end = Math.min(STEPS, sent + batch);
    for (let i = sent; i < end; i += width) {
      await Promise.all(Array.from({ length: Math.min(width, end - i) }, (_, j) => handle.signal(broadcastSignal, { inputId: `t-${i + j}`, name: 'tick', variables: {} })));
    }
    sent = end;
    if (sent < STEPS) await until(async () => ((await handle.query(stateQuery)).engine?.iteration ?? 0) >= sent, { timeoutMs: 120_000 });
  }
  const result = await handle.result();
  assert.equal(result.outcome, 'completed');
  assert.deepEqual(h.runtime.trace(processInstanceKey), ['start:completed', 'count:activated', 'count:completed', 'end:completed']);

  const { runs: runCount } = await handle.query(stateQuery);
  assert.ok(runCount >= 2, 'the instance continued as new');
  const runs = await until(async () => {
    const found = [];
    for await (const execution of h.client.workflow.list({ query: `WorkflowId = '${handle.workflowId}'` })) found.push(execution);
    return found.length === runCount && found;
  });
  const longest = Math.max(...runs.map((r) => r.historyLength));
  assert.ok(longest < 51_200 / 2, `longest run history ${longest} events`);
  const final = await h.client.workflow.getHandle(handle.workflowId).describe();
  assert.ok(final.historyLength < 51_200);
  console.log(`long run: ${STEPS} steps, ${runs.length} runs, longest run ${longest} events`);
});
