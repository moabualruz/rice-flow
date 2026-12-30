// Forms, generic resources and resource deletion.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, makeHarness } from './support.mjs';

const CONTEXT = (definitionKey, bpmnProcessId = 'approval') => ({
  at: '2026-01-01T00:00:00.000Z',
  tenantId: '<default>',
  processDefinitionKey: definitionKey,
  processDefinitionId: bpmnProcessId,
  processDefinitionVersion: 1,
});

const pick = (result, kind) => result.deployments.map((d) => d[kind]).filter(Boolean);

test('generic resources deploy, version and read back in the Camunda shape', async () => {
  const h = makeHarness();
  const first = await h.deployments.deploy({ resources: [fixture('invoice-bot.rpa')] });
  const [meta] = pick(first, 'resource');
  assert.deepEqual(Object.keys(meta), ['resourceId', 'resourceName', 'version', 'tenantId', 'resourceKey']);
  assert.equal(meta.resourceId, 'invoice-bot');
  assert.equal(meta.version, 1);
  const item = await h.resources.resource(meta.resourceKey);
  assert.deepEqual(Object.keys(item), ['resourceName', 'version', 'versionTag', 'resourceId', 'tenantId', 'resourceKey']);
  assert.equal(await h.resources.content(meta.resourceKey), fixture('invoice-bot.rpa').content);
  const same = pick(await h.deployments.deploy({ resources: [fixture('invoice-bot.rpa')] }), 'resource')[0];
  assert.equal(same.resourceKey, meta.resourceKey, 'unchanged content keeps its version and key');
  const changed = pick(await h.deployments.deploy({ resources: [{ name: 'invoice-bot.rpa', content: '{ "id": "invoice-bot", "script": "v2" }' }] }), 'resource')[0];
  assert.equal(changed.version, 2);
  const search = await h.store.projections.search('resource', { filter: { resourceId: 'invoice-bot' }, sort: [{ field: 'version', order: 'DESC' }] });
  assert.deepEqual(
    search.items.map((r) => r.version),
    [2, 1],
  );
  assert.ok(!('content' in search.items[0]), 'search rows never carry the content');
  await assert.rejects(h.deployments.deploy({ resources: [{ name: 'notes.txt', content: 'x' }] }), (e) => e.diagnostics.some((d) => d.code === 'deploy.unsupported-resource'));
});

test('resource search matches every deployment that includes the same key', async () => {
  const h = makeHarness();
  const resources = [fixture('invoice-bot.rpa')];
  const first = await h.deployments.deploy({ resources });
  const second = await h.deployments.deploy({ resources });
  await h.deployments.deploy({ resources: [{ ...resources[0], content: `${resources[0].content} ` }] });
  const keys = async (filter, tenantIds) => (await h.store.projections.search('resource', { filter }, { tenantIds })).items.map((item) => item.resourceKey);
  const key = first.deployments[0].resource.resourceKey;
  assert.deepEqual(await keys({ deploymentKey: first.deploymentKey }), [key]);
  assert.deepEqual(await keys({ deploymentKey: second.deploymentKey }), [key]);
  assert.deepEqual(await keys({ deploymentKey: { $in: [second.deploymentKey] } }), [key]);
  assert.deepEqual(await keys({ deploymentKey: second.deploymentKey, version: 2 }), []);
  assert.deepEqual(await keys({ deploymentKey: second.deploymentKey }, ['other']), []);
  assert.ok(!(await keys({ deploymentKey: { $neq: second.deploymentKey } })).includes(key));
  assert.deepEqual(await keys({ deploymentKey: { $eq: second.deploymentKey, $neq: first.deploymentKey } }), []);
});

test('a process links its start form; a user task resolves its form id to the deployed key', async () => {
  const h = makeHarness();
  const result = await h.deployments.deploy({ resources: [fixture('approval.bpmn'), fixture('approve.form')] });
  const process = pick(result, 'processDefinition')[0];
  const form = pick(result, 'form')[0];
  assert.equal((await h.store.projections.get('processDefinition', process.processDefinitionKey)).hasStartForm, true);
  const startForm = await h.resources.startForm(process.processDefinitionKey);
  assert.deepEqual(startForm, { tenantId: '<default>', formId: 'approve', schema: fixture('approve.form').content, version: 1, formKey: form.formKey });
  assert.deepEqual(await h.resources.form(form.formKey), startForm);
  await assert.rejects(h.resources.form('1'), (e) => e.code === 'not-found');

  const pik = '7000';
  await h.project({
    records: [
      { processInstanceKey: pik, sequence: 1, valueType: 'processInstance', intent: 'activated', key: pik, value: { bpmnProcessId: 'approval' } },
      {
        processInstanceKey: pik,
        sequence: 2,
        valueType: 'userTask',
        intent: 'created',
        key: '7001',
        elementId: 'decide',
        elementInstanceKey: '7002',
        value: { form: { kind: 'formId', value: 'approve', binding: { mode: 'deployment' } }, headers: {} },
      },
      { processInstanceKey: pik, sequence: 3, valueType: 'userTask', intent: 'created', key: '7003', elementId: 'decide', elementInstanceKey: '7004', value: { headers: {} } },
    ],
    context: CONTEXT(process.processDefinitionKey),
  });
  assert.equal((await h.store.projections.get('userTask', '7001')).formKey, form.formKey);
  assert.deepEqual(await h.resources.userTaskForm('7001'), startForm);
  assert.equal(await h.resources.userTaskForm('7003'), undefined, 'no form: the API answers 204');
  await assert.rejects(h.resources.userTaskForm('1'), (e) => e.code === 'not-found');
});

test('a process without a linked start form answers no form', async () => {
  const h = makeHarness();
  const process = pick(await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] }), 'processDefinition')[0];
  assert.equal(await h.resources.startForm(process.processDefinitionKey), undefined);
  await assert.rejects(h.resources.startForm('1'), (e) => e.code === 'not-found');
});

test('deleting forms, resources and decision requirements removes them', async () => {
  const h = makeHarness();
  const result = await h.deployments.deploy({ resources: [fixture('approve.form'), fixture('invoice-bot.rpa'), fixture('rules.dmn')] });
  const form = pick(result, 'form')[0];
  const resource = pick(result, 'resource')[0];
  const drg = pick(result, 'decisionRequirements')[0];
  const decision = pick(result, 'decisionDefinition')[0];
  assert.deepEqual(await h.resources.deleteResource(form.formKey), { resourceKey: form.formKey, batchOperation: null });
  await assert.rejects(h.resources.form(form.formKey), (e) => e.code === 'not-found');
  await h.resources.deleteResource(resource.resourceKey);
  await assert.rejects(h.resources.resource(resource.resourceKey), (e) => e.code === 'not-found');
  await h.resources.deleteResource(drg.decisionRequirementsKey);
  assert.equal(await h.store.projections.get('decisionDefinition', decision.decisionDefinitionKey), undefined);
  await assert.rejects(h.resources.deleteResource(drg.decisionRequirementsKey), (e) => e.code === 'not-found');
  await assert.rejects(h.resources.deleteResource(form.formKey, { deleteHistory: true }), (e) => e.code === 'unsupported');
});

test('deleting a decision requirements removes every decision definition, past one search page', async () => {
  const h = makeHarness();
  const decisions = Array.from(
    { length: 10_001 },
    (_, i) =>
      `<decision id="d${i}" name="D${i}"><decisionTable id="t${i}" hitPolicy="FIRST"><input id="i${i}" label="Amount"><inputExpression id="ie${i}" typeRef="number"><text>amount</text></inputExpression></input><output id="o${i}" name="result" typeRef="number" /><rule id="r${i}"><inputEntry id="ei${i}"><text>-</text></inputEntry><outputEntry id="eo${i}"><text>0</text></outputEntry></rule></decisionTable></decision>`,
  ).join('');
  const content = `<?xml version="1.0" encoding="UTF-8"?>\n<definitions xmlns="https://www.omg.org/spec/DMN/20230324/MODEL/" id="many" name="Many" namespace="http://example.org/rice-flow">${decisions}</definitions>`;
  const result = await h.deployments.deploy({ resources: [{ name: 'many.dmn', content }] });
  const drg = pick(result, 'decisionRequirements')[0];
  assert.ok(drg, 'the DMN resource produces a decision requirements');
  await h.resources.deleteResource(drg.decisionRequirementsKey);
  const remaining = await h.store.projections.search('decisionDefinition', { filter: { decisionRequirementsKey: drg.decisionRequirementsKey }, page: { limit: 10_000 } });
  assert.equal(remaining.items.length, 0, 'every decision definition is removed, not just one search page');
  await assert.rejects(h.resources.deleteResource(drg.decisionRequirementsKey), (e) => e.code === 'not-found');
});

test('a process definition drains while instances run, then goes; the previous version owns the start events again', async () => {
  const h = makeHarness();
  const v1 = pick(await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] }), 'processDefinition')[0];
  const v2 = pick(await h.deployments.deploy({ resources: [fixture('order-v2.bpmn')] }), 'processDefinition')[0];
  const pik = '8000';
  await h.project({
    records: [{ processInstanceKey: pik, sequence: 1, valueType: 'processInstance', intent: 'activated', key: pik, value: { bpmnProcessId: 'order' } }],
    context: { ...CONTEXT(v2.processDefinitionKey, 'order'), processDefinitionVersion: 2 },
  });
  await h.resources.deleteResource(v2.processDefinitionKey);
  assert.equal((await h.store.projections.get('processDefinition', v2.processDefinitionKey)).state, 'DRAINING');
  assert.deepEqual(
    [...h.calls.schedules.values()].map((s) => [s.startEvent, s.definitionKey]),
    [['nightly', v1.processDefinitionKey]],
    'the timer start of version 1 is back',
  );
  await h.router.publish({ name: 'paid', correlationKey: 'o-1' });
  assert.equal(h.calls.starts.at(-1).start.definitionKey, v1.processDefinitionKey, 'message starts go to version 1');
  assert.deepEqual(
    await h.resources.deleteResource(v2.processDefinitionKey),
    { resourceKey: v2.processDefinitionKey, batchOperation: null },
    'a repeated deletion of a draining definition is accepted',
  );
  await h.project({
    records: [{ processInstanceKey: pik, sequence: 2, valueType: 'processInstance', intent: 'completed', key: pik }],
    context: { ...CONTEXT(v2.processDefinitionKey, 'order'), processDefinitionVersion: 2 },
  });
  assert.equal(await h.store.projections.get('processDefinition', v2.processDefinitionKey), undefined, 'the last instance ended: the definition is gone');
  const started = h.calls.starts.at(-1).start.keyBlock.start;
  await h.project({
    records: ['activated', 'completed'].map((intent, i) => ({ processInstanceKey: started, key: started, valueType: 'processInstance', intent, sequence: i + 1 })),
    context: CONTEXT(v1.processDefinitionKey, 'order'),
  });
  await h.resources.deleteResource(v1.processDefinitionKey);
  assert.equal(await h.store.projections.get('processDefinition', v1.processDefinitionKey), undefined, 'no instance runs: removed at once');
  assert.equal(h.calls.schedules.size, 0);
});

const running = (h, key, records) =>
  h.project({
    records: records.map(([sequence, intent]) => ({
      processInstanceKey: '8100',
      sequence,
      valueType: 'processInstance',
      intent,
      key: '8100',
      ...(intent === 'activated' ? { value: { bpmnProcessId: 'order' } } : {}),
    })),
    context: CONTEXT(key, 'order'),
  });

test('a definition stays while its only instance is suspended', async () => {
  const h = makeHarness();
  const v1 = pick(await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] }), 'processDefinition')[0];
  await running(h, v1.processDefinitionKey, [
    [1, 'activated'],
    [2, 'suspended'],
  ]);
  await h.resources.deleteResource(v1.processDefinitionKey);
  assert.equal((await h.store.projections.get('processDefinition', v1.processDefinitionKey))?.state, 'DRAINING');
  await running(h, v1.processDefinitionKey, [
    [3, 'resumed'],
    [4, 'completed'],
  ]);
  assert.equal(await h.store.projections.get('processDefinition', v1.processDefinitionKey), undefined);
});

test('content deployed again while its version is being deleted is a new version that stays', async () => {
  const h = makeHarness();
  const v1 = pick(await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] }), 'processDefinition')[0];
  await running(h, v1.processDefinitionKey, [[1, 'activated']]);
  await h.resources.deleteResource(v1.processDefinitionKey);
  const again = pick(await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] }), 'processDefinition')[0];
  assert.equal(again.processDefinitionVersion, 2);
  await running(h, v1.processDefinitionKey, [[2, 'completed']]);
  assert.equal((await h.store.projections.get('processDefinition', again.processDefinitionKey))?.state, 'ACTIVE');
});

test('an allocated timer start keeps its definition until projection', async () => {
  const h = makeHarness();
  const { processDefinitionKey: definitionKey } = pick(await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] }), 'processDefinition')[0];
  const { processInstanceKey: key } = await h.instances.allocateInstance({ definitionKey });
  await h.resources.deleteResource(definitionKey);
  assert.equal((await h.store.projections.get('processDefinition', definitionKey))?.state, 'DRAINING');
  await h.project({
    records: ['activated', 'completed'].map((intent, i) => ({ processInstanceKey: key, key, valueType: 'processInstance', intent, sequence: i + 1 })),
    context: CONTEXT(definitionKey, 'order'),
  });
  assert.equal(await h.store.projections.get('processDefinition', definitionKey), undefined);
});

test('a timer cannot allocate a draining definition', async () => {
  const h = makeHarness();
  const { processDefinitionKey: definitionKey } = pick(await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] }), 'processDefinition')[0];
  await running(h, definitionKey, [[1, 'activated']]);
  await h.resources.deleteResource(definitionKey);
  await assert.rejects(h.instances.allocateInstance({ definitionKey }), (e) => e.code === 'invalid-state');
});

test('repeating deletion reconciles a drain after a missed completion', async () => {
  const h = makeHarness();
  const { processDefinitionKey: key } = pick(await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] }), 'processDefinition')[0];
  await running(h, key, [[1, 'activated']]);
  await h.resources.deleteResource(key);
  await h.store.projections.apply([{ processInstanceKey: '8100', key: '8100', valueType: 'processInstance', intent: 'completed', sequence: 2 }], CONTEXT(key, 'order'));
  await h.resources.deleteResource(key);
  assert.equal(Boolean(await h.store.projections.get('processDefinition', key)), false);
});
