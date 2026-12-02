// Plan U11 acceptance: history stays below Temporal's limits for a 100,000-step instance. The model loops on a signal
// catch event; the last signal sets `done`, a FEEL condition ends the loop. Every iteration takes element instance keys, so the
// run also refills its key block many times; continue-as-new keeps each run small.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { broadcastSignal, stateQuery } from '../../dist/index.js';
import { compileProcess } from '../support/compile.mjs';
import { startHarness, until } from './harness.mjs';

const STEPS = Number(process.env.RF_LONG_RUN_STEPS ?? 100_000);
let h;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h?.stop();
});

test(`a ${STEPS}-step instance continues as new and stays under the history limits`, { timeout: 30 * 60_000 }, async () => {
  const ir = await compileProcess(
    `<process id="long-run" isExecutable="true">
      <startEvent id="start" /><exclusiveGateway id="merge" />
      <intermediateCatchEvent id="count"><signalEventDefinition id="sd" signalRef="s_tick" /></intermediateCatchEvent>
      <exclusiveGateway id="check" default="again" /><endEvent id="end" />
      <sequenceFlow id="f1" sourceRef="start" targetRef="merge" />
      <sequenceFlow id="f2" sourceRef="merge" targetRef="count" />
      <sequenceFlow id="f3" sourceRef="count" targetRef="check" />
      <sequenceFlow id="finish" sourceRef="check" targetRef="end"><conditionExpression xsi:type="tFormalExpression">done = true</conditionExpression></sequenceFlow>
      <sequenceFlow id="again" sourceRef="check" targetRef="merge" />
    </process>`,
    '<signal id="s_tick" name="tick" />',
  );
  const { handle, processInstanceKey } = await h.start(ir, {});
  // A producer that never pauses starves continue-as-new: the server refuses to close a run while new signals are
  // buffered. Batches with a pause until the instance consumed them are the realistic shape and leave room for it.
  const width = 100;
  const batch = 1_000;
  for (let sent = 0; sent < STEPS; ) {
    // The last signal goes alone, after every other one landed, so it is the one that ends the loop.
    const end = sent < STEPS - 1 ? Math.min(STEPS - 1, sent + batch) : STEPS;
    for (let i = sent; i < end; i += width) {
      await Promise.all(
        Array.from({ length: Math.min(width, end - i) }, (_, j) =>
          handle.signal(broadcastSignal, { inputId: `t-${i + j}`, name: 'tick', variables: i + j + 1 === STEPS ? { done: true } : {} }),
        ),
      );
    }
    sent = end;
    // Signals for a catch that is not open are dropped by BPMN semantics, so the producer waits for each one to land.
    if (sent < STEPS) await until(async () => h.runtime.trace(processInstanceKey).filter((t) => t === 'count:completed').length >= sent, { timeoutMs: 120_000 });
  }
  const result = await handle.result();
  assert.equal(result.outcome, 'completed');
  assert.equal(h.runtime.trace(processInstanceKey).filter((t) => t === 'count:completed').length, STEPS);
  assert.deepEqual(result.variables, { done: true });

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
