// The instance activities: allocateInstance, allocateKeys, prepareChild (every binding), broadcastSignal and
// publishMessage (a retried republish is idempotent).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, makeHarness } from './support.mjs';

async function deployed(h) {
  const v1 = (await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] })).deployments[0].processDefinition;
  const v2 = (await h.deployments.deploy({ resources: [fixture('order-v2.bpmn')] })).deployments[0].processDefinition;
  return { v1, v2 };
}

test('allocateInstance hands out a key block whose first key is the instance key, with the definition version', async () => {
  const h = makeHarness();
  const { v2 } = await deployed(h);
  const a = await h.instances.allocateInstance({ tenantId: '<default>', definitionKey: v2.processDefinitionKey });
  const b = await h.instances.allocateInstance({ definitionKey: v2.processDefinitionKey });
  assert.equal(a.processInstanceKey, a.keyBlock.start);
  assert.equal(a.processDefinitionVersion, 2);
  assert.equal(BigInt(a.keyBlock.end) - BigInt(a.keyBlock.start), 1000n);
  assert.ok(BigInt(b.keyBlock.start) >= BigInt(a.keyBlock.end), 'blocks never overlap');
  await assert.rejects(h.instances.allocateInstance({ definitionKey: '1' }), (e) => e.code === 'not-found');
});

test('allocateKeys refills the reducer with a fresh block', async () => {
  const h = makeHarness();
  const block = await h.instances.allocateKeys({ count: 50 });
  assert.equal(BigInt(block.end) - BigInt(block.start), 50n);
  const next = await h.instances.allocateKeys({});
  assert.equal(BigInt(next.end) - BigInt(next.start), 1000n);
});

test('prepareChild resolves latest, version, versionTag and deployment bindings', async () => {
  const h = makeHarness();
  const { v1, v2 } = await deployed(h);
  const child = (binding) => ({ childKey: '7', processInstanceKey: '1', elementInstanceKey: '2', elementId: 'call', bpmnProcessId: 'order', binding });
  const latest = await h.instances.prepareChild({ parentDefinitionKey: v1.processDefinitionKey, child: child({ mode: 'latest' }) });
  assert.equal(latest.definitionKey, v2.processDefinitionKey);
  assert.equal(latest.processDefinitionVersion, 2);
  assert.match(latest.irSha256, /^[0-9a-f]{64}$/);
  const pinned = await h.instances.prepareChild({ parentDefinitionKey: v2.processDefinitionKey, child: child({ mode: 'version', version: 1 }) });
  assert.equal(pinned.definitionKey, v1.processDefinitionKey);
  const sameDeployment = await h.instances.prepareChild({ parentDefinitionKey: v1.processDefinitionKey, child: child({ mode: 'deployment' }) });
  assert.equal(sameDeployment.definitionKey, v1.processDefinitionKey);
  const legacy = await h.instances.prepareChild({ parentDefinitionKey: v2.processDefinitionKey, child: { ...child(undefined), binding: 'version', version: 1 } });
  assert.equal(legacy.definitionKey, v1.processDefinitionKey);
  await assert.rejects(
    h.instances.prepareChild({ parentDefinitionKey: v2.processDefinitionKey, child: child({ mode: 'versionTag', versionTag: 'nope' }) }),
    (e) => e.code === 'not-found',
  );
  await assert.rejects(
    h.instances.prepareChild({ parentDefinitionKey: v2.processDefinitionKey, child: { ...child({ mode: 'latest' }), bpmnProcessId: undefined } }),
    (e) => e.code === 'invalid-argument',
  );
});

test('broadcastSignal and publishMessage carry an instance throw to the router', async () => {
  const h = makeHarness();
  await h.store.correlation.subscribe({
    id: '2000',
    kind: 'signal',
    name: 'alarm',
    processInstanceKey: '5000',
    elementInstanceKey: '2001',
    elementId: 'waitAlarm',
    interrupting: true,
    tenantId: '<default>',
    processDefinitionKey: '100',
    bpmnProcessId: 'wait',
  });
  await h.instances.broadcastSignal({ processInstanceKey: '9', payload: { name: 'alarm', variables: { level: 1 } } });
  assert.deepEqual(
    h.calls.signals.map((s) => [s.processInstanceKey, s.name, s.variables]),
    [['5000', 'alarm', { level: 1 }]],
  );
  await assert.rejects(h.instances.broadcastSignal({ processInstanceKey: '9', payload: {} }), (e) => e.code === 'invalid-argument');
  const publish = { processInstanceKey: '9', payload: { name: 'paid', correlationKey: 'o-1', variables: { ok: true }, timeToLive: 60_000, messageId: 'm-9' } };
  await h.instances.publishMessage(publish);
  // A retried activity republishes the same message id: the store reports a duplicate and the activity succeeds.
  await h.instances.publishMessage(publish);
  const drained = await h.store.correlation.subscribe({
    id: '2010',
    kind: 'message',
    name: 'paid',
    correlationKey: 'o-1',
    processInstanceKey: '5010',
    elementInstanceKey: '2011',
    elementId: 'waitPaid',
    interrupting: true,
    tenantId: '<default>',
    processDefinitionKey: '100',
    bpmnProcessId: 'wait',
  });
  assert.deepEqual(drained.variables, { ok: true });
});
