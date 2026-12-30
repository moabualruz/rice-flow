// Statistics over projected instances, incidents, subscriptions and job events.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, makeHarness } from './support.mjs';

const CTX = (definitionKey, version = 1) => ({
  at: '2026-01-01T00:00:00.000Z',
  tenantId: '<default>',
  processDefinitionKey: definitionKey,
  processDefinitionId: 'order',
  processDefinitionVersion: version,
});
const rec = (pik, sequence, valueType, intent, key, extra = {}) => ({ processInstanceKey: pik, sequence, valueType, intent, key, ...extra });
const element = (pik, seq, key, elementId, type, intent = 'activated') =>
  rec(pik, seq, 'elementInstance', intent, key, { elementId, scopeKey: pik, value: { bpmnElementType: type, role: type === 'process' ? 'process' : 'activity' } });

async function twoInstances(h) {
  const v1 = (await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] })).deployments[0].processDefinition;
  const v2 = (await h.deployments.deploy({ resources: [fixture('order-v2.bpmn')] })).deployments[0].processDefinition;
  // Instance 1 on v1: waiting at pay with an incident. Instance 2 on v2: pay completed, done ended.
  await h.project({
    records: [
      rec('9001', 1, 'processInstance', 'activated', '9001', { value: { bpmnProcessId: 'order' } }),
      element('9001', 2, '9002', 'order', 'process'),
      element('9001', 3, '9003', 'pay', 'serviceTask'),
      rec('9001', 4, 'incident', 'created', '9004', { elementId: 'pay', elementInstanceKey: '9003', value: { errorType: 'JOB_NO_RETRIES', errorMessage: 'card declined' } }),
    ],
    context: CTX(v1.processDefinitionKey),
  });
  await h.project({
    records: [
      rec('9101', 1, 'processInstance', 'activated', '9101', { value: { bpmnProcessId: 'order' } }),
      element('9101', 2, '9102', 'order', 'process'),
      element('9101', 3, '9103', 'pay', 'serviceTask'),
      element('9101', 4, '9103', 'pay', 'serviceTask', 'completed'),
      element('9101', 5, '9104', 'wait', 'intermediateCatch'),
    ],
    context: CTX(v2.processDefinitionKey, 2),
  });
  return { v1, v2 };
}

test('element and wait state statistics per definition and per instance', async () => {
  const h = makeHarness();
  const { v1 } = await twoInstances(h);
  assert.deepEqual((await h.statistics.processDefinitionElements(v1.processDefinitionKey, {})).items, [{ elementId: 'pay', active: 0, canceled: 0, incidents: 1, completed: 0 }]);
  assert.deepEqual((await h.statistics.processInstanceElements('9101')).items, [
    { elementId: 'pay', active: 0, canceled: 0, incidents: 0, completed: 1 },
    { elementId: 'wait', active: 1, canceled: 0, incidents: 0, completed: 0 },
  ]);
  assert.deepEqual((await h.statistics.processInstanceWaitStates('9101')).items, [{ elementId: 'wait', waitingCount: 1 }]);
  await assert.rejects(h.statistics.processInstanceElements('1'), (e) => e.code === 'not-found');
});

test('process instance statistics per definition and per version', async () => {
  const h = makeHarness();
  const { v1, v2 } = await twoInstances(h);
  const byDefinition = await h.statistics.processDefinitionInstances({});
  assert.deepEqual(byDefinition.items, [
    {
      processDefinitionId: 'order',
      tenantId: '<default>',
      latestProcessDefinitionName: 'Order',
      hasMultipleVersions: true,
      activeInstancesWithoutIncidentCount: 1,
      activeInstancesWithIncidentCount: 1,
    },
  ]);
  assert.equal(byDefinition.page.totalItems, 1);
  const byVersion = await h.statistics.processDefinitionInstanceVersions({ filter: { processDefinitionId: 'order' } });
  assert.deepEqual(
    byVersion.items.map((i) => [i.processDefinitionKey, i.processDefinitionVersion, i.activeInstancesWithIncidentCount, i.activeInstancesWithoutIncidentCount]),
    [
      [v2.processDefinitionKey, 2, 0, 1],
      [v1.processDefinitionKey, 1, 1, 0],
    ],
  );
  await assert.rejects(h.statistics.processDefinitionInstanceVersions({}), (e) => e.code === 'invalid-query');
});

test('incident statistics by error and by definition', async () => {
  const h = makeHarness();
  const { v1 } = await twoInstances(h);
  const byError = await h.statistics.incidentsByError({});
  assert.equal(byError.items.length, 1);
  assert.equal(byError.items[0].errorMessage, 'card declined');
  assert.equal(byError.items[0].activeInstancesWithErrorCount, 1);
  const byDefinition = await h.statistics.incidentsByDefinition({ filter: { errorHashCode: byError.items[0].errorHashCode } });
  assert.deepEqual(byDefinition.items, [
    {
      processDefinitionId: 'order',
      processDefinitionKey: v1.processDefinitionKey,
      processDefinitionName: 'Order',
      processDefinitionVersion: 1,
      tenantId: '<default>',
      activeInstancesWithErrorCount: 1,
    },
  ]);

  for (const [sequence, intent, expected] of [
    [5, 'suspended', 0],
    [6, 'resumed', 1],
  ]) {
    await h.project({ records: [rec('9001', sequence, 'processInstance', intent, '9001')], context: CTX(v1.processDefinitionKey) });
    const instances = await h.statistics.processDefinitionInstances({});
    assert.equal(instances.items[0].activeInstancesWithIncidentCount, expected);
    const errors = await h.statistics.incidentsByError({});
    const definitions = await h.statistics.incidentsByDefinition({ filter: { errorHashCode: byError.items[0].errorHashCode } });
    assert.deepEqual(errors.items, expected ? byError.items : []);
    assert.deepEqual(definitions.items, expected ? byDefinition.items : []);
  }
});

test('message subscription statistics count active subscriptions and their instances', async () => {
  const h = makeHarness();
  const sub = (id, pik) => ({
    id,
    kind: 'message',
    name: 'paid',
    correlationKey: 'o',
    processInstanceKey: pik,
    elementInstanceKey: String(BigInt(id) + 1n),
    elementId: 'wait',
    interrupting: true,
    tenantId: '<default>',
    processDefinitionKey: '100',
    bpmnProcessId: 'order',
  });
  await h.store.correlation.subscribe(sub('3000', '5000'));
  await h.store.correlation.subscribe(sub('3002', '5000'));
  await h.store.correlation.subscribe(sub('3004', '5002'));
  const stats = await h.statistics.processDefinitionMessageSubscriptions({});
  assert.deepEqual(stats.items, [
    { processDefinitionId: 'order', tenantId: '<default>', processDefinitionKey: '100', processInstancesWithActiveSubscriptions: 2, activeSubscriptions: 3 },
  ]);
});

test('job statistics: global, by type, by worker, time series and errors', async () => {
  const h = makeHarness();
  const job = (jobKey, type) => ({
    processInstanceKey: '1000',
    tenantId: '<default>',
    definitionKey: '100',
    job: {
      jobKey,
      processInstanceKey: '1000',
      elementInstanceKey: String(BigInt(jobKey) + 1n),
      elementId: 'pay',
      bpmnProcessId: 'order',
      type,
      mode: 'job',
      retries: 3,
      headers: {},
      variables: {},
    },
  });
  await h.jobs.register(job('10', 'pay'), 't10');
  await h.jobs.register(job('12', 'pay'), 't12');
  await h.jobs.register(job('14', 'ship'), 't14');
  await h.jobs.activate({ type: 'pay', worker: 'w1', timeout: 60_000, maxJobsToActivate: 1 });
  await h.jobs.activate({ type: 'pay', worker: 'w2', timeout: 60_000, maxJobsToActivate: 1 });
  h.clock.advance(3_600_000);
  await h.jobs.complete('10');
  await h.jobs.fail('12', { retries: 2, errorMessage: 'timeout' });
  const range = { from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z' };
  const global = await h.statistics.jobsGlobal(range);
  assert.deepEqual(global, {
    created: { count: 3, lastUpdatedAt: '2026-01-01T00:00:00.000Z' },
    completed: { count: 1, lastUpdatedAt: '2026-01-01T01:00:00.000Z' },
    failed: { count: 1, lastUpdatedAt: '2026-01-01T01:00:00.000Z' },
    isIncomplete: false,
  });
  const byType = await h.statistics.jobsByTypes({ filter: range });
  assert.deepEqual(
    byType.items.map((i) => [i.jobType, i.created.count, i.completed.count, i.failed.count, i.workers]),
    [
      ['pay', 2, 1, 1, 2],
      ['ship', 1, 0, 0, 0],
    ],
  );
  const page1 = await h.statistics.jobsByTypes({ filter: range, page: { limit: 1 } });
  const page2 = await h.statistics.jobsByTypes({ filter: range, page: { limit: 1, after: page1.page.endCursor } });
  assert.deepEqual([page1.items[0].jobType, page2.items[0].jobType], ['pay', 'ship']);
  const byWorker = await h.statistics.jobsByWorkers({ filter: { ...range, jobType: 'pay' } });
  assert.deepEqual(
    byWorker.items.map((i) => [i.worker, i.completed.count, i.failed.count]),
    [
      ['w1', 1, 0],
      ['w2', 0, 1],
    ],
  );
  const series = await h.statistics.jobsTimeSeries({ filter: { ...range, jobType: 'pay', resolution: 'PT1H' } });
  assert.deepEqual(
    series.items.map((i) => [i.time, i.created.count, i.completed.count, i.failed.count]),
    [
      ['2026-01-01T00:00:00.000Z', 2, 0, 0],
      ['2026-01-01T01:00:00.000Z', 0, 1, 1],
    ],
  );
  const errors = await h.statistics.jobsErrors({ filter: { ...range, jobType: 'pay' } });
  assert.deepEqual(errors.items, [{ errorCode: '', errorMessage: 'timeout', workers: 1 }]);
  await h.jobs.activate({ type: 'ship', worker: 'w1', timeout: 60_000, maxJobsToActivate: 1 });
  await h.jobs.fail('14', { retries: 1 });
  await h.jobs.activate({ type: 'ship', worker: 'w2', timeout: 60_000, maxJobsToActivate: 1 });
  await h.jobs.fail('14', { retries: 0, errorMessage: '' });
  const filter = { ...range, jobType: 'ship' };
  const blank = await h.statistics.jobsErrors({ filter, page: { limit: 1 } });
  assert.equal(blank.page.totalItems, 1);
  assert.deepEqual(blank.items, [{ errorCode: '', errorMessage: '', workers: 2 }]);
  const { errorCode, errorMessage } = blank.items[0];
  assert.deepEqual((await h.statistics.jobsErrors({ filter: { ...filter, errorCode, errorMessage } })).items, blank.items);
  assert.deepEqual((await h.statistics.jobsErrors({ filter, page: { limit: 1, after: blank.page.endCursor } })).items, []);
  await assert.rejects(h.statistics.jobsGlobal({ from: 'x', to: range.to }), (e) => e.code === 'invalid-query');
});
