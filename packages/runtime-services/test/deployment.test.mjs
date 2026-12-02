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
