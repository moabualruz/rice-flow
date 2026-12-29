// Correlation router acceptance: early, duplicate and late messages, rejected deliveries, message start uniqueness,
// correlate and signal broadcast.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { createMessageRouter, DuplicateMessageError, NotCorrelatedError } from '../src/messages.ts';
import { createTemporalGateway } from '../src/temporal.ts';
import { fixture, flush, makeHarness } from './support.mjs';

const CONTEXT = { at: '2026-01-01T00:00:00.000Z', tenantId: '<default>', processDefinitionKey: '100', processDefinitionId: 'wait', processDefinitionVersion: 1 };

const sub = (id, pik, extra = {}) => ({
  id,
  kind: 'message',
  name: 'paid',
  correlationKey: 'o-1',
  processInstanceKey: pik,
  elementInstanceKey: String(BigInt(id) + 1n),
  elementId: 'waitPaid',
  interrupting: true,
  tenantId: '<default>',
  processDefinitionKey: '100',
  bpmnProcessId: 'wait',
  ...extra,
});

const open = (h, subscription, sequence = 1) =>
  h.project({
    records: [{ processInstanceKey: subscription.processInstanceKey, sequence, valueType: 'messageSubscription', intent: 'created', key: subscription.id }],
    context: CONTEXT,
    opened: [subscription],
  });

test('an early message is buffered and handed to the workflow by the projection that opens its subscription', async () => {
  const h = makeHarness();
  const published = await h.router.publish({ name: 'paid', correlationKey: 'o-1', timeToLive: 60_000, variables: { amount: 5 } });
  assert.deepEqual(h.calls.deliveries, []);
  const result = await open(h, sub('2000', '5000'));
  assert.deepEqual(
    result.drained.map((d) => [d.subscriptionId, d.message.messageKey, d.message.variables]),
    [['2000', published.messageKey, { amount: 5 }]],
  );
  assert.deepEqual(h.calls.deliveries, [], 'the projection never calls back into its own workflow');
});

test('a message published to a waiting instance is delivered through the acknowledged update', async () => {
  const h = makeHarness();
  await open(h, sub('2010', '5010'));
  const published = await h.router.publish({ name: 'paid', correlationKey: 'o-1', variables: { ok: true } });
  assert.equal(h.calls.deliveries.length, 1);
  const [d] = h.calls.deliveries;
  assert.deepEqual([d.processInstanceKey, d.subscriptionId, d.messageKey, d.verdict], ['5010', '2010', published.messageKey, 'accepted']);
  const row = await h.store.projections.get('messageSubscription', '2010');
  assert.equal(row.messageSubscriptionState, 'CORRELATED');
});

test('a duplicate message id is refused while the first is buffered', async () => {
  const h = makeHarness();
  const first = await h.router.publish({ name: 'paid', correlationKey: 'o-1', timeToLive: 1000, messageId: 'm-1' });
  await assert.rejects(
    h.router.publish({ name: 'paid', correlationKey: 'o-1', timeToLive: 1000, messageId: 'm-1' }),
    (e) => e instanceof DuplicateMessageError && e.messageKey === first.messageKey,
  );
  h.clock.advance(1000);
  await h.router.publish({ name: 'paid', correlationKey: 'o-1', timeToLive: 1000, messageId: 'm-1' });
});

test('a late message after its time to live is never delivered; the sweep expires it', async () => {
  const h = makeHarness();
  await h.router.publish({ name: 'paid', correlationKey: 'o-1', timeToLive: 1000 });
  h.clock.advance(1000);
  const result = await open(h, sub('2020', '5020'));
  assert.deepEqual(result.drained, []);
  assert.equal((await h.router.sweep()).expiredMessages, 1);
});

test('a rejected delivery (the subscription closed concurrently) goes to the next subscription of the process or back to the buffer', async () => {
  const h = makeHarness({ reject: (pik) => pik === '5030' });
  await open(h, sub('2030', '5030'));
  await open(h, sub('2032', '5032'));
  await h.router.publish({ name: 'paid', correlationKey: 'o-1', timeToLive: 60_000 });
  assert.deepEqual(
    h.calls.deliveries.map((d) => [d.processInstanceKey, d.verdict]),
    [
      ['5030', 'rejected'],
      ['5032', 'accepted'],
    ],
  );
  const h2 = makeHarness({ reject: () => true });
  await open(h2, sub('2040', '5040'));
  const published = await h2.router.publish({ name: 'paid', correlationKey: 'o-1', timeToLive: 60_000 });
  const later = await open(h2, sub('2042', '5042'));
  assert.equal(later.drained[0].message.messageKey, published.messageKey, 'the rejected message went back to the buffer');
});

test('a delivery lost in transit is redelivered by the sweep under the same input id', async () => {
  let down = true;
  const h = makeHarness({
    transport: () => {
      if (down) throw new Error('transport down');
    },
  });
  await open(h, sub('2050', '5050'));
  await h.router.publish({ name: 'paid', correlationKey: 'o-1' });
  assert.equal(h.calls.deliveries.length, 0);
  assert.equal(h.calls.errors.length, 1);
  down = false;
  assert.equal((await h.router.sweep()).redelivered, 0, 'the lease has not run out');
  h.clock.advance(30_000);
  assert.equal((await h.router.sweep()).redelivered, 1);
  assert.equal(h.calls.deliveries.length, 1);
  assert.equal(h.calls.deliveries[0].subscriptionId, '2050');
  h.clock.advance(30_000);
  assert.equal((await h.router.sweep()).redelivered, 0, 'an acknowledged delivery is not redelivered');
});

test('message start: one instance per correlation key while it is active; a buffered start follows when it ends', async () => {
  const h = makeHarness();
  await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] });
  const first = await h.router.publish({ name: 'paid', correlationKey: 'o-1', timeToLive: 60_000, variables: { n: 1 } });
  assert.equal(h.calls.starts.length, 1);
  const started = h.calls.starts[0];
  assert.equal(started.start.bpmnProcessId, 'order');
  assert.equal(started.start.startEvent, 'onPaid');
  assert.deepEqual(started.start.variables, { n: 1 }, 'a message start begins with the message variables');
  assert.ok(first.messageKey);
  assert.equal(started.start.processDefinitionVersion, 1);
  assert.ok(!('processInstanceKey' in started.start), 'the instance key is the first key of the key block');
  const second = await h.router.publish({ name: 'paid', correlationKey: 'o-1', timeToLive: 60_000, variables: { n: 2 } });
  assert.equal(h.calls.starts.length, 1, 'no second instance while the first is active');
  await h.router.publish({ name: 'paid', correlationKey: 'o-2', timeToLive: 60_000 });
  assert.equal(h.calls.starts.length, 2, 'another correlation key starts its own instance');
  const pik = started.start.keyBlock.start;
  await h.project({
    records: [
      { processInstanceKey: pik, sequence: 1, valueType: 'processInstance', intent: 'activated', key: pik, value: { bpmnProcessId: 'order' } },
      { processInstanceKey: pik, sequence: 2, valueType: 'processInstance', intent: 'completed', key: pik },
    ],
    context: { ...CONTEXT, processDefinitionKey: started.start.definitionKey, processDefinitionId: 'order' },
  });
  await flush();
  await flush();
  assert.equal(h.calls.starts.length, 3);
  assert.deepEqual(h.calls.starts[2].start.variables, { n: 2 });
  assert.ok(second.messageKey);
});

test('a sweep after a lost start response cannot repeat a completed message start', async () => {
  const h = makeHarness();
  await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] });
  const completed = [];
  const workflow = {
    async start(type, { workflowId, workflowIdReusePolicy }) {
      if (completed.includes(workflowId) && workflowIdReusePolicy === 'REJECT_DUPLICATE') throw new WorkflowExecutionAlreadyStartedError('duplicate', workflowId, type);
      completed.push(workflowId);
      if (completed.length === 1) throw new Error('lost response');
    },
  };
  const gateway = createTemporalGateway({ client: { workflow }, taskQueue: 'q' });
  const router = createMessageRouter({ store: h.store, gateway, starts: h.deployments });
  await router.publish({ name: 'paid', correlationKey: 'o-1' });
  h.clock.advance(30_000);
  assert.equal((await router.sweep()).redelivered, 1);
  assert.equal(completed.length, 1);
  h.clock.advance(30_000);
  assert.equal((await router.sweep()).redelivered, 0);
});

test('correlate answers the new instance first and never buffers', async () => {
  const h = makeHarness();
  await assert.rejects(h.router.correlate({ name: 'paid', correlationKey: 'o-1' }), (e) => e instanceof NotCorrelatedError);
  await open(h, sub('2060', '5060'));
  await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] });
  const result = await h.router.correlate({ name: 'paid', correlationKey: 'o-1' });
  assert.equal(result.processInstanceKey, h.calls.starts[0].start.keyBlock.start);
  assert.equal(h.calls.deliveries[0].processInstanceKey, '5060');
});

test('correlate reports acceptance by another process when the oldest subscription closes', async () => {
  const h = makeHarness({ reject: (pik) => pik === '5060' });
  await open(h, sub('2060', '5060'));
  await open(h, sub('2062', '5062', { bpmnProcessId: 'other' }));
  await assert.doesNotReject(async () => {
    const result = await h.router.correlate({ name: 'paid', correlationKey: 'o-1' });
    assert.equal(result.processInstanceKey, '5062');
  });
});

test('correlate propagates a transport failure when the only other target refused', async () => {
  const h = makeHarness({
    reject: () => true,
    transport: (pik) => {
      if (pik === '5062') throw new Error('lost response');
    },
  });
  await open(h, sub('2060', '5060'));
  await open(h, sub('2062', '5062', { bpmnProcessId: 'other' }));
  await assert.rejects(h.router.correlate({ name: 'paid', correlationKey: 'o-1' }), /lost response/);
});

test('a signal broadcast reaches every subscribed instance', async () => {
  const h = makeHarness();
  await open(h, sub('2070', '5070', { kind: 'signal', name: 'alarm', correlationKey: undefined }));
  await open(h, sub('2072', '5072', { kind: 'signal', name: 'alarm', correlationKey: undefined }));
  const result = await h.router.broadcastSignal({ signalName: 'alarm', variables: { level: 2 } });
  assert.match(result.signalKey, /^[0-9]+$/);
  assert.deepEqual(h.calls.signals.map((s) => s.processInstanceKey).sort(), ['5070', '5072']);
  assert.ok(h.calls.signals.every((s) => s.name === 'alarm' && s.inputId === `signal-${result.signalKey}`));
});

test('correlate reports the target that accepted, and not found when every target refused', async () => {
  const h = makeHarness({ reject: (pik) => pik === '5080' });
  await open(h, sub('2080', '5080'));
  await open(h, sub('2082', '5082'));
  const result = await h.router.correlate({ name: 'paid', correlationKey: 'o-1' });
  assert.equal(result.processInstanceKey, '5082', 'the rejection re-routed within the process');
  const none = makeHarness({ reject: () => true });
  await open(none, sub('2090', '5090'));
  await assert.rejects(none.router.correlate({ name: 'paid', correlationKey: 'o-1' }), (e) => e instanceof NotCorrelatedError);
});

test('projecting migrated message and signal subscription records updates their elementId and search rows', async () => {
  const h = makeHarness();
  const { initialState, step } = await import('../../bpmn-runtime/src/index.ts');
  const { testEvaluator } = await import('../../bpmn-runtime/test/support/feel.mjs');
  const { and, catchEvent, end, flow, message, process, signal, start } = await import('../../bpmn-runtime/test/support/ir.mjs');
  const v1 = process({
    id: 'wait',
    elements: [start('s'), and('pg'), catchEvent('oldMsg', message('paid')), catchEvent('oldSig', signal('alarm')), end('e1'), end('e2')],
    flows: [flow('s', 'pg'), flow('pg', 'oldMsg'), flow('pg', 'oldSig'), flow('oldMsg', 'e1'), flow('oldSig', 'e2')],
    messages: [{ id: 'paid', name: 'paid', correlationKey: '"o-1"' }],
    signals: ['alarm'],
  });
  const v2 = {
    ...process({
      id: 'wait',
      elements: [start('s'), and('pg'), catchEvent('newMsg', message('paid')), catchEvent('newSig', signal('alarm')), end('e1'), end('e2')],
      flows: [flow('s', 'pg'), flow('pg', 'newMsg'), flow('pg', 'newSig'), flow('newMsg', 'e1'), flow('newSig', 'e2')],
      messages: [{ id: 'paid', name: 'paid', correlationKey: '"o-1"' }],
      signals: ['alarm'],
    }),
    sha256: 'v2',
  };
  const keys = { start: '2251799813695000', end: '2251799813696000' };
  const env = { now: '2026-01-01T00:00:00.000Z', feel: testEvaluator };
  const first = step(v1, initialState(), { type: 'start', variables: {}, key: keys }, env);
  const opened = first.commands
    .filter((c) => c.type === 'openSubscription')
    .map((c) => ({ ...c.subscription, tenantId: '<default>', processDefinitionKey: '100', bpmnProcessId: 'wait', processDefinitionVersion: 1 }));
  await h.project({
    records: first.commands.filter((c) => c.type === 'project').flatMap((c) => c.records),
    context: { at: env.now, tenantId: '<default>', processDefinitionKey: '100', processDefinitionId: 'wait', processDefinitionVersion: 1 },
    opened,
  });
  const migrated = step(
    v1,
    first.state,
    {
      type: 'migrate',
      plan: {
        targetIrSha256: 'v2',
        mappings: [
          { sourceElementId: 'oldMsg', targetElementId: 'newMsg' },
          { sourceElementId: 'oldSig', targetElementId: 'newSig' },
        ],
      },
      target: v2,
    },
    env,
  );
  await h.project({
    records: migrated.commands.filter((c) => c.type === 'project').flatMap((c) => c.records),
    context: { at: env.now, tenantId: '<default>', processDefinitionKey: '101', processDefinitionId: 'wait', processDefinitionVersion: 2, processDefinitionName: 'Wait v2' },
  });
  const msgSub = opened.find((s) => s.kind === 'message');
  const msgRow = await h.store.projections.get('messageSubscription', msgSub.id);
  assert.equal(msgRow.elementId, 'newMsg');
  assert.equal(msgRow.processDefinitionKey, '101');
  assert.equal(msgRow.processDefinitionVersion, 2);
  const sigTargets = await h.store.correlation.signalTargets('alarm', '<default>');
  assert.equal(sigTargets.subscriptions[0].elementId, 'newSig');
});

test('a subscription opened and closed in the same projection batch cancels out without draining buffered messages', async () => {
  const h = makeHarness();
  await h.router.publish({ name: 'paid', correlationKey: 'o-1', timeToLive: 60_000, variables: { early: 1 } });
  const s = sub('2095', '5095');
  const result = await h.project({
    records: [
      { processInstanceKey: '5095', sequence: 1, valueType: 'messageSubscription', intent: 'created', key: s.id },
      { processInstanceKey: '5095', sequence: 2, valueType: 'messageSubscription', intent: 'deleted', key: s.id },
    ],
    context: CONTEXT,
    opened: [s],
    closed: [s.id],
  });
  assert.deepEqual(result.drained, []);
  // The buffered message remains available for a real subsequent subscriber.
  const later = await open(h, sub('2097', '5097'), 1);
  assert.equal(later.drained.length, 1);
});

test('a retried signal excludes late subscribers', async () => {
  const h = makeHarness();
  const send = () => h.router.broadcastSignal({ signalName: 'alarm' }, 'retry');
  const first = await send();
  await open(h, sub('2070', '5070', { kind: 'signal', name: 'alarm', correlationKey: undefined }));
  assert.deepEqual(await send(), first);
  assert.deepEqual(
    h.calls.signals.map((s) => s.processInstanceKey),
    [],
  );
});

test('a repeating subscription delivers early messages in order', async () => {
  const h = makeHarness();
  for (const n of [1, 2]) await h.router.publish({ name: 'paid', correlationKey: 'o-1', timeToLive: 1000, variables: { n } });
  const result = await open(h, sub('2070', '5070', { interrupting: false }));
  await flush();
  assert.deepEqual([...result.drained.map((d) => d.message.variables.n), ...h.calls.deliveries.map((d) => d.variables.n)], [1, 2]);
});

test('a message start holds its definition and takes the shared clock', async () => {
  const h = makeHarness();
  await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] });
  const clock = await h.store.projections.setClock(123);
  await h.router.publish({ name: 'paid', correlationKey: 'o-1' });
  const { start } = h.calls.starts[0];
  await h.resources.deleteResource(start.definitionKey);
  assert.equal((await h.store.projections.get('processDefinition', start.definitionKey))?.state, 'DRAINING');
  assert.deepEqual(start.clock, clock);
});
