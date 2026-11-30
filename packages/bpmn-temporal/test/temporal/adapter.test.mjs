import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  broadcastSignal,
  cancel,
  completeUserTask,
  deleteTimerStartSchedule,
  deliverMessage,
  migrate,
  resolveIncident,
  setVariables,
  stateQuery,
  timerStartScheduleId,
  upsertTimerStartSchedule,
  variablesQuery,
} from '../../dist/index.js';
import { irOf, recordHistories, rejectsWith, startHarness, TASK_QUEUE, until } from './harness.mjs';

let h;
before(async () => {
  h = await startHarness();
});
after(async () => {
  if (h) await recordHistories(h.client);
  await h?.stop();
});

test('a linear process runs start, async job, user task, message and end on a Temporal dev server', async () => {
  const ir = irOf('linear', [
    { kind: 'job', id: 'charge', type: 'payment' },
    { kind: 'userTask', id: 'approve' },
    { kind: 'receive', id: 'wait-shipment', messageName: 'shipped', correlationKey: 'order-1' },
    { kind: 'userTask', id: 'confirm' },
  ]);
  const { handle, processInstanceKey } = await h.start(ir, { order: 'order-1' });
  assert.equal(handle.workflowId, `pi-${processInstanceKey}`);

  const [job] = await until(() => h.runtime.openJobs('payment').filter((j) => j.processInstanceKey === processInstanceKey).length && h.runtime.openJobs('payment'));
  assert.deepEqual(job.job.variables, { order: 'order-1' });
  await h.runtime.completeJob(job.job.jobKey, { outcome: 'completed', variables: { charged: true } });

  const userTaskKey = await until(async () => {
    const trace = h.runtime.trace(processInstanceKey);
    if (!trace.includes('approve:activated')) return undefined;
    return (BigInt(job.job.jobKey) + 1n).toString();
  });
  await rejectsWith(handle.executeUpdate(completeUserTask, { args: [{ inputId: 'u-bad', userTaskKey: '1', variables: {} }] }), /not open/);
  const ack = await handle.executeUpdate(completeUserTask, { args: [{ inputId: 'u-1', userTaskKey, variables: { approved: true } }] });
  assert.equal(ack.accepted, true);
  const again = await handle.executeUpdate(completeUserTask, { args: [{ inputId: 'u-1', userTaskKey, variables: { approved: false } }] });
  assert.equal(again.accepted, true, 'a repeated input id is answered, not refused');

  const subscriptionId = (BigInt(userTaskKey) + 1n).toString();
  await until(() => h.runtime.trace(processInstanceKey).includes('wait-shipment:activated'));
  await handle.executeUpdate(deliverMessage, { args: [{ inputId: 'm-1', subscriptionId, messageKey: 'msg-1', variables: { carrier: 'post' } }] });
  await rejectsWith(
    handle.executeUpdate(deliverMessage, { args: [{ inputId: 'm-2', subscriptionId, messageKey: 'msg-2', variables: {} }] }),
    /SubscriptionClosed|is not open/,
    'a message for a closed subscription is refused so the router can buffer it again',
  );

  await handle.executeUpdate(completeUserTask, { args: [{ inputId: 'u-2', userTaskKey: (BigInt(subscriptionId) + 1n).toString(), variables: {} }] });
  const result = await handle.result();
  assert.equal(result.outcome, 'completed');
  assert.deepEqual(result.variables, { order: 'order-1', charged: true, approved: true, carrier: 'post' });
  assert.deepEqual(h.runtime.trace(processInstanceKey), [
    'start:completed',
    'charge:activated',
    'charge:completed',
    'approve:activated',
    'approve:completed',
    'wait-shipment:activated',
    'wait-shipment:completed',
    'confirm:activated',
    'confirm:completed',
    'end:completed',
  ]);
  const opened = [...h.runtime.projections.get(processInstanceKey).values()].flatMap((b) => b.opened.map((s) => s.id));
  assert.deepEqual(opened, [subscriptionId], 'subscriptions reach the router through the projection batch');
});

test('timers, native jobs, decisions, signals and variables reach the reducer as events', async () => {
  const ir = irOf('mixed', [
    { kind: 'timer', id: 'wait', ms: 300 },
    { kind: 'job', id: 'native-tick', type: 'tick', mode: 'native' },
    { kind: 'decision', id: 'decide', decision: 'risk' },
    { kind: 'signal', id: 'go', name: 'go' },
  ]);
  const started = Date.now();
  const { handle, processInstanceKey } = await h.start(ir, {});
  await until(() => h.runtime.trace(processInstanceKey).includes('go:activated'));
  assert.ok(Date.now() - started >= 300, 'the timer waited its duration');
  await handle.executeUpdate(setVariables, { args: [{ inputId: 'v-1', scopeKey: processInstanceKey, variables: { extra: 1 } }] });
  assert.deepEqual(await handle.query(variablesQuery), { decided: 'risk', extra: 1 });
  await handle.signal(broadcastSignal, { inputId: 's-1', name: 'go', variables: { went: true } });
  const result = await handle.result();
  assert.deepEqual(result.variables, { decided: 'risk', extra: 1, went: true });
  assert.deepEqual(h.runtime.trace(processInstanceKey), [
    'start:completed',
    'wait:activated',
    'wait:completed',
    'native-tick:activated',
    'native-tick:completed',
    'decide:activated',
    'decide:completed',
    'go:activated',
    `${processInstanceKey}:variables`,
    'go:completed',
    'end:completed',
  ]);
});

test('a job out of retries raises an incident that a resolution re-issues; a BPMN error reaches the reducer', async () => {
  const ir = irOf('failing', [
    { kind: 'job', id: 'flaky', type: 'flaky' },
    { kind: 'job', id: 'thrower', type: 'thrower' },
  ]);
  const { handle, processInstanceKey } = await h.start(ir, {});
  const first = await until(() => h.runtime.openJobs('flaky').find((j) => j.processInstanceKey === processInstanceKey));
  await h.runtime.completeJob(first.job.jobKey, { outcome: 'failed', retries: 0, errorMessage: 'boom' });
  await until(() => h.runtime.trace(processInstanceKey).includes('flaky:incident'));
  await rejectsWith(handle.executeUpdate(resolveIncident, { args: [{ inputId: 'r-0', incidentKey: 'nope' }] }), /not open/);
  await handle.executeUpdate(resolveIncident, { args: [{ inputId: 'r-1', incidentKey: `inc-${first.job.jobKey}` }] });
  const retried = await until(() => h.runtime.openJobs('flaky').find((j) => j.processInstanceKey === processInstanceKey));
  await h.runtime.completeJob(retried.job.jobKey, { outcome: 'completed', variables: {} });
  const thrower = await until(() => h.runtime.openJobs('thrower').find((j) => j.processInstanceKey === processInstanceKey));
  await h.runtime.completeJob(thrower.job.jobKey, { outcome: 'error', errorCode: 'E42' });
  const result = await handle.result();
  assert.equal(result.variables.errorCode, 'E42');
  assert.deepEqual(h.runtime.trace(processInstanceKey), [
    'start:completed',
    'flaky:activated',
    'flaky:incident',
    'flaky:incidentResolved',
    'flaky:completed',
    'thrower:activated',
    'thrower:errorThrown',
    'thrower:completed',
    'end:completed',
  ]);
});

test('the cancel signal and a Temporal cancellation request both end the instance as cancelled', async () => {
  const ir = irOf('cancellable', [{ kind: 'userTask', id: 'never' }]);
  const a = await h.start(ir, {});
  await until(() => h.runtime.trace(a.processInstanceKey).includes('never:activated'));
  await a.handle.signal(cancel, { inputId: 'c-1' });
  assert.equal((await a.handle.result()).outcome, 'cancelled');

  const b = await h.start(ir, {});
  await until(() => h.runtime.trace(b.processInstanceKey).includes('never:activated'));
  await b.handle.cancel();
  assert.equal((await b.handle.result()).outcome, 'cancelled');
  assert.deepEqual(h.runtime.trace(b.processInstanceKey), ['start:completed', 'never:activated', 'never:terminated']);
  assert.equal((await b.handle.query(stateQuery)).runs, 1);
});

async function pump(handle, count, prefix) {
  for (let i = 0; i < count; i += 50) {
    await Promise.all(Array.from({ length: Math.min(50, count - i) }, (_, j) => handle.signal(broadcastSignal, { inputId: `${prefix}-${i + j}`, name: 'noise', variables: {} })));
  }
}

test('continue-as-new with an open async job carries it: the next run issues it again with a new task token', async () => {
  const ir = irOf('long-job', [{ kind: 'job', id: 'long', type: 'long' }]);
  const { handle, processInstanceKey } = await h.start(ir, { n: 1 });
  const first = await until(() => h.runtime.openJobs('long').find((j) => j.processInstanceKey === processInstanceKey));
  await pump(handle, 260, 'noise-job');
  const reissued = await until(() => {
    const job = h.runtime.jobs.get(first.job.jobKey);
    return job.issued >= 2 && job;
  });
  assert.equal((await handle.query(stateQuery)).runs >= 2, true);
  const [oldToken] = h.runtime.tokens.get(first.job.jobKey);
  assert.notDeepEqual(Buffer.from(oldToken), Buffer.from(reissued.taskToken));
  await rejectsWith(h.client.activity.complete(oldToken, { outcome: 'completed', variables: {} }), /not found|NotFound|completed|closed/i, 'the old run token is dead');
  await h.runtime.completeJob(first.job.jobKey, { outcome: 'completed', variables: { done: true } });
  const result = await handle.result();
  assert.deepEqual(result.variables, { n: 1, done: true });
  assert.deepEqual(h.runtime.trace(processInstanceKey), ['start:completed', 'long:activated', 'long:completed', 'end:completed']);
});

test('call activities run as child workflows, also across the parent continuing as new', async () => {
  h.runtime.deploy(irOf('child', [{ kind: 'userTask', id: 'child-task' }]));
  const parentIr = irOf('parent', [
    { kind: 'call', id: 'call-1', bpmnProcessId: 'child' },
    { kind: 'call', id: 'call-2', bpmnProcessId: 'child' },
  ]);
  const { handle, processInstanceKey, definitionKey } = await h.start(parentIr, { from: 'parent' });
  const nthChild = (n) => until(() => h.runtime.childrenOf(definitionKey)[n]);
  const completeChildTask = async (key) => {
    const childHandle = h.client.workflow.getHandle(`pi-${key}`);
    await until(() => h.runtime.trace(key).includes('child-task:activated'));
    const userTaskKey = h.runtime.childBlocks.get(key);
    await childHandle.executeUpdate(completeUserTask, { args: [{ inputId: `ct-${key}`, userTaskKey, variables: { [`by-${key}`]: true } }] });
    return (await childHandle.result()).outcome;
  };

  const firstChild = await nthChild(0);
  assert.equal(await completeChildTask(firstChild), 'completed');
  const secondChild = await nthChild(1);
  await until(() => h.runtime.trace(secondChild).includes('child-task:activated'));
  await pump(handle, 260, 'noise-child');
  await until(async () => (await handle.query(stateQuery)).runs >= 2);
  const described = await h.client.workflow.getHandle(`pi-${secondChild}`).describe();
  assert.equal(described.status.name, 'RUNNING', 'the parent continuing as new leaves the child running');
  assert.equal(await completeChildTask(secondChild), 'completed');
  const result = await handle.result();
  assert.equal(result.outcome, 'completed');
  assert.equal(result.variables[`by-${firstChild}`], true);
  assert.equal(result.variables[`by-${secondChild}`], true);
  assert.deepEqual(h.runtime.trace(processInstanceKey), ['start:completed', 'call-1:activated', 'call-1:completed', 'call-2:activated', 'call-2:completed', 'end:completed']);
});

test('a timer start Schedule starts pi-<key> through the launcher; a redeploy replaces it in place', async () => {
  const ir = irOf('scheduled', [{ kind: 'userTask', id: 'scheduled-task' }]);
  const { definitionKey, irSha256 } = h.runtime.deploy(ir);
  const input = { definitionKey, irSha256, bpmnProcessId: 'scheduled', startEvent: 'hourly', taskQueue: TASK_QUEUE, timer: { timeCycle: 'R/PT1H' } };
  assert.equal(await upsertTimerStartSchedule(h.client, input), 'created');
  const scheduleId = timerStartScheduleId(input);
  try {
    const before = h.runtime.nextKey;
    await h.client.schedule.getHandle(scheduleId).trigger();
    const processInstanceKey = await until(() => {
      const started = [...h.runtime.projections.keys()].find((k) => BigInt(k) >= before && h.runtime.trace(k).includes('scheduled-task:activated'));
      return started;
    });
    const instance = h.client.workflow.getHandle(`pi-${processInstanceKey}`);
    const description = await instance.describe();
    assert.equal(description.type, 'bpmnProcessInstance');
    assert.deepEqual(description.searchAttributes.RfBpmnProcessId, ['scheduled']);
    await instance.signal(cancel, { inputId: 'stop' });

    assert.equal(await upsertTimerStartSchedule(h.client, { ...input, irSha256, timer: { timeCycle: 'R/PT2H' } }), 'updated');
    const updated = await h.client.schedule.getHandle(scheduleId).describe();
    assert.equal(updated.spec.intervals[0].every, 7_200_000);
  } finally {
    await deleteTimerStartSchedule(h.client, scheduleId);
  }
});

test('a repeated signal input id reaches the reducer once, even when both deliveries are queued together', async () => {
  const ir = irOf('dedupe', [{ kind: 'signal', id: 'twice', name: 'go', times: 2 }]);
  const { handle, processInstanceKey } = await h.start(ir, {});
  await until(() => h.runtime.trace(processInstanceKey).includes('twice:activated'));
  await Promise.all([1, 2, 3].map(() => handle.signal(broadcastSignal, { inputId: 'same', name: 'go', variables: {} })));
  await handle.executeUpdate(setVariables, { args: [{ inputId: 'barrier', scopeKey: processInstanceKey, variables: {} }] });
  assert.equal((await handle.query(stateQuery)).engine.iteration, 1);
  await handle.signal(broadcastSignal, { inputId: 'other', name: 'go', variables: {} });
  assert.equal((await handle.result()).outcome, 'completed');
});

test('a message published as the last step lands before the instance closes', async () => {
  const ir = irOf('publisher', [{ kind: 'publish', id: 'notify', messageName: 'done' }]);
  const before = h.runtime.broadcasts.length;
  const { handle, processInstanceKey } = await h.start(ir, { x: 1 });
  await handle.result();
  const published = h.runtime.broadcasts.slice(before).filter((b) => b.processInstanceKey === processInstanceKey);
  assert.deepEqual(
    published.map((b) => b.payload),
    [{ name: 'done', variables: { x: 1 } }],
  );
});

test('a failing child instance reports to its parent', async () => {
  h.runtime.deploy(irOf('failing-child', [{ kind: 'fail', id: 'explode' }]));
  const { handle, processInstanceKey } = await h.start(irOf('waits-for-failure', [{ kind: 'call', id: 'call-bad', bpmnProcessId: 'failing-child' }]), {});
  await until(() => h.runtime.trace(processInstanceKey).includes('call-bad:childFailed'));
  await handle.signal(cancel, { inputId: 'done' });
  assert.equal((await handle.result()).outcome, 'cancelled');
});

test('migration applies the target definition and continues as new on it', async () => {
  const source = irOf('versioned', [{ kind: 'userTask', id: 'v1-task' }]);
  const target = irOf('versioned', [
    { kind: 'userTask', id: 'v1-task' },
    { kind: 'userTask', id: 'v2-extra' },
  ]);
  const { handle, processInstanceKey } = await h.start(source, {});
  const deployed = h.runtime.deploy(target);
  await until(() => h.runtime.trace(processInstanceKey).includes('v1-task:activated'));
  await handle.executeUpdate(migrate, {
    args: [
      {
        inputId: 'mig-1',
        plan: { mappings: [{ sourceElementId: 'v1-task', targetElementId: 'v1-task' }] },
        targetDefinitionKey: deployed.definitionKey,
        targetIrSha256: deployed.irSha256,
      },
    ],
  });
  await until(async () => (await handle.query(stateQuery)).runs >= 2);
  const firstTask = (await handle.query(stateQuery)).engine.waitingFor;
  await handle.executeUpdate(completeUserTask, { args: [{ inputId: 'mt-1', userTaskKey: firstTask, variables: {} }] });
  const secondTask = await until(async () => {
    const engine = (await handle.query(stateQuery)).engine;
    return engine.waitingFor !== firstTask && engine.waitingFor;
  });
  await handle.executeUpdate(completeUserTask, { args: [{ inputId: 'mt-2', userTaskKey: secondTask, variables: {} }] });
  assert.equal((await handle.result()).outcome, 'completed');
  assert.deepEqual(h.runtime.trace(processInstanceKey), [
    'start:completed',
    'v1-task:activated',
    'process:migrated',
    'v1-task:completed',
    'v2-extra:activated',
    'v2-extra:completed',
    'end:completed',
  ]);
});
