// The adapter over the real token engine on a Temporal CLI dev server: BPMN models compiled by the U06 parser and the
// U05 compiler, runtime services faked in memory. Wall-clock behavior (timers, schedules, continue-as-new) is proven
// here; the execution corpus runs on the time-skipping server (corpus.test.mjs).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  activateElements,
  assignBusinessId,
  assignUserTask,
  broadcastSignal,
  cancel,
  completeUserTask,
  deleteTimerStartSchedule,
  deliverMessage,
  migrate,
  modify,
  processInstanceWorkflowId,
  resolveIncident,
  resume,
  setClock,
  setVariables,
  stateQuery,
  suspend,
  timerStartScheduleId,
  unassignUserTask,
  updateUserTask,
  upsertTimerStartSchedule,
  variablesQuery,
} from '../../dist/index.js';
import { compile, compileProcess } from '../support/compile.mjs';
import { recordHistories, rejectsWith, startHarness, TASK_QUEUE, until } from './harness.mjs';

// The time-skipping test server has no ExecuteMultiOperation (update-with-start) and no Schedules; those two tests run
// on the dev server only.
const devServerOnly = { skip: process.env.RF_TIME_SKIPPING === '1' ? 'not supported by the time-skipping test server' : false };

let h;
before(async () => {
  h = await startHarness({ timeSkipping: process.env.RF_TIME_SKIPPING === '1' });
});
after(async () => {
  if (h) await recordHistories(h.client);
  await h?.stop();
});

/** Replace task bindings of a compiled IR (the fake runtime does not re-hash). */
function bind(ir, bindings) {
  return { ...ir, elements: ir.elements.map((e) => (bindings[e.id] ? { ...e, binding: bindings[e.id] } : e)) };
}
const job = (type, retries = 3) => ({ kind: 'job', mode: 'job', type, retries, headers: {} });
const flow = (ids) =>
  ids
    .slice(1)
    .map((id, i) => `<sequenceFlow id="f${i}" sourceRef="${ids[i]}" targetRef="${id}" />`)
    .join('\n');
const transitions = (trace, ...elements) => trace.filter((t) => elements.some((e) => t.startsWith(`${e}:`)));

test('a linear process runs start, async job, user task, message and end on a Temporal dev server', async () => {
  const ir = bind(
    await compileProcess(
      `<process id="linear" isExecutable="true">
        <startEvent id="start" /><serviceTask id="charge" /><userTask id="approve" />
        <receiveTask id="shipment" messageRef="m_shipped" /><userTask id="confirm" /><endEvent id="end" />
        ${flow(['start', 'charge', 'approve', 'shipment', 'confirm', 'end'])}
      </process>`,
      '<message id="m_shipped" name="shipped" />',
    ),
    { charge: job('payment') },
  );
  const { handle, processInstanceKey } = await h.start(ir, { order: 'order-1' });
  assert.equal(handle.workflowId, `pi-${processInstanceKey}`);

  const [charge] = await until(() => h.runtime.openJobs(processInstanceKey, 'charge').length && h.runtime.openJobs(processInstanceKey, 'charge'));
  assert.equal(charge.job.type, 'payment');
  assert.deepEqual(charge.job.variables, { order: 'order-1' });
  await h.runtime.completeJob(charge.job.jobKey, { outcome: 'completed', variables: { charged: true } });

  const userTaskKey = await until(() => h.runtime.keyOf(processInstanceKey, 'userTask', 'approve'));
  await rejectsWith(handle.executeUpdate(completeUserTask, { args: [{ inputId: 'u-bad', userTaskKey: '1', variables: {} }] }), /not open/);
  const ack = await handle.executeUpdate(completeUserTask, { args: [{ inputId: 'u-1', userTaskKey, variables: { approved: true } }] });
  assert.equal(ack.accepted, true);
  const again = await handle.executeUpdate(completeUserTask, { args: [{ inputId: 'u-1', userTaskKey, variables: { approved: false } }] });
  assert.equal(again.accepted, true, 'a repeated input id is answered, not refused');

  const subscription = await until(() =>
    h.runtime.projections
      .get(processInstanceKey)
      ?.flatMap((b) => b.opened ?? [])
      .find((s) => s.elementId === 'shipment'),
  );
  assert.equal(subscription.name, 'shipped');
  assert.equal(subscription.processDefinitionVersion, 1, 'opened subscriptions carry the instance context for the correlation table');
  await handle.executeUpdate(deliverMessage, { args: [{ inputId: 'm-1', subscriptionId: subscription.id, messageKey: 'msg-1', variables: { carrier: 'post' } }] });
  await rejectsWith(
    handle.executeUpdate(deliverMessage, { args: [{ inputId: 'm-2', subscriptionId: subscription.id, messageKey: 'msg-2', variables: {} }] }),
    /SubscriptionClosed|is not open/,
    'a message for a closed subscription is refused so the router can buffer it again',
  );

  const confirmKey = await until(() => h.runtime.keyOf(processInstanceKey, 'userTask', 'confirm'));
  await handle.executeUpdate(completeUserTask, { args: [{ inputId: 'u-2', userTaskKey: confirmKey, variables: {} }] });
  const result = await handle.result();
  assert.equal(result.outcome, 'completed');
  assert.deepEqual(result.variables, { order: 'order-1', charged: true, approved: true, carrier: 'post' });
  assert.deepEqual(transitions(h.runtime.trace(processInstanceKey), 'charge', 'approve', 'shipment', 'confirm', 'end', 'linear'), [
    'linear:activated',
    'charge:activated',
    'charge:completed',
    'approve:activated',
    'approve:completed',
    'shipment:activated',
    'shipment:completed',
    'confirm:activated',
    'confirm:completed',
    'end:activated',
    'end:completed',
    'linear:completed',
  ]);
  const context = h.runtime.projections.get(processInstanceKey)[0].context;
  assert.equal(context.processDefinitionId, 'linear');
  assert.equal(context.tenantId, '<default>');
  assert.equal(context.rootProcessInstanceKey, processInstanceKey);
});

test('timers, native jobs, decisions, signals and variables reach the engine as events', async () => {
  const ir = bind(
    await compileProcess(
      `<process id="mixed" isExecutable="true">
        <startEvent id="start" />
        <intermediateCatchEvent id="wait"><timerEventDefinition id="td"><timeDuration xsi:type="tFormalExpression">PT1S</timeDuration></timerEventDefinition></intermediateCatchEvent>
        <serviceTask id="tick" /><businessRuleTask id="decide" />
        <intermediateCatchEvent id="go"><signalEventDefinition id="sd" signalRef="s_go" /></intermediateCatchEvent>
        <endEvent id="end" />
        ${flow(['start', 'wait', 'tick', 'decide', 'go', 'end'])}
      </process>`,
      '<signal id="s_go" name="go" />',
    ),
    {
      tick: { kind: 'job', mode: 'native', type: 'tick', retries: 1, headers: {} },
      decide: { kind: 'decision', decisionId: 'risk', binding: { mode: 'latest' }, resultVariable: 'risk' },
    },
  );
  const started = Date.now();
  const { handle, processInstanceKey } = await h.start(ir, {});
  await until(() => h.runtime.trace(processInstanceKey).includes('go:activated'));
  assert.ok(Date.now() - started >= 1000, 'the timer waited its duration');
  await handle.executeUpdate(setVariables, { args: [{ inputId: 'v-1', scopeKey: processInstanceKey, variables: { extra: 1 } }] });
  assert.deepEqual(await handle.query(variablesQuery), { ticked: true, risk: { decided: 'risk' }, extra: 1 });
  await handle.signal(broadcastSignal, { inputId: 's-1', name: 'go', variables: { went: true } });
  const result = await handle.result();
  assert.deepEqual(result.variables, { ticked: true, risk: { decided: 'risk' }, extra: 1, went: true });
});

test('a job out of retries raises an incident that a resolution re-issues; a BPMN error reaches the engine', async () => {
  const ir = bind(
    await compileProcess(
      `<process id="failing" isExecutable="true">
        <startEvent id="start" /><serviceTask id="flaky" /><serviceTask id="thrower" /><endEvent id="end" />
        ${flow(['start', 'flaky', 'thrower', 'end'])}
      </process>`,
    ),
    { flaky: job('flaky'), thrower: job('thrower') },
  );
  const { handle, processInstanceKey } = await h.start(ir, {});
  const [first] = await until(() => h.runtime.openJobs(processInstanceKey, 'flaky').length && h.runtime.openJobs(processInstanceKey, 'flaky'));
  await h.runtime.completeJob(first.job.jobKey, { outcome: 'failed', retries: 0, errorMessage: 'boom' });
  const incidentKey = await until(() => h.runtime.keyOf(processInstanceKey, 'incident', 'flaky'));
  await rejectsWith(handle.executeUpdate(resolveIncident, { args: [{ inputId: 'r-0', incidentKey: '1' }] }), /not open/);
  await handle.executeUpdate(resolveIncident, { args: [{ inputId: 'r-1', incidentKey }] });
  const retried = await until(() => h.runtime.openJobs(processInstanceKey, 'flaky')[0]);
  assert.equal(retried.job.jobKey, first.job.jobKey, 'the resolution reschedules the same job');
  await h.runtime.completeJob(retried.job.jobKey, { outcome: 'completed', variables: {} });
  const [thrower] = await until(() => h.runtime.openJobs(processInstanceKey, 'thrower').length && h.runtime.openJobs(processInstanceKey, 'thrower'));
  await h.runtime.completeJob(thrower.job.jobKey, { outcome: 'error', errorCode: 'E42' });
  const unhandled = await until(() => h.runtime.records(processInstanceKey).find((r) => r.valueType === 'incident' && r.elementId === 'thrower'));
  assert.equal(unhandled.value.errorType, 'UNHANDLED_ERROR_EVENT', 'an uncaught BPMN error becomes an incident');
  await handle.signal(cancel, { inputId: 'stop' });
  assert.equal((await handle.result()).outcome, 'cancelled');
});

test('a failure that is delivered again to the next attempt counts once', async () => {
  const ir = bind(
    await compileProcess(
      `<process id="repeated" isExecutable="true"><startEvent id="start" /><serviceTask id="flaky" /><endEvent id="end" />${flow(['start', 'flaky', 'end'])}</process>`,
    ),
    { flaky: job('flaky') },
  );
  const { handle, processInstanceKey } = await h.start(ir, {});
  const open = () => h.runtime.openJobs(processInstanceKey, 'flaky')[0];
  const jobKey = (await until(open)).job.jobKey;
  const failure = { outcome: 'failed', retries: 0, errorMessage: 'boom', outcomeId: '7001' };
  await h.runtime.completeJob(jobKey, failure);
  const incidentKey = await until(() => h.runtime.keyOf(processInstanceKey, 'incident', 'flaky'));
  await handle.executeUpdate(resolveIncident, { args: [{ inputId: 'again-1', incidentKey }] });
  await until(open);
  await h.runtime.completeJob(jobKey, failure);
  await until(open);
  await h.runtime.completeJob(jobKey, { outcome: 'completed', variables: {}, outcomeId: '7002' });
  assert.equal((await handle.result()).outcome, 'completed');
  assert.equal(h.runtime.records(processInstanceKey).filter((r) => r.valueType === 'job' && r.intent === 'failed').length, 1);
});

test('the cancel signal and a Temporal cancellation request both end the instance as cancelled', async () => {
  const ir = await compileProcess(
    `<process id="cancellable" isExecutable="true"><startEvent id="start" /><userTask id="never" /><endEvent id="end" />${flow(['start', 'never', 'end'])}</process>`,
  );
  const a = await h.start(ir, {});
  await until(() => h.runtime.trace(a.processInstanceKey).includes('never:activated'));
  await a.handle.signal(cancel, { inputId: 'c-1' });
  assert.equal((await a.handle.result()).outcome, 'cancelled');

  const b = await h.start(ir, {});
  await until(() => h.runtime.trace(b.processInstanceKey).includes('never:activated'));
  await b.handle.cancel();
  assert.equal((await b.handle.result()).outcome, 'cancelled');
  assert.ok(h.runtime.trace(b.processInstanceKey).includes('never:terminated'));
  assert.equal((await b.handle.query(stateQuery)).runs, 1);
});

async function pump(handle, count, prefix) {
  for (let i = 0; i < count; i += 50) {
    await Promise.all(Array.from({ length: Math.min(50, count - i) }, (_, j) => handle.signal(broadcastSignal, { inputId: `${prefix}-${i + j}`, name: 'noise', variables: {} })));
  }
}

test('continue-as-new with an open async job carries it: the next run issues it again with a new task token', async () => {
  const ir = bind(
    await compileProcess(
      `<process id="long-job" isExecutable="true"><startEvent id="start" /><serviceTask id="long" /><endEvent id="end" />${flow(['start', 'long', 'end'])}</process>`,
    ),
    {
      long: job('long'),
    },
  );
  const { handle, processInstanceKey } = await h.start(ir, { n: 1 });
  const [first] = await until(() => h.runtime.openJobs(processInstanceKey, 'long').length && h.runtime.openJobs(processInstanceKey, 'long'));
  await pump(handle, 260, 'noise-job');
  const reissued = await until(() => {
    const entry = h.runtime.jobs.get(first.job.jobKey);
    return entry.issued >= 2 && entry;
  });
  assert.ok((await handle.query(stateQuery)).runs >= 2);
  const [oldToken] = h.runtime.tokens.get(first.job.jobKey);
  assert.notDeepEqual(Buffer.from(oldToken), Buffer.from(reissued.taskToken));
  await rejectsWith(h.client.activity.complete(oldToken, { outcome: 'completed', variables: {} }), /not found|NotFound|completed|closed/i, 'the old run token is dead');
  await h.runtime.completeJob(first.job.jobKey, { outcome: 'completed', variables: { done: true } });
  const result = await handle.result();
  assert.deepEqual(result.variables, { n: 1, done: true });
});

test('a message buffered before its subscription opened is drained by the projection and applied', async () => {
  const ir = await compileProcess(
    `<process id="drained" isExecutable="true"><startEvent id="start" /><receiveTask id="wait" messageRef="m_early" /><endEvent id="end" />${flow(['start', 'wait', 'end'])}</process>`,
    '<message id="m_early" name="early" />',
  );
  h.runtime.buffered.push({ name: 'early', correlationKey: null, messageKey: '777', variables: { early: true } });
  const { handle } = await h.start(ir, {});
  const result = await handle.result();
  assert.deepEqual(result.variables, { early: true });
});

test('update-with-start of a message start event: the message is the start and the update is acknowledged with it', devServerOnly, async () => {
  const ir = await compileProcess(
    `<process id="message-start" isExecutable="true">
      <startEvent id="on-order"><messageEventDefinition id="md" messageRef="m_order" /></startEvent><userTask id="handle" /><endEvent id="end" />
      ${flow(['on-order', 'handle', 'end'])}
    </process>`,
    '<message id="m_order" name="order" />',
  );
  const { definitionKey, irSha256 } = h.runtime.deploy(ir);
  const keyBlock = h.runtime.allocate(10_000);
  const { WithStartWorkflowOperation } = await import('@temporalio/client');
  const { processInstanceStartOptions } = await import('../../dist/index.js');
  const { workflowType, ...options } = processInstanceStartOptions(
    { definitionKey, irSha256, processDefinitionVersion: 1, variables: {}, keyBlock, startEvent: 'on-order' },
    { taskQueue: TASK_QUEUE, bpmnProcessId: 'message-start' },
  );
  const startWorkflowOperation = new WithStartWorkflowOperation(workflowType, { ...options, workflowIdConflictPolicy: 'USE_EXISTING' });
  const ack = await h.client.workflow.executeUpdateWithStart(deliverMessage, {
    args: [{ inputId: 'delivery-1', subscriptionId: 'start-subscription', messageKey: 'm-1', variables: { order: 42, ['__proto__']: 'value' } }],
    startWorkflowOperation,
  });
  assert.equal(ack.accepted, true);
  const handle = await startWorkflowOperation.workflowHandle();
  assert.deepEqual(await handle.query(variablesQuery), { order: 42, ['__proto__']: 'value' });
  await handle.signal(cancel, { inputId: 'stop' });
  await handle.result();
});

test('a timer start Schedule starts pi-<key> through the launcher; a redeploy replaces it in place', devServerOnly, async () => {
  const ir = await compileProcess(
    `<process id="scheduled" isExecutable="true">
      <startEvent id="hourly"><timerEventDefinition id="td"><timeCycle xsi:type="tFormalExpression">R/PT1H</timeCycle></timerEventDefinition></startEvent>
      <userTask id="scheduled-task" /><endEvent id="end" />${flow(['hourly', 'scheduled-task', 'end'])}
    </process>`,
  );
  const { definitionKey, irSha256 } = h.runtime.deploy(ir);
  const input = { definitionKey, irSha256, processDefinitionVersion: 1, bpmnProcessId: 'scheduled', startEvent: 'hourly', taskQueue: TASK_QUEUE, timer: { timeCycle: 'R/PT1H' } };
  assert.equal(await upsertTimerStartSchedule(h.client, input), 'created');
  const scheduleId = timerStartScheduleId(input);
  try {
    const from = h.runtime.nextKey;
    await h.client.schedule.getHandle(scheduleId).trigger();
    const processInstanceKey = await until(() => [...h.runtime.projections.keys()].find((k) => BigInt(k) >= from && h.runtime.trace(k).includes('scheduled-task:activated')));
    const instance = h.client.workflow.getHandle(`pi-${processInstanceKey}`);
    const description = await instance.describe();
    assert.equal(description.type, 'bpmnProcessInstance');
    assert.deepEqual(description.searchAttributes.RfBpmnProcessId, ['scheduled']);
    await instance.signal(cancel, { inputId: 'stop' });

    assert.equal(await upsertTimerStartSchedule(h.client, { ...input, timer: { timeCycle: 'R/PT2H' } }), 'updated');
    const updated = await h.client.schedule.getHandle(scheduleId).describe();
    assert.equal(updated.spec.intervals[0].every, 7_200_000);
  } finally {
    await deleteTimerStartSchedule(h.client, scheduleId);
  }
});

test('a repeated signal input id reaches the engine once, even when both deliveries are queued together', async () => {
  const ir = await compileProcess(
    `<process id="dedupe" isExecutable="true">
      <startEvent id="start" />
      <intermediateCatchEvent id="first"><signalEventDefinition id="s1" signalRef="s_go" /></intermediateCatchEvent>
      <intermediateCatchEvent id="second"><signalEventDefinition id="s2" signalRef="s_go" /></intermediateCatchEvent>
      <endEvent id="end" />${flow(['start', 'first', 'second', 'end'])}
    </process>`,
    '<signal id="s_go" name="go" />',
  );
  const { handle, processInstanceKey } = await h.start(ir, {});
  await until(() => h.runtime.trace(processInstanceKey).includes('first:activated'));
  await Promise.all([1, 2, 3].map(() => handle.signal(broadcastSignal, { inputId: 'same', name: 'go', variables: {} })));
  await handle.executeUpdate(setVariables, { args: [{ inputId: 'barrier', scopeKey: processInstanceKey, variables: {} }] });
  await until(() => h.runtime.trace(processInstanceKey).includes('second:activated'));
  assert.ok(!h.runtime.trace(processInstanceKey).includes('second:completed'), 'the duplicate did not pass the second catch');
  await handle.signal(broadcastSignal, { inputId: 'other', name: 'go', variables: {} });
  assert.equal((await handle.result()).outcome, 'completed');
});

test('a signal thrown as the last step lands before the instance closes', async () => {
  const ir = await compileProcess(
    `<process id="thrower" isExecutable="true">
      <startEvent id="start" /><intermediateThrowEvent id="announce"><signalEventDefinition id="sd" signalRef="s_ready" /></intermediateThrowEvent><endEvent id="end" />
      ${flow(['start', 'announce', 'end'])}
    </process>`,
    '<signal id="s_ready" name="ready" />',
  );
  const before = h.runtime.broadcasts.length;
  const { handle, processInstanceKey } = await h.start(ir, { x: 1 });
  await handle.result();
  const thrown = h.runtime.broadcasts.slice(before).filter((b) => b.processInstanceKey === processInstanceKey);
  assert.equal(thrown.length, 1);
  assert.equal(thrown[0].payload.name, 'ready');
});

test('migration applies the target definition and continues as new on it', async () => {
  const body = (extra) =>
    `<process id="versioned" isExecutable="true"><startEvent id="start" /><userTask id="v1-task" />${extra ? '<userTask id="v2-extra" />' : ''}<endEvent id="end" />${flow(
      extra ? ['start', 'v1-task', 'v2-extra', 'end'] : ['start', 'v1-task', 'end'],
    )}</process>`;
  const source = await compileProcess(body(false));
  const target = await compileProcess(body(true));
  const { handle, processInstanceKey } = await h.start(source, {});
  const deployed = h.runtime.deploy(target);
  const firstTask = await until(() => h.runtime.keyOf(processInstanceKey, 'userTask', 'v1-task'));
  await rejectsWith(
    handle.executeUpdate(migrate, {
      args: [
        {
          inputId: 'mig-0',
          plan: { targetIrSha256: target.sha256, mappings: [] },
          targetDefinitionKey: deployed.definitionKey,
          targetIrSha256: deployed.irSha256,
          targetProcessDefinitionVersion: 2,
        },
      ],
    }),
    /MigrationRefused|no mapping/,
    'a plan that leaves an active element unmapped is refused',
  );
  await handle.executeUpdate(migrate, {
    args: [
      {
        inputId: 'mig-1',
        plan: { targetIrSha256: target.sha256, mappings: [{ sourceElementId: 'v1-task', targetElementId: 'v1-task' }] },
        targetDefinitionKey: deployed.definitionKey,
        targetIrSha256: deployed.irSha256,
        targetProcessDefinitionVersion: 2,
      },
    ],
  });
  await until(async () => (await handle.query(stateQuery)).runs >= 2);
  await handle.executeUpdate(completeUserTask, { args: [{ inputId: 'mt-1', userTaskKey: firstTask, variables: {} }] });
  const secondTask = await until(() => h.runtime.keyOf(processInstanceKey, 'userTask', 'v2-extra'));
  await handle.executeUpdate(completeUserTask, { args: [{ inputId: 'mt-2', userTaskKey: secondTask, variables: {} }] });
  assert.equal((await handle.result()).outcome, 'completed');
  const last = h.runtime.projections.get(processInstanceKey).at(-1).context;
  assert.equal(last.processDefinitionKey, deployed.definitionKey);
  assert.equal(last.processDefinitionVersion, 2);
});

test('call activities run as child workflows across the parent continuing as new', async () => {
  const child = await compileProcess(
    `<process id="child-work" isExecutable="true"><startEvent id="cs" /><userTask id="child-task" /><endEvent id="ce" />${flow(['cs', 'child-task', 'ce'])}</process>`,
  );
  h.runtime.deploy(child);
  const parent = await compileProcess(
    `<process id="parent-call" isExecutable="true"><startEvent id="ps" /><callActivity id="call" calledElement="child-work" /><endEvent id="pe" />${flow(['ps', 'call', 'pe'])}</process>`,
  );
  const { handle, processInstanceKey, definitionKey } = await h.start(parent, { order: 'o-9' });
  const childKey = await until(() => h.runtime.childrenOf(definitionKey).at(-1));
  const childTask = await until(() => h.runtime.keyOf(childKey, 'userTask', 'child-task'));
  await pump(handle, 260, 'noise-parent');
  await until(async () => (await handle.query(stateQuery)).runs >= 2);
  await h.client.workflow
    .getHandle(processInstanceWorkflowId(childKey))
    .executeUpdate(completeUserTask, { args: [{ inputId: 'ct-1', userTaskKey: childTask, variables: { childDone: true } }] });
  const result = await handle.result();
  assert.equal(result.outcome, 'completed');
  assert.equal(result.variables.childDone, true);
  assert.ok(h.runtime.trace(processInstanceKey).includes('call:completed'));
});

test('modify and activateElements validate against engine state and reject invalid plans', async () => {
  const ir = await compileProcess(
    `<process id="mod-adhoc" isExecutable="true">
      <startEvent id="start" />
      <adHocSubProcess id="adhoc">
        <completionCondition xsi:type="tFormalExpression">done = true</completionCondition>
        <userTask id="a" />
        <userTask id="b" />
      </adHocSubProcess>
      <endEvent id="end" />
      ${flow(['start', 'adhoc', 'end'])}
    </process>`,
  );
  const { handle, processInstanceKey } = await h.start(ir, { done: false });
  const adhocKey = await until(
    () => h.runtime.records(processInstanceKey).find((r) => r.valueType === 'elementInstance' && r.elementId === 'adhoc' && r.intent === 'activated')?.key,
  );
  await rejectsWith(handle.executeUpdate(modify, { args: [{ inputId: 'm-bad', plan: { terminate: [{ elementInstanceKey: '1' }] } }] }), /modification refused/);
  await rejectsWith(handle.executeUpdate(activateElements, { args: [{ inputId: 'a-bad', elementInstanceKey: adhocKey, elements: ['missing'] }] }), /activateElements refused/);
  await handle.executeUpdate(activateElements, { args: [{ inputId: 'a-ok', elementInstanceKey: adhocKey, elements: ['a'] }] });
  const taskA = await until(() => h.runtime.keyOf(processInstanceKey, 'userTask', 'a'));
  await handle.executeUpdate(completeUserTask, { args: [{ inputId: 'u-a', userTaskKey: taskA, variables: { done: true } }] });
  assert.equal((await handle.result()).outcome, 'completed');
});

test('deployment JUEL bean resolver runs pure beans with execution fallback and delegates I/O beans to job activities', async () => {
  const [ir] = await compile(
    `<?xml version="1.0" encoding="UTF-8"?>
    <definitions xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:camunda="http://camunda.org/schema/1.0/bpmn" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" targetNamespace="urn:test">
      <process id="juel-beans-temporal" isExecutable="true">
        <startEvent id="start" />
        <serviceTask id="calc" camunda:expression="\${sampleBean.someMethod(y)}" camunda:resultVariable="doubled" />
        <serviceTask id="notify" camunda:expression="\${sampleBean.sendIo(y)}" />
        <exclusiveGateway id="gw" />
        <endEvent id="match" />
        <endEvent id="miss" />
        <sequenceFlow id="f1" sourceRef="start" targetRef="calc" />
        <sequenceFlow id="f2" sourceRef="calc" targetRef="notify" />
        <sequenceFlow id="f3" sourceRef="notify" targetRef="gw" />
        <sequenceFlow id="f-yes" sourceRef="gw" targetRef="match">
          <conditionExpression xsi:type="tFormalExpression">\${execution.getVariable('x') == 7 &amp;&amp; doubled == 42}</conditionExpression>
        </sequenceFlow>
        <sequenceFlow id="f-no" sourceRef="gw" targetRef="miss">
          <conditionExpression xsi:type="tFormalExpression">\${execution.getVariable('x') != 7 || doubled != 42}</conditionExpression>
        </sequenceFlow>
      </process>
    </definitions>`,
    'camunda7',
  );
  const { handle, processInstanceKey } = await h.start(ir, { x: 7, y: 21 });
  const ioJob = await until(() => h.runtime.openJobs(processInstanceKey, 'notify')[0]);
  assert.equal(ioJob.job.type, 'sampleBean.sendIo(y)');
  await h.runtime.completeJob(ioJob.job.jobKey, { outcome: 'completed', variables: {} });
  const result = await handle.result();
  assert.equal(result.outcome, 'completed');
  assert.equal(result.variables.doubled, 42);
  assert.ok(h.runtime.trace(processInstanceKey).includes('match:completed'));
});

test('per-deployment terminateEndEvent option ends the instance terminated in spec mode', async () => {
  const ir = await compileProcess(
    `<process id="term-mode" isExecutable="true">
      <startEvent id="start" />
      <parallelGateway id="fork" />
      <userTask id="slow" />
      <userTask id="fast" />
      <endEvent id="done" />
      <endEvent id="term"><terminateEventDefinition /></endEvent>
      ${flow(['start', 'fork'])}
      <sequenceFlow id="f-slow" sourceRef="fork" targetRef="slow" />
      <sequenceFlow id="f-slow-done" sourceRef="slow" targetRef="done" />
      <sequenceFlow id="f-fast" sourceRef="fork" targetRef="fast" />
      <sequenceFlow id="f-fast-term" sourceRef="fast" targetRef="term" />
    </process>`,
  );
  const completed = await h.start(ir, {});
  const fast1 = await until(() => h.runtime.keyOf(completed.processInstanceKey, 'userTask', 'fast'));
  await completed.handle.executeUpdate(completeUserTask, { args: [{ inputId: 'u-fast-1', userTaskKey: fast1, variables: {} }] });
  assert.equal((await completed.handle.result()).outcome, 'completed');
  const terminated = await h.start(ir, {}, { options: { terminateEndEvent: 'terminate' } });
  const fast2 = await until(() => h.runtime.keyOf(terminated.processInstanceKey, 'userTask', 'fast'));
  await terminated.handle.executeUpdate(completeUserTask, { args: [{ inputId: 'u-fast-2', userTaskKey: fast2, variables: {} }] });
  assert.equal((await terminated.handle.result()).outcome, 'terminated');
});

test('suspend/resume holds events, businessId assigns once, user task assign/unassign/update and startInstructions work', async () => {
  const ir = bind(
    await compileProcess(
      `<process id="ops" isExecutable="true">
        <startEvent id="start" />
        <serviceTask id="work" />
        <userTask id="review" />
        <endEvent id="end" />
        ${flow(['start', 'work', 'review', 'end'])}
      </process>`,
    ),
    { work: job('op-job') },
  );

  // Start directly at userTask `review` via startInstructions, skipping `work`.
  const direct = await h.start(ir, {}, { startInstructions: [{ elementId: 'review' }] });
  const directTask = await until(() => h.runtime.keyOf(direct.processInstanceKey, 'userTask', 'review'));
  await direct.handle.executeUpdate(assignBusinessId, { args: [{ inputId: 'biz-1', businessId: 'order-42' }] });
  await rejectsWith(direct.handle.executeUpdate(assignBusinessId, { args: [{ inputId: 'biz-2', businessId: 'order-99' }] }), /already assigned/);

  await direct.handle.executeUpdate(assignUserTask, { args: [{ inputId: 'assign-1', userTaskKey: directTask, assignee: 'alice' }] });
  await rejectsWith(
    direct.handle.executeUpdate(assignUserTask, { args: [{ inputId: 'assign-2', userTaskKey: directTask, assignee: 'bob', allowOverride: false }] }),
    /already assigned/,
  );
  await direct.handle.executeUpdate(updateUserTask, { args: [{ inputId: 'upd-1', userTaskKey: directTask, changeset: { priority: 80 } }] });
  await direct.handle.executeUpdate(unassignUserTask, { args: [{ inputId: 'unassign-1', userTaskKey: directTask }] });

  // Resume while active is rejected; suspend holds completion until resumed.
  await rejectsWith(direct.handle.executeUpdate(resume, { args: [{ inputId: 'res-0' }] }), /not suspended/);
  await direct.handle.executeUpdate(suspend, { args: [{ inputId: 'susp-1' }] });
  await rejectsWith(direct.handle.executeUpdate(suspend, { args: [{ inputId: 'susp-2' }] }), /already suspended/);
  const heldCompletion = direct.handle.executeUpdate(completeUserTask, { args: [{ inputId: 'comp-1', userTaskKey: directTask, variables: { approved: true } }] });
  await new Promise((r) => setTimeout(r, 150));
  const mid = await direct.handle.query(stateQuery);
  assert.equal(mid.engine.suspended, true);
  assert.equal(mid.engine.status, 'active');

  await direct.handle.executeUpdate(resume, { args: [{ inputId: 'res-1' }] });
  await heldCompletion;
  const done = await direct.handle.result();
  assert.equal(done.outcome, 'completed');
  assert.equal(done.variables.approved, true);
  const recs = h.runtime.records(direct.processInstanceKey);
  assert.equal(
    recs.some((r) => r.valueType === 'job'),
    false,
  );
  assert.ok(recs.some((r) => r.valueType === 'processInstance' && r.intent === 'updated' && r.value?.businessId === 'order-42'));
  assert.ok(recs.some((r) => r.valueType === 'processInstance' && r.intent === 'suspended'));
  assert.ok(recs.some((r) => r.valueType === 'processInstance' && r.intent === 'resumed'));
  assert.ok(recs.some((r) => r.valueType === 'userTask' && r.intent === 'assigned' && r.value?.assignee === 'alice'));
  assert.ok(recs.some((r) => r.valueType === 'userTask' && r.intent === 'updated' && r.value?.priority === 80));
  assert.ok(recs.some((r) => r.valueType === 'userTask' && r.intent === 'unassigned'));
});

test('setClock pins workflow time and fires due timers', async () => {
  const ir = await compileProcess(
    `<process id="clock-timer" isExecutable="true">
      <startEvent id="start" />
      <intermediateCatchEvent id="wait">
        <timerEventDefinition><timeDate>2026-03-01T09:00:00Z</timeDate></timerEventDefinition>
      </intermediateCatchEvent>
      <endEvent id="end" />
      ${flow(['start', 'wait', 'end'])}
    </process>`,
  );
  const { handle } = await h.start(ir, {}, { clock: { pinnedAtMs: Date.parse('2026-01-01T00:00:00Z') } });
  const before = await until(async () => {
    const s = await handle.query(stateQuery);
    return s.engine.status === 'active' ? s : undefined;
  });
  assert.equal(Object.keys(before.engine.triggers).length, 1);
  await handle.executeUpdate(setClock, { args: [{ inputId: 'clk-1', pinnedAtMs: Date.parse('2026-03-01T09:00:01Z') }] });
  const res = await handle.result();
  assert.equal(res.outcome, 'completed');
});

test('a clock that was set back to real time stays so in the next run', async () => {
  const due = Date.parse('2026-03-01T09:00:00Z');
  const ir = await compileProcess(
    `<process id="clock-reset" isExecutable="true">
      <startEvent id="start" />
      <intermediateCatchEvent id="wait">
        <timerEventDefinition><timeDate>2026-03-01T09:00:00Z</timeDate></timerEventDefinition>
      </intermediateCatchEvent>
      <endEvent id="end" />
      ${flow(['start', 'wait', 'end'])}
    </process>`,
  );
  const { handle } = await h.start(ir, {}, { clock: { pinnedAtMs: Date.parse('2026-01-01T00:00:00Z') } });
  await until(async () => (await handle.query(stateQuery)).engine.status === 'active');
  await handle.executeUpdate(setClock, { args: [{ inputId: 'clk-reset', pinnedAtMs: null, offsetMs: due - Date.now() - 12_000 }] });
  await pump(handle, 260, 'noise-clock');
  await until(async () => (await handle.query(stateQuery)).runs >= 2);
  const ended = await Promise.race([handle.result(), new Promise((resolve) => setTimeout(resolve, 25_000).unref())]);
  if (!ended) await handle.terminate();
  assert.equal(ended?.outcome, 'completed', 'the timer never fired');
});

test('a step that needs more keys than its block gets them, also the first one', async () => {
  const ir = await compileProcess(
    `<process id="wide" isExecutable="true">
      <startEvent id="start" />
      <task id="each"><multiInstanceLoopCharacteristics><loopCardinality xsi:type="tFormalExpression">9000</loopCardinality></multiInstanceLoopCharacteristics></task>
      <endEvent id="end" />
      ${flow(['start', 'each', 'end'])}
    </process>`,
  );
  // The block of a new instance in production (INSTANCE_KEY_BLOCK of runtime-services).
  const { handle, processInstanceKey } = await h.start(ir, {}, { keys: 1000 });
  const res = await handle.result();
  assert.equal(res.outcome, 'completed');
  assert.equal(res.processInstanceKey, processInstanceKey);
  const activated = h.runtime.records(processInstanceKey).filter((r) => r.valueType === 'elementInstance' && r.elementId === 'each' && r.intent === 'activated');
  assert.ok(activated.length >= 9000);
  assert.equal(new Set(activated.map((r) => r.key)).size, activated.length);
});

test('a process that never comes to rest ends with an error', async () => {
  const ir = await compileProcess(
    `<process id="circle" isExecutable="true">
      <startEvent id="start" />
      <exclusiveGateway id="one" />
      <exclusiveGateway id="two" />
      ${flow(['start', 'one', 'two', 'one'])}
    </process>`,
  );
  const { handle } = await h.start(ir, {}, { keys: 1000 });
  await rejectsWith(handle.result(), /never comes to rest/);
});

const wideJobs = async (id) =>
  bind(
    await compileProcess(
      `<process id="${id}" isExecutable="true">
        <startEvent id="start" />
        <serviceTask id="each"><multiInstanceLoopCharacteristics><loopCardinality xsi:type="tFormalExpression">2100</loopCardinality></multiInstanceLoopCharacteristics></serviceTask>
        <endEvent id="end" />
        ${flow(['start', 'each', 'end'])}
      </process>`,
    ),
    { each: job('wide') },
  );
const openJobsOf = (processInstanceKey) => [...h.runtime.jobs.values()].filter((j) => j.open && j.processInstanceKey === processInstanceKey);

test('more open jobs than Temporal allows wait for their turn, and no finished job is issued again', async () => {
  const { handle, processInstanceKey } = await h.start(await wideJobs('many-jobs'));
  await until(() => openJobsOf(processInstanceKey).length === 1500, { timeoutMs: 60_000 });
  const result = handle.result();
  let running = true;
  const accepted = [];
  result
    .finally(() => {
      running = false;
    })
    .catch(() => undefined);
  while (running) {
    const open = openJobsOf(processInstanceKey);
    assert.ok(open.length <= 1500);
    // A run that continues as new issues its open jobs again, and Temporal refuses an answer to the earlier issue.
    const answered = open.map(async ({ job: { jobKey } }) => {
      await h.runtime.completeJob(jobKey, { outcome: 'completed', variables: {} }).then(
        () => accepted.push([jobKey, h.runtime.jobs.get(jobKey).issued]),
        () => undefined,
      );
    });
    await Promise.all(answered);
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal((await result).outcome, 'completed');
  assert.equal(accepted.length, 2100);
  assert.deepEqual(
    accepted.filter(([jobKey, issued]) => h.runtime.jobs.get(jobKey).issued !== issued),
    [],
  );
});

test('a cancelled instance does not start the jobs that still wait', async () => {
  const { handle, processInstanceKey } = await h.start(await wideJobs('cancel-many-jobs'));
  await until(() => openJobsOf(processInstanceKey).length === 1500, { timeoutMs: 60_000 });
  await handle.signal(cancel, { inputId: 'stop' });
  assert.equal((await handle.result()).outcome, 'cancelled');
  assert.equal(openJobsOf(processInstanceKey).length, 1500);
});
