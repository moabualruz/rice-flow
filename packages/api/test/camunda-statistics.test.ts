// All 13 /v2 statistics endpoints over the store and statistics service, verified against the recorded Camunda 8.10.12
// golden fixture (`statistics.json`) and tenant isolation.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { createMemoryStore } from '@moabualruz/rice-flow-store/memory';
import { camundaModule, createGateway, type Gateway, type GoldenFixture, type Principal, sha256Hex } from '../src/index.ts';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/camunda-8.10/statistics.json', import.meta.url), 'utf8')) as GoldenFixture;
const exchange = (name: string) => {
  const found = fixture.exchanges.find((e) => e.name === name);
  if (!found) throw new Error(`statistics: no exchange ${name}`);
  return found;
};

const alpha: Principal = { subject: 'alpha', roles: ['admin'], namespaces: ['*'], tenants: ['<default>'] };
const beta: Principal = { subject: 'beta', roles: ['admin'], namespaces: ['*'], tenants: ['tenant-b'] };

const DEF_KEY = '2251799813685373';
const INST_A = '2251799813685374';
const INST_B = '2251799813685380';

describe('/v2 statistics endpoints', () => {
  const store = createMemoryStore();
  let gateway: Gateway;
  let base: string;

  const call = (method: string, path: string, body?: unknown, key = 'alpha') =>
    fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  before(async () => {
    await store.seedRows([
      {
        entity: 'processDefinition',
        row: {
          name: 'Stats',
          resourceName: 'rf-stats.bpmn',
          version: 1,
          versionTag: null,
          processDefinitionId: 'rf-stats',
          tenantId: '<default>',
          processDefinitionKey: DEF_KEY,
          hasStartForm: false,
          state: 'ACTIVE',
          latest: true,
        },
      },
      {
        entity: 'processInstance',
        row: {
          processDefinitionId: 'rf-stats',
          processDefinitionName: 'Stats',
          processDefinitionVersion: 1,
          processDefinitionVersionTag: null,
          startDate: '2026-12-02T08:41:09.000Z',
          endDate: null,
          state: 'ACTIVE',
          suspendedDate: null,
          hasIncident: false,
          tenantId: '<default>',
          processInstanceKey: INST_A,
          processDefinitionKey: DEF_KEY,
          parentProcessInstanceKey: null,
          parentElementInstanceKey: null,
          rootProcessInstanceKey: INST_A,
          tags: [],
          businessId: null,
        },
      },
      {
        entity: 'processInstance',
        row: {
          processDefinitionId: 'rf-stats',
          processDefinitionName: 'Stats',
          processDefinitionVersion: 1,
          processDefinitionVersionTag: null,
          startDate: '2026-12-02T08:41:09.000Z',
          endDate: null,
          state: 'ACTIVE',
          suspendedDate: null,
          hasIncident: true,
          tenantId: '<default>',
          processInstanceKey: INST_B,
          processDefinitionKey: DEF_KEY,
          parentProcessInstanceKey: null,
          parentElementInstanceKey: null,
          rootProcessInstanceKey: INST_B,
          tags: [],
          businessId: null,
        },
      },
      {
        entity: 'elementInstance',
        row: {
          processDefinitionId: 'rf-stats',
          startDate: '2026-12-02T08:41:09.000Z',
          endDate: '2026-12-02T08:41:09.000Z',
          elementId: 's',
          elementName: 's',
          type: 'START_EVENT',
          state: 'COMPLETED',
          hasIncident: false,
          tenantId: '<default>',
          elementInstanceKey: '2251799813685375',
          processInstanceKey: INST_A,
          rootProcessInstanceKey: INST_A,
          processDefinitionKey: DEF_KEY,
          incidentKey: null,
        },
      },
      {
        entity: 'elementInstance',
        row: {
          processDefinitionId: 'rf-stats',
          startDate: '2026-12-02T08:41:09.000Z',
          endDate: '2026-12-02T08:41:09.000Z',
          elementId: 'work',
          elementName: 'work',
          type: 'SERVICE_TASK',
          state: 'COMPLETED',
          hasIncident: false,
          tenantId: '<default>',
          elementInstanceKey: '2251799813685378',
          processInstanceKey: INST_A,
          rootProcessInstanceKey: INST_A,
          processDefinitionKey: DEF_KEY,
          incidentKey: null,
        },
      },
      {
        entity: 'elementInstance',
        row: {
          processDefinitionId: 'rf-stats',
          startDate: '2026-12-02T08:41:09.000Z',
          endDate: null,
          elementId: 'wait',
          elementName: 'wait',
          type: 'INTERMEDIATE_CATCH_EVENT',
          state: 'ACTIVE',
          hasIncident: false,
          tenantId: '<default>',
          elementInstanceKey: '2251799813685379',
          processInstanceKey: INST_A,
          rootProcessInstanceKey: INST_A,
          processDefinitionKey: DEF_KEY,
          incidentKey: null,
        },
      },
      {
        entity: 'elementInstance',
        row: {
          processDefinitionId: 'rf-stats',
          startDate: '2026-12-02T08:41:09.000Z',
          endDate: '2026-12-02T08:41:09.000Z',
          elementId: 's',
          elementName: 's',
          type: 'START_EVENT',
          state: 'COMPLETED',
          hasIncident: false,
          tenantId: '<default>',
          elementInstanceKey: '2251799813685381',
          processInstanceKey: INST_B,
          rootProcessInstanceKey: INST_B,
          processDefinitionKey: DEF_KEY,
          incidentKey: null,
        },
      },
      {
        entity: 'elementInstance',
        row: {
          processDefinitionId: 'rf-stats',
          startDate: '2026-12-02T08:41:09.000Z',
          endDate: null,
          elementId: 'work',
          elementName: 'work',
          type: 'SERVICE_TASK',
          state: 'ACTIVE',
          hasIncident: true,
          tenantId: '<default>',
          elementInstanceKey: '2251799813685384',
          processInstanceKey: INST_B,
          rootProcessInstanceKey: INST_B,
          processDefinitionKey: DEF_KEY,
          incidentKey: '2251799813685393',
        },
      },
      {
        entity: 'incident',
        row: {
          processDefinitionId: 'rf-stats',
          errorType: 'JOB_NO_RETRIES',
          errorMessage: 'rf-stats boom',
          elementId: 'work',
          creationTime: '2026-12-02T08:41:10.334Z',
          state: 'ACTIVE',
          tenantId: '<default>',
          incidentKey: '2251799813685393',
          processDefinitionKey: DEF_KEY,
          processInstanceKey: INST_B,
          rootProcessInstanceKey: INST_B,
          elementInstanceKey: '2251799813685384',
          jobKey: '2251799813685385',
          errorHashCode: 2049419013,
        },
      },
    ]);
    await store.correlation.subscribe({
      id: '2251799813685390',
      kind: 'message',
      name: 'rf-stats-go',
      correlationKey: 'k',
      processInstanceKey: INST_A,
      elementInstanceKey: '2251799813685379',
      elementId: 'wait',
      interrupting: true,
      tenantId: '<default>',
      processDefinitionKey: DEF_KEY,
      bpmnProcessId: 'rf-stats',
    });
    await store.jobs.insert({
      jobKey: '2251799813685385',
      processInstanceKey: INST_B,
      elementInstanceKey: '2251799813685384',
      elementId: 'work',
      processDefinitionId: 'rf-stats',
      processDefinitionKey: DEF_KEY,
      tenantId: '<default>',
      type: 'rf-stats-work',
      retries: 1,
      customHeaders: {},
      variables: {},
      taskToken: 'tok-2',
    });
    await store.jobs.claim('rf-stats-work', 'w2', 1, 60_000, 0);
    await store.jobs.resolve('2251799813685385', { kind: 'fail', retries: 0, errorMessage: 'rf-stats boom' });

    gateway = createGateway({
      auth: {
        apiKeys: [
          { sha256: sha256Hex('alpha'), principal: alpha },
          { sha256: sha256Hex('beta'), principal: beta },
        ],
      },
      modules: [camundaModule({ store: store.projections })],
    });
    base = `http://127.0.0.1:${(await gateway.listen()).port}`;
  });

  after(async () => {
    await gateway.close();
    await store.close();
  });

  for (const name of [
    'definition element statistics',
    'instance a element statistics',
    'instance b element statistics',
    'wait states a',
    'wait states b',
    'per definition',
    'per version',
    'per version without filter',
    'message subscriptions',
    'incidents by error',
    'incidents by definition',
    'jobs errors',
    'statistics validation',
  ]) {
    test(`matches golden exchange: ${name}`, async () => {
      const recorded = exchange(name);
      const response = await call(recorded.request.method, recorded.request.path, recorded.request.body);
      assert.equal(response.status, recorded.response.status);
      assert.equal(response.headers.get('content-type'), recorded.response.contentType);
      assert.equal(await response.text(), recorded.response.body);
    });
  }

  test('job global, by-types, by-workers and time-series statistics and tenant isolation', async () => {
    const range = { from: '2000-01-01T00:00:00.000Z', to: '2100-01-01T00:00:00.000Z' };
    const global = await call('GET', `/v2/jobs/statistics/global?from=${range.from}&to=${range.to}&jobType=rf-stats-work`);
    assert.equal(global.status, 200);
    assert.equal(((await global.json()) as { created: { count: number }; failed: { count: number } }).failed.count, 1);

    const byTypes = await call('POST', '/v2/jobs/statistics/by-types', { filter: { ...range, jobType: 'rf-stats-work' } });
    assert.equal(byTypes.status, 200);
    assert.equal(((await byTypes.json()) as { items: { workers: number }[] }).items[0]?.workers, 1);

    const byWorkers = await call('POST', '/v2/jobs/statistics/by-workers', { filter: { ...range, jobType: 'rf-stats-work' } });
    assert.equal(byWorkers.status, 200);
    assert.equal(((await byWorkers.json()) as { items: { worker: string }[] }).items[0]?.worker, 'w2');

    const series = await call('POST', '/v2/jobs/statistics/time-series', { filter: { ...range, jobType: 'rf-stats-work', resolution: 'PT1H' } });
    assert.equal(series.status, 200);
    assert.equal(((await series.json()) as { items: unknown[] }).items.length, 1);

    // Tenant isolation: beta sees empty stats and 404 on alpha's keys.
    assert.equal((await call('GET', `/v2/process-instances/${INST_A}/statistics/element-instances`, undefined, 'beta')).status, 404);
    assert.equal((await call('GET', `/v2/process-instances/${INST_A}/statistics/wait-states`, undefined, 'beta')).status, 404);
    assert.equal((await call('POST', `/v2/process-definitions/${DEF_KEY}/statistics/element-instances`, {}, 'beta')).status, 404);
    const betaDefs = (await (await call('POST', '/v2/process-definitions/statistics/process-instances', {}, 'beta')).json()) as { items: unknown[] };
    assert.equal(betaDefs.items.length, 0);
    const betaJobs = (await (await call('POST', '/v2/jobs/statistics/by-types', { filter: range }, 'beta')).json()) as { items: unknown[] };
    assert.equal(betaJobs.items.length, 0);
  });
});
