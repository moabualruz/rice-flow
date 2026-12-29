// The instance activities: allocateInstance, allocateKeys, prepareChild (every binding), broadcastSignal and
// publishMessage (a retried republish is idempotent).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveFormKey } from '../src/forms.ts';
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

test('retried throws reuse their operation id: one message, one signal key, the same started instances', async () => {
  const h = makeHarness();
  await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] });
  const throwMessage = { processInstanceKey: '9', payload: { name: 'paid', correlationKey: 'o-7', variables: {} } };
  await h.instances.publishMessage(throwMessage, 'wf/run/3');
  await h.instances.publishMessage(throwMessage, 'wf/run/3');
  assert.equal(h.calls.starts.length, 1, 'the retry started no second instance');
  const subscription = {
    id: '2100',
    kind: 'signal',
    name: 'alarm',
    processInstanceKey: '5100',
    elementInstanceKey: '2101',
    elementId: 'waitAlarm',
    interrupting: true,
    tenantId: '<default>',
    processDefinitionKey: '100',
    bpmnProcessId: 'wait',
  };
  await h.store.correlation.subscribe(subscription);
  await h.instances.broadcastSignal({ processInstanceKey: '9', payload: { name: 'alarm', variables: {} } }, 'wf/run/4');
  await h.instances.broadcastSignal({ processInstanceKey: '9', payload: { name: 'alarm', variables: {} } }, 'wf/run/4');
  const inputs = h.calls.signals.map((s) => s.inputId);
  assert.equal(inputs.length, 2);
  assert.equal(inputs[0], inputs[1], 'the instance dedupes the retried signal by its input id');
});

test('a retried decision evaluation reuses its evaluation key and rows', async () => {
  const evaluator = {
    async evaluate({ decisionId }) {
      return { output: { ok: true }, decisions: [{ id: decisionId, name: 'Discount', type: 'DECISION_TABLE', result: { ok: true }, matchedRules: [], inputs: [] }] };
    },
  };
  const h = makeHarness({ evaluator });
  await h.deployments.deploy({ resources: [fixture('rules.dmn')] });
  const input = { requestId: 'r-1', tenantId: '<default>', decisionId: 'discount', variables: {}, now: '2026-01-01T00:00:00.000Z', processInstanceKey: '9000' };
  const a = await h.decide(input);
  const b = await h.decide(input);
  assert.equal(a.decisionEvaluationKey, b.decisionEvaluationKey);
  const rows = await h.store.projections.search('decisionInstance', {});
  assert.equal(rows.items.length, 1);
});

test('a retried message throw without a correlation key publishes once', async () => {
  const h = makeHarness();
  await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] });
  const throwMessage = { processInstanceKey: '9', payload: { name: 'paid', variables: {} } };
  await h.instances.publishMessage(throwMessage, 'wf/run/5');
  await h.instances.publishMessage(throwMessage, 'wf/run/5');
  assert.equal(h.calls.starts.length, 1, 'the retry started no second instance');
  await h.instances.publishMessage(throwMessage, 'wf/run/6');
  assert.equal(h.calls.starts.length, 2, 'the next throw is a message of its own');
});

test('a call activity starts no definition that is being deleted', async () => {
  const h = makeHarness();
  const { v1, v2 } = await deployed(h);
  const draining = await h.store.projections.get('processDefinition', v2.processDefinitionKey);
  await h.store.projections.write([{ entity: 'processDefinition', row: { ...draining, state: 'DRAINING' } }]);
  const child = (binding) => ({ childKey: '7', processInstanceKey: '1', elementInstanceKey: '2', elementId: 'call', bpmnProcessId: 'order', binding });
  const latest = await h.instances.prepareChild({ parentDefinitionKey: v1.processDefinitionKey, child: child({ mode: 'latest' }) });
  assert.equal(latest.definitionKey, v1.processDefinitionKey);
  await assert.rejects(h.instances.prepareChild({ parentDefinitionKey: v1.processDefinitionKey, child: child({ mode: 'version', version: 2 }) }), (e) => e.code === 'not-found');
});

/** The store with pages of one row, whatever the caller asks for. */
function onePerPage(t, projections) {
  const search = projections.search.bind(projections);
  t.mock.method(projections, 'search', (entity, query, options) => search(entity, { ...query, page: { ...query.page, limit: 1 } }, options));
}

test('a deployment binding finds an old version behind the first page', async (t) => {
  const h = makeHarness();
  const { v1 } = await deployed(h);
  onePerPage(t, h.store.projections);
  const child = { childKey: '7', processInstanceKey: '1', elementInstanceKey: '2', elementId: 'call', bpmnProcessId: 'order', binding: { mode: 'deployment' } };
  const prepared = await h.instances.prepareChild({ parentDefinitionKey: v1.processDefinitionKey, child });
  assert.equal(prepared.definitionKey, v1.processDefinitionKey);
});

test('a form bound to a deployment is found behind the first page', async (t) => {
  const h = makeHarness();
  const form = (key, version) => ({
    entity: 'form',
    row: { formKey: key, formId: 'f', version, tenantId: '<default>', deploymentKey: String(version), schema: '{}', resourceName: 'f.form' },
  });
  await h.store.projections.write([form('11', 1), form('12', 2)]);
  onePerPage(t, h.store.projections);
  const ref = { kind: 'formId', value: 'f', binding: { mode: 'deployment' } };
  assert.equal(await resolveFormKey(h.store, ref, '<default>', '1'), '11');
});

test('deployment bindings keep reused form, child and decision keys after newer versions arrive', async () => {
  const evaluator = {
    async evaluate({ decisionRequirementsXml }) {
      return { output: decisionRequirementsXml, decisions: [] };
    },
  };
  const h = makeHarness({ evaluator });
  const rules = fixture('rules.dmn');
  const form = fixture('approve.form');
  const resources = [fixture('order-v1.bpmn'), rules, form];
  const first = await h.deployments.deploy({ resources });
  const parent = await h.deployments.deploy({ resources: [fixture('approval.bpmn'), ...resources] });
  const processDefinitionKey = parent.deployments[0].processDefinition.processDefinitionKey;
  await h.deployments.deploy({
    resources: [fixture('order-v2.bpmn'), { ...rules, content: rules.content.replace('0.1', '0.2') }, { ...form, content: `${form.content} ` }],
  });

  const binding = { mode: 'deployment' };
  const ref = { kind: 'formId', value: 'approve', binding };
  assert.equal(await resolveFormKey(h.store, ref, parent.tenantId, parent.deploymentKey), first.deployments[3].form.formKey);
  assert.equal(await resolveFormKey(h.store, ref, 'other', parent.deploymentKey), undefined);
  const child = await h.instances.prepareChild({ parentDefinitionKey: processDefinitionKey, child: { bpmnProcessId: 'order', binding } });
  assert.equal(child.definitionKey, first.deployments[0].processDefinition.processDefinitionKey);
  const request = { requestId: 'r', tenantId: parent.tenantId, decisionId: 'discount', variables: {}, now: '2026-01-01T00:00:00.000Z', processDefinitionKey, binding };
  assert.equal((await h.decide(request)).output, rules.content);
  const separate = await h.deployments.deploy({ resources: [fixture('wait-for-go.bpmn')] });
  const separateKey = separate.deployments[0].processDefinition.processDefinitionKey;
  await assert.rejects(h.decide({ ...request, processDefinitionKey: separateKey }), (e) => e.code === 'not-found');
});

test('a timer allocation carries the shared reset revision', async () => {
  const h = makeHarness();
  const { v2 } = await deployed(h);
  await h.store.projections.setClock(123);
  const reset = await h.store.projections.setClock(null);
  const allocation = await h.instances.allocateInstance({ definitionKey: v2.processDefinitionKey });
  assert.deepEqual(allocation.clock, reset);
});

test('a retried child start uses its reserved definition after deployment', async () => {
  const h = makeHarness();
  const parent = (await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] })).deployments[0].processDefinition;
  const prepare = () => h.instances.prepareChild({ parentDefinitionKey: parent.processDefinitionKey, child: { bpmnProcessId: 'order' } }, 'child-1');
  const first = await prepare();
  await h.deployments.deploy({ resources: [fixture('order-v2.bpmn')] });
  await h.resources.deleteResource(parent.processDefinitionKey);
  assert.deepEqual(await prepare(), first);
});

test('the timer launcher stops retrying a refused start', async (t) => {
  const { Context } = await import('@temporalio/activity');
  const { createRuntimeActivities } = await import('../src/temporal.ts');
  t.mock.method(Context, 'current', () => ({ info: { activityId: 'timer' } }));
  const h = makeHarness();
  const { v2 } = await deployed(h);
  const input = { definitionKey: v2.processDefinitionKey };
  await h.instances.allocateInstance(input);
  await h.resources.deleteResource(input.definitionKey);
  await assert.rejects(createRuntimeActivities(h)['rf.allocateInstance'](input), (e) => e.nonRetryable === true);
});
