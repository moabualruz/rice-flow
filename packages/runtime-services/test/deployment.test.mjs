// Deployment acceptance: versioning, Camunda response shape, start subscriptions and timer start Schedules replaced on
// redeploy, loadDefinition hash check, the decision activity.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DeploymentError } from '../src/deployment.ts';
import { fixture, makeHarness } from './support.mjs';

test('a deployment compiles, versions and stores every resource and answers in the Camunda shape', async () => {
  const h = makeHarness();
  const result = await h.deployments.deploy({ resources: [fixture('order-v1.bpmn'), fixture('rules.dmn'), fixture('approve.form')] });
  assert.deepEqual(Object.keys(result), ['deploymentKey', 'tenantId', 'deployments']);
  assert.equal(result.tenantId, '<default>');
  const kinds = result.deployments.map((d) => Object.entries(d).find(([, v]) => v !== null)?.[0]);
  assert.deepEqual(kinds, ['processDefinition', 'decisionDefinition', 'decisionRequirements', 'form']);
  for (const d of result.deployments) assert.deepEqual(Object.keys(d), ['processDefinition', 'decisionDefinition', 'decisionRequirements', 'form', 'resource']);
  const process = result.deployments[0].processDefinition;
  assert.deepEqual(process, {
    processDefinitionId: 'order',
    processDefinitionVersion: 1,
    resourceName: 'order-v1.bpmn',
    tenantId: '<default>',
    processDefinitionKey: process.processDefinitionKey,
  });
  const row = await h.store.projections.get('processDefinition', process.processDefinitionKey);
  assert.equal(row.name, 'Order');
  assert.equal(row.ir.bpmnProcessId, 'order');
  const ir = await h.deployments.loadDefinition(process.processDefinitionKey, row.irSha256);
  assert.equal(ir.sha256, row.irSha256);
  await assert.rejects(h.deployments.loadDefinition(process.processDefinitionKey, 'f'.repeat(64)), (e) => e.code === 'conflict');
  const search = await h.store.projections.search('processDefinition', {});
  assert.ok(!('ir' in search.items[0]) && !('xml' in search.items[0]), 'search rows never carry the IR or XML');
  assert.equal(result.deployments[1].decisionDefinition.decisionDefinitionId, 'discount');
  assert.equal(result.deployments[3].form.formId, 'approve');
});

test('redeploying unchanged content keeps the version; changed content is the next version', async () => {
  const h = makeHarness();
  const v1 = (await h.deployments.deploy({ resources: [fixture('order-v1.bpmn'), fixture('rules.dmn')] })).deployments;
  const again = (await h.deployments.deploy({ resources: [fixture('order-v1.bpmn'), fixture('rules.dmn')] })).deployments;
  assert.equal(again[0].processDefinition.processDefinitionKey, v1[0].processDefinition.processDefinitionKey);
  assert.equal(again[0].processDefinition.processDefinitionVersion, 1);
  assert.equal(again[1].decisionDefinition.decisionDefinitionKey, v1[1].decisionDefinition.decisionDefinitionKey);
  const v2 = (await h.deployments.deploy({ resources: [{ ...fixture('order-v2.bpmn'), name: 'order-v1.bpmn' }] })).deployments;
  assert.equal(v2[0].processDefinition.processDefinitionVersion, 2);
  assert.notEqual(v2[0].processDefinition.processDefinitionKey, v1[0].processDefinition.processDefinitionKey);
  const latest = await h.store.projections.search('processDefinition', { filter: { isLatestVersion: true } });
  assert.deepEqual(
    latest.items.map((p) => p.version),
    [2],
  );
});

test('timer start Schedules and message start subscriptions are replaced on redeploy', async () => {
  const h = makeHarness();
  const v1 = (await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] })).deployments[0].processDefinition;
  assert.deepEqual(
    [...h.calls.schedules.values()].map((s) => [s.startEvent, s.definitionKey, s.timer]),
    [['nightly', v1.processDefinitionKey, { timeCycle: 'R/2026-01-01T00:00:00Z/P1D' }]],
  );
  assert.equal([...h.calls.schedules.values()][0].processDefinitionVersion, 1);
  const v2 = (await h.deployments.deploy({ resources: [fixture('order-v2.bpmn')] })).deployments[0].processDefinition;
  assert.deepEqual(
    [...h.calls.schedules.values()].map((s) => [s.startEvent, s.definitionKey, s.timer]),
    [['hourly', v2.processDefinitionKey, { timeCycle: 'R/2026-01-01T00:00:00Z/PT1H' }]],
  );
  assert.equal([...h.calls.schedules.values()][0].processDefinitionVersion, 2);
  assert.deepEqual(h.calls.scheduleOps.slice(1), [
    ['remove', 'order', 'nightly'],
    ['upsert', 'order', 'hourly', v2.processDefinitionKey],
  ]);
  const before = [...h.calls.schedules.values()];
  const subsBefore = await h.store.projections.search('messageSubscription', { sort: [{ field: 'messageSubscriptionKey' }] });
  await h.deployments.deploy({ resources: [fixture('order-v2.bpmn')] });
  assert.deepEqual([...h.calls.schedules.values()], before, 'an unchanged redeploy reconciles to the same Schedule');
  const subsAfter = await h.store.projections.search('messageSubscription', { sort: [{ field: 'messageSubscriptionKey' }] });
  assert.deepEqual(
    subsAfter.items.map((s) => [s.messageSubscriptionKey, s.messageSubscriptionState]),
    subsBefore.items.map((s) => [s.messageSubscriptionKey, s.messageSubscriptionState]),
    'stable subscription keys: an identical redeploy changes no start subscription',
  );
  await h.router.publish({ name: 'paid', correlationKey: 'o-1' });
  assert.equal(h.calls.starts.at(-1).start.definitionKey, v2.processDefinitionKey, 'message starts go to the latest version');
  const subs = await h.store.projections.search('messageSubscription', { filter: { messageSubscriptionType: 'START_EVENT' }, sort: [{ field: 'messageSubscriptionKey' }] });
  assert.deepEqual(
    subs.items.map((s) => [s.processDefinitionKey, s.messageSubscriptionState]),
    [
      [v1.processDefinitionKey, 'DELETED'],
      [v2.processDefinitionKey, 'CREATED'],
    ],
  );
});

test('a deployment is all or nothing and reports every problem', async () => {
  const h = makeHarness();
  await assert.rejects(
    h.deployments.deploy({
      resources: [fixture('order-v1.bpmn'), { name: 'broken.bpmn', content: '<nope' }, { name: 'x.txt', content: 'x' }, { name: 'bad.form', content: '{}' }],
    }),
    (e) => e instanceof DeploymentError && ['broken.bpmn', 'x.txt', 'bad.form'].every((r) => e.diagnostics.some((d) => d.resource === r)),
  );
  assert.equal((await h.store.projections.search('processDefinition', {})).items.length, 0);
  assert.equal(h.calls.schedules.size, 0);
});

test('the decision activity evaluates the latest decision and records decision instances', async () => {
  const evaluator = {
    async evaluate({ decisionId, input }) {
      const discount = input.amount > 100 ? 0.1 : 0;
      return {
        output: { discount },
        decisions: [
          {
            id: decisionId,
            name: 'Discount',
            type: 'DECISION_TABLE',
            result: { discount },
            matchedRules: [{ ruleId: discount ? 'r1' : 'r2', ruleIndex: discount ? 1 : 2 }],
            inputs: [{ inputId: 'i1', inputName: 'Amount', inputValue: input.amount }],
          },
        ],
      };
    },
  };
  const h = makeHarness({ evaluator });
  await h.deployments.deploy({ resources: [fixture('rules.dmn')] });
  const result = await h.decide({
    requestId: 'r',
    tenantId: '<default>',
    decisionId: 'discount',
    variables: { amount: 150 },
    now: '2026-01-01T00:00:00.000Z',
    processInstanceKey: '9000',
  });
  assert.deepEqual(result.output, { discount: 0.1 });
  const rows = await h.store.projections.search('decisionInstance', { filter: { decisionEvaluationKey: result.decisionEvaluationKey } });
  assert.equal(rows.items.length, 1);
  assert.equal(rows.items[0].result, '{"discount":0.1}');
  assert.equal(rows.items[0].state, 'EVALUATED');
  assert.equal(rows.items[0].decisionEvaluationInstanceKey, `${result.decisionEvaluationKey}-1`);
  const none = makeHarness();
  await assert.rejects(
    none.decide({ requestId: 'r', tenantId: '<default>', decisionId: 'discount', variables: {}, now: '2026-01-01T00:00:00.000Z' }),
    (e) => e.code === 'unavailable',
  );
});

test('a concurrent deployment of the same process gets the next version, never a duplicate', async () => {
  const h = makeHarness();
  const latestVersion = h.store.projections.latestVersion.bind(h.store.projections);
  let stale = true;
  // The first versioning attempt reads before the other deployment commits.
  h.store.projections.latestVersion = async (...args) => {
    if (!stale) return latestVersion(...args);
    stale = false;
    return undefined;
  };
  await h.store.projections.write([
    {
      entity: 'processDefinition',
      row: {
        name: 'Order',
        resourceName: 'other.bpmn',
        version: 1,
        versionTag: null,
        processDefinitionId: 'order',
        tenantId: '<default>',
        processDefinitionKey: '77',
        hasStartForm: false,
        state: 'ACTIVE',
        irSha256: '0'.repeat(64),
      },
    },
  ]);
  const deployed = (await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] })).deployments[0].processDefinition;
  assert.equal(deployed.processDefinitionVersion, 2);
  assert.notEqual(deployed.processDefinitionKey, '77');
});

test('per-deployment terminateEndEvent option versions the definition and flows through definition metadata', async () => {
  const h = makeHarness();
  const complete = (await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] })).deployments[0].processDefinition;
  const term1 = (await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')], options: { terminateEndEvent: 'terminate' } })).deployments[0].processDefinition;
  const term2 = (await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')], options: { terminateEndEvent: 'terminate' } })).deployments[0].processDefinition;
  assert.equal(term1.processDefinitionVersion, 2);
  assert.notEqual(term1.processDefinitionKey, complete.processDefinitionKey);
  assert.equal(term2.processDefinitionVersion, 2);
  assert.equal(term2.processDefinitionKey, term1.processDefinitionKey);
  assert.deepEqual((await h.deployments.definition(term1.processDefinitionKey))?.options, { terminateEndEvent: 'terminate' });
  assert.equal((await h.deployments.definition(complete.processDefinitionKey))?.options, undefined);
});

test('Camunda 7 BPMN models ingest and compile through createBpmnCompiler', async () => {
  const h = makeHarness();
  const c7 = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:camunda="http://camunda.org/schema/1.0/bpmn" id="defs-c7" targetNamespace="https://rice-flow.invalid/test">
  <bpmn:process id="c7-proc" name="C7 Process" isExecutable="true">
    <bpmn:startEvent id="start"><bpmn:outgoing>f1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:serviceTask id="ext" name="External" camunda:type="external" camunda:topic="c7-topic">
      <bpmn:extensionElements><camunda:inputOutput><camunda:inputParameter name="total">\${amount * 2}</camunda:inputParameter></camunda:inputOutput></bpmn:extensionElements>
      <bpmn:incoming>f1</bpmn:incoming><bpmn:outgoing>f2</bpmn:outgoing>
    </bpmn:serviceTask>
    <bpmn:endEvent id="end"><bpmn:incoming>f2</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="ext" />
    <bpmn:sequenceFlow id="f2" sourceRef="ext" targetRef="end" />
  </bpmn:process>
</bpmn:definitions>`;
  const result = await h.deployments.deploy({ resources: [{ name: 'c7.bpmn', content: c7 }] });
  assert.equal(result.deployments[0].processDefinition.processDefinitionId, 'c7-proc');
});

test('createDmnDecisionEvaluator evaluates deployed DMN tables including request variables', async () => {
  const { createDmnDecisionEvaluator } = await import('../src/decision.ts');
  const h = makeHarness({ evaluator: createDmnDecisionEvaluator() });
  const dmnXml = `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="https://www.omg.org/spec/DMN/20191111/MODEL/" id="defs-dmn" name="Discount" namespace="https://rice-flow.invalid/dmn">
  <decision id="disc" name="Discount Table">
    <decisionTable id="dt" hitPolicy="UNIQUE">
      <input id="in1" label="amount"><inputExpression id="ie1" typeRef="number"><text>amount</text></inputExpression></input>
      <output id="out1" name="rate" typeRef="number" />
      <rule id="r1"><inputEntry id="ie-r1"><text>&gt;= 100</text></inputEntry><outputEntry id="oe-r1"><text>0.15</text></outputEntry></rule>
      <rule id="r2"><inputEntry id="ie-r2"><text>&lt; 100</text></inputEntry><outputEntry id="oe-r2"><text>0</text></outputEntry></rule>
    </decisionTable>
  </decision>
</definitions>`;
  await h.deployments.deploy({ resources: [{ name: 'disc.dmn', content: dmnXml }] });
  const res = await h.decide({ requestId: 'req-dmn', tenantId: '<default>', decisionId: 'disc', variables: { amount: 150 }, now: '2026-12-02T00:00:00.000Z' });
  assert.equal(res.output, 0.15);
  const instances = await h.store.projections.search('decisionInstance', { filter: { decisionEvaluationKey: res.decisionEvaluationKey } });
  assert.equal(instances.items.length, 1);
  const full = await h.store.projections.get('decisionInstance', String(instances.items[0].decisionEvaluationInstanceKey));
  assert.equal(full.matchedRules[0].ruleId, 'r1');
  assert.equal(full.matchedRules[0].ruleIndex, 1);
});

test('reversed registration after two commits leaves starts on the latest active version', async () => {
  const h = makeHarness();
  const { write } = h.store.projections;
  let latest;
  h.store.projections.write = async (...args) => {
    await write(...args);
    h.store.projections.write = write;
    latest = (await h.deployments.deploy({ resources: [fixture('order-v2.bpmn')] })).deployments[0].processDefinition;
  };
  await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] });
  await h.router.publish({ name: 'paid', correlationKey: 'o-1' });
  assert.deepEqual(
    [h.calls.starts.at(-1).start.definitionKey, ...[...h.calls.schedules.values()].map((s) => s.definitionKey)],
    [latest.processDefinitionKey, latest.processDefinitionKey],
  );
});

test('unsupported timer is rejected before any deployment or start changes', async () => {
  const h = makeHarness();
  await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] });
  const invalid = fixture('order-v2.bpmn');
  invalid.content = invalid.content.replace('R/2026-01-01T00:00:00Z/PT1H', 'R/P5M');
  await assert.rejects(
    h.deployments.deploy({ resources: [invalid] }),
    (error) => error instanceof DeploymentError && error.diagnostics.some((d) => d.code === 'deploy.timer-start' && d.element === 'hourly' && /divide the year/.test(d.message)),
  );
  assert.equal((await h.store.projections.latestVersion('processDefinition', 'order', '<default>')).version, 1);
  assert.equal(h.calls.scheduleOps.length, 1);
});

test('a failed registration stays pending for recovery after commit', async () => {
  const h = makeHarness();
  const { set } = h.calls.schedules;
  h.calls.schedules.set = () => {
    throw new Error('unavailable');
  };
  await assert.rejects(h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] }), /unavailable/);
  h.calls.schedules.set = set;
  await h.deployments.retryPendingStarts();
  assert.equal(h.calls.schedules.size, 1);
  await h.deployments.retryPendingStarts();
  assert.equal(h.calls.scheduleOps.length, 2);
});

test('an expired registration cannot overwrite a newer subscription after reading the old definition', async () => {
  const h = makeHarness();
  const { replaceStartSubscriptions } = h.store.correlation;
  let latest;
  h.store.correlation.replaceStartSubscriptions = async (...args) => {
    h.store.correlation.replaceStartSubscriptions = replaceStartSubscriptions;
    h.clock.advance(31_000);
    latest = (await h.deployments.deploy({ resources: [fixture('order-v2.bpmn')] })).deployments[0].processDefinition;
    await replaceStartSubscriptions(...args);
  };
  await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] });
  await h.router.publish({ name: 'paid', correlationKey: 'o-1' });
  assert.equal(h.calls.starts[0].start.definitionKey, latest.processDefinitionKey);
  assert.deepEqual(
    [...h.calls.schedules.values()].map((s) => s.definitionKey),
    [latest.processDefinitionKey],
  );
});

test('a lagging schedule list cannot hide a previous timer on redeployment', async () => {
  const h = makeHarness();
  await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] });
  const schedules = h.calls.schedules;
  const { values } = schedules;
  schedules.values = () => [][Symbol.iterator]();
  await h.deployments.deploy({ resources: [fixture('order-v2.bpmn')] });
  schedules.values = values;
  assert.deepEqual(
    [...schedules.values()].map((s) => s.startEvent),
    ['hourly'],
  );
});

test('a timer that an older deployment installs late cannot start and does not stay', async (t) => {
  const { Context } = await import('@temporalio/activity');
  const { createRuntimeActivities } = await import('../src/temporal.ts');
  t.mock.method(Context, 'current', () => ({ info: { activityId: 'late' } }));
  const h = makeHarness();
  let allocation;
  const { upsert, list } = h.schedules;
  h.schedules.list = async () => [];
  h.schedules.upsert = async (late) => {
    h.schedules.upsert = upsert;
    h.clock.advance(31_000);
    await h.deployments.deploy({ resources: [fixture('order-v2.bpmn')] });
    await upsert(late);
    allocation = createRuntimeActivities(h)['rf.allocateInstance'](late);
    await allocation.catch(() => undefined);
  };
  await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] });
  await assert.rejects(allocation, { type: 'StartRefused', nonRetryable: true });
  h.schedules.list = list;
  assert.deepEqual(
    [...h.calls.schedules.values()].map((s) => s.startEvent),
    ['hourly'],
  );
});

for (const [name, id, change] of [
  ['approve.form', 'approve', (text) => text.replace('[]', '[{"type":"text"}]')],
  ['invoice-bot.rpa', 'invoice-bot', (text) => text.replace('Invoice bot', 'New bot')],
  ['rules.dmn', 'discount', (text) => text.replace('id="pricing"', 'id="other"')],
  ['rules.dmn', 'pricing', (text) => text.replace('id="discount"', 'id="other"')],
]) {
  test(`duplicate id ${id} names both files before the deployment allocates keys`, async (t) => {
    const h = makeHarness();
    const allocate = t.mock.method(h.store.projections, 'allocateKeys');
    const first = fixture(name);
    const other = { name: `other-${name}`, content: change(first.content) };
    await assert.rejects(
      h.deployments.deploy({ resources: [first, other] }),
      (error) => error instanceof DeploymentError && error.diagnostics.some((d) => d.resource === other.name && d.message.includes(name) && d.message.includes(id)),
    );
    assert.equal(allocate.mock.callCount(), 0);
  });
}
