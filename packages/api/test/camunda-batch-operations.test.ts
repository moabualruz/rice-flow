// All 9 Camunda 8.10 batch operation creation endpoints backed by real store search, runtime execution, and
// persisted batchOperation / batchOperationItem rows.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createMemoryStore } from '@moabualruz/rice-flow-store/memory';
import { camundaModule, createCamundaRuntimeAdapter, createGateway, type RuntimeServicesHandle } from '../src/index.ts';

const defRow = (key: string, id: string, version: number, tenantId = '<default>') => ({
  name: id,
  resourceName: `${id}.bpmn`,
  version,
  versionTag: null,
  processDefinitionId: id,
  tenantId,
  processDefinitionKey: key,
  hasStartForm: false,
  state: 'ACTIVE',
  irSha256: `${'a'.repeat(63)}${version}`,
  xml: '<definitions/>',
});

const piRow = (key: string, state: string, tenantId = '<default>', defId = 'proc', defKey = '2251799813685250', extra: Record<string, unknown> = {}) => ({
  processDefinitionId: defId,
  processDefinitionName: defId,
  processDefinitionVersion: 1,
  processDefinitionVersionTag: null,
  startDate: '2026-12-01T00:00:00.000Z',
  endDate: state === 'COMPLETED' ? '2026-12-01T00:01:00.000Z' : null,
  state,
  suspendedDate: state === 'SUSPENDED' ? '2026-12-01T00:00:30.000Z' : null,
  hasIncident: false,
  tenantId,
  processInstanceKey: key,
  processDefinitionKey: defKey,
  parentProcessInstanceKey: null,
  parentElementInstanceKey: null,
  rootProcessInstanceKey: key,
  tags: [],
  businessId: null,
  ...extra,
});

const incidentRow = (key: string, pik: string, state = 'ACTIVE', tenantId = '<default>') => ({
  processDefinitionId: 'proc',
  errorType: 'JOB_NO_RETRIES',
  errorMessage: 'boom',
  elementId: 'taskA',
  creationTime: '2026-12-01T00:00:10.000Z',
  state,
  tenantId,
  incidentKey: key,
  processDefinitionKey: '2251799813685250',
  processInstanceKey: pik,
  rootProcessInstanceKey: pik,
  elementInstanceKey: '2251799813685999',
  jobKey: null,
});

const jobRow = (jobKey: string, pik: string, state: string, tenantId = '<default>', extra: Record<string, unknown> = {}) => ({
  customHeaders: {},
  deadline: state === 'ACTIVATED' ? '2026-12-01T01:00:00.000Z' : null,
  deniedReason: null,
  elementId: 'taskA',
  elementInstanceKey: '2251799813685901',
  endTime: state === 'COMPLETED' ? '2026-12-01T00:05:00.000Z' : null,
  errorCode: null,
  errorMessage: null,
  hasFailedWithRetriesLeft: false,
  isDenied: false,
  jobKey,
  kind: 'BPMN_ELEMENT',
  listenerEventType: 'UNSPECIFIED',
  processDefinitionId: 'proc',
  processDefinitionKey: '2251799813685250',
  processInstanceKey: pik,
  rootProcessInstanceKey: pik,
  businessId: null,
  retries: 1,
  state,
  tenantId,
  type: 'work',
  worker: '',
  creationTime: '2026-12-01T00:00:00.000Z',
  lastUpdateTime: '2026-12-01T00:00:00.000Z',
  priority: 50,
  leased: state === 'ACTIVATED',
  variables: {},
  ...extra,
});

const decisionInstanceRow = (evaluationKey: string, index: number, defId: string, tenantId = '<default>') => ({
  businessId: null,
  decisionDefinitionId: defId,
  decisionDefinitionKey: '2251799813685260',
  decisionDefinitionName: defId,
  decisionDefinitionType: 'DECISION_TABLE',
  decisionDefinitionVersion: 1,
  decisionEvaluationInstanceKey: `${evaluationKey}-${index}`,
  decisionEvaluationKey: evaluationKey,
  elementInstanceKey: null,
  evaluationDate: '2026-12-01T00:00:00.000Z',
  evaluationFailure: null,
  processDefinitionKey: null,
  processInstanceKey: null,
  result: '"gold"',
  rootDecisionDefinitionKey: '2251799813685260',
  rootProcessInstanceKey: null,
  state: 'EVALUATED',
  tenantId,
});

async function setup(options: { tenants?: readonly string[]; role?: 'reader' | 'writer' | 'admin'; tickStart?: number } = {}) {
  let clockMs = options.tickStart ?? Date.parse('2026-12-02T10:00:00.000Z');
  const store = createMemoryStore({ clock: () => clockMs });
  await store.projections.write([
    { entity: 'processDefinition', row: defRow('2251799813685250', 'proc', 1, '<default>') as never },
    { entity: 'processDefinition', row: defRow('2251799813685251', 'proc', 2, '<default>') as never },
    { entity: 'processDefinition', row: defRow('2251799813685252', 'proc', 1, 't2') as never },
  ]);
  await store.seedRows([
    { entity: 'processInstance', row: piRow('2251799813685301', 'ACTIVE', '<default>') },
    { entity: 'processInstance', row: piRow('2251799813685302', 'SUSPENDED', '<default>') },
    { entity: 'processInstance', row: piRow('2251799813685303', 'COMPLETED', '<default>') },
    { entity: 'processInstance', row: piRow('2251799813685304', 'ACTIVE', 't2') },
    { entity: 'processInstance', row: piRow('2251799813685305', 'ACTIVE', '<default>', 'proc', '2251799813685250', { hasIncident: true }) },
    { entity: 'incident', row: incidentRow('2251799813685401', '2251799813685305', 'ACTIVE', '<default>') },
    { entity: 'job', row: jobRow('2251799813685501', '2251799813685301', 'CREATED', '<default>') },
    { entity: 'job', row: jobRow('2251799813685502', '2251799813685301', 'CREATED', '<default>', { type: 'other' }) },
    { entity: 'job', row: jobRow('2251799813685503', '2251799813685303', 'COMPLETED', '<default>') },
    { entity: 'job', row: jobRow('2251799813685504', '2251799813685304', 'CREATED', 't2') },
    { entity: 'decisionInstance', row: decisionInstanceRow('2251799813685601', 1, 'tier', '<default>') },
    { entity: 'decisionInstance', row: decisionInstanceRow('2251799813685601', 2, 'bonus', '<default>') },
    { entity: 'decisionInstance', row: decisionInstanceRow('2251799813685602', 1, 'tier', 't2') },
  ]);

  const calls: { kind: string; key: string; name: string; args: unknown }[] = [];
  let pumpCount = 0;
  const client = {
    workflow: {
      getHandle: (workflowId: string) => ({
        signal: async (def: { name: string }, args: unknown) => {
          calls.push({ kind: 'signal', key: workflowId, name: def.name, args });
        },
        executeUpdate: async (def: { name: string }, opts: { args: unknown[] }) => {
          calls.push({ kind: 'update', key: workflowId, name: def.name, args: opts.args[0] });
          return { accepted: true, sequence: 1 };
        },
      }),
    },
  };
  const defaults: RuntimeServicesHandle = {
    deployments: { deploy: async () => ({ deploymentKey: '1', tenantId: '<default>', deployments: [] }) },
    router: {
      publish: async () => ({ tenantId: '<default>', messageKey: '1' }),
      correlate: async () => ({ tenantId: '<default>', messageKey: '1', processInstanceKey: '1' }),
      broadcastSignal: async () => ({ tenantId: '<default>', signalKey: '1' }),
    },
    jobs: {
      activate: async () => [],
      complete: async () => undefined,
      fail: async () => undefined,
      throwError: async () => undefined,
      pumpOutcomes: async () => {
        pumpCount += 1;
        return 0;
      },
    },
    decide: async () => ({ decisionEvaluationKey: '1', output: null }),
  };
  const runtime = createCamundaRuntimeAdapter({
    store,
    services: defaults,
    gateway: { startInstance: async () => undefined, deliverMessage: async () => 'accepted', signal: async () => undefined },
    client: client as never,
    now: () => {
      clockMs += 1000;
      return new Date(clockMs);
    },
  });
  const gateway = createGateway({
    auth: {
      anonymous: {
        subject: 'batch-tester',
        roles: [options.role ?? 'admin'],
        namespaces: ['*'],
        tenants: options.tenants ?? ['*'],
      },
    },
    modules: [camundaModule({ store: store.projections, runtime })],
  });
  const port = (await gateway.listen()).port;
  const req = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : undefined };
  };
  return {
    store,
    calls,
    getPumpCount: () => pumpCount,
    req,
    close: async () => {
      await gateway.close();
      await store.close();
    },
  };
}

describe('/v2 batch operations', () => {
  test('process-instances cancellation targets ACTIVE/SUSPENDED within tenant scope, validates state, and records batch + items', async () => {
    const app = await setup({ tenants: ['<default>'] });
    try {
      const badState = await app.req('POST', '/v2/process-instances/cancellation', { filter: { state: 'COMPLETED' } });
      assert.equal(badState.status, 400);
      assert.equal(badState.body?.title, 'INVALID_ARGUMENT');

      const badIn = await app.req('POST', '/v2/process-instances/cancellation', { filter: { state: { $in: ['ACTIVE', 'TERMINATED'] } } });
      assert.equal(badIn.status, 400);

      const res = await app.req('POST', '/v2/process-instances/cancellation', {
        filter: { processDefinitionId: 'proc' },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body?.batchOperationType, 'CANCEL_PROCESS_INSTANCE');
      const key = String(res.body?.batchOperationKey);

      assert.deepEqual(
        app.calls
          .filter((c) => c.name === 'cancel')
          .map((c) => c.key)
          .sort(),
        ['pi-2251799813685301', 'pi-2251799813685302', 'pi-2251799813685305'],
      );

      const op = await app.store.projections.get('batchOperation', key);
      assert.equal(op?.state, 'COMPLETED');
      assert.equal(op?.operationsTotalCount, 3);
      assert.equal(op?.operationsCompletedCount, 3);
      assert.equal(op?.operationsFailedCount, 0);
      assert.equal(op?.actorType, 'CLIENT');
      assert.equal(op?.actorId, 'batch-tester');
      assert.ok(op?.startDate);
      assert.ok(op?.endDate);

      const items = await app.store.projections.search('batchOperationItem', { filter: { batchOperationKey: key } });
      assert.equal(items.items.length, 3);
      assert.ok(items.items.every((item) => item.state === 'COMPLETED' && item.operationType === 'CANCEL_PROCESS_INSTANCE'));
    } finally {
      await app.close();
    }
  });

  test('process-instances deletion handles mixed states (PARTIALLY_COMPLETED), records item error, and retains batch items', async () => {
    const app = await setup({ tenants: ['<default>'] });
    try {
      const res = await app.req('POST', '/v2/process-instances/deletion', {
        filter: { $or: [{ processInstanceKey: '2251799813685301' }, { processInstanceKey: '2251799813685303' }] },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body?.batchOperationType, 'DELETE_PROCESS_INSTANCE');
      const key = String(res.body?.batchOperationKey);

      assert.equal(await app.store.projections.get('processInstance', '2251799813685303'), undefined);
      assert.ok(await app.store.projections.get('processInstance', '2251799813685301'));

      const op = await app.store.projections.get('batchOperation', key);
      assert.equal(op?.state, 'PARTIALLY_COMPLETED');
      assert.equal(op?.operationsTotalCount, 2);
      assert.equal(op?.operationsCompletedCount, 1);
      assert.equal(op?.operationsFailedCount, 1);

      const items = await app.store.projections.search('batchOperationItem', { filter: { batchOperationKey: key } });
      const failed = items.items.find((i) => i.itemKey === '2251799813685301');
      const ok = items.items.find((i) => i.itemKey === '2251799813685303');
      assert.equal(failed?.state, 'FAILED');
      assert.match(String(failed?.errorMessage), /active/i);
      assert.equal(ok?.state, 'COMPLETED');
      assert.equal(ok?.processInstanceKey, '2251799813685303');
    } finally {
      await app.close();
    }
  });

  test('process-instances suspension, resumption, incident-resolution, modification, and migration execute on matched instances', async () => {
    const app = await setup({ tenants: ['<default>'] });
    try {
      const badSuspend = await app.req('POST', '/v2/process-instances/suspension', { filter: { state: 'SUSPENDED' } });
      assert.equal(badSuspend.status, 400);
      const badResume = await app.req('POST', '/v2/process-instances/resumption', { filter: { state: 'ACTIVE' } });
      assert.equal(badResume.status, 400);

      const suspend = await app.req('POST', '/v2/process-instances/suspension', { filter: { processInstanceKey: '2251799813685301' } });
      assert.equal(suspend.status, 200);
      assert.equal(suspend.body?.batchOperationType, 'SUSPEND_PROCESS_INSTANCE');
      assert.ok(app.calls.some((c) => c.key === 'pi-2251799813685301' && c.name === 'suspend'));

      const resume = await app.req('POST', '/v2/process-instances/resumption', { filter: { processDefinitionId: 'proc' } });
      assert.equal(resume.status, 200);
      assert.equal(resume.body?.batchOperationType, 'RESUME_PROCESS_INSTANCE');
      assert.deepEqual(
        app.calls.filter((c) => c.name === 'resume').map((c) => c.key),
        ['pi-2251799813685302'],
      );

      const resolve = await app.req('POST', '/v2/process-instances/incident-resolution', { filter: { hasIncident: true } });
      assert.equal(resolve.status, 200);
      assert.equal(resolve.body?.batchOperationType, 'RESOLVE_INCIDENT');
      const resolveCall = app.calls.find((c) => c.name === 'resolveIncident');
      assert.equal(resolveCall?.key, 'pi-2251799813685305');
      assert.equal((resolveCall?.args as { incidentKey?: string })?.incidentKey, '2251799813685401');

      const badMod = await app.req('POST', '/v2/process-instances/modification', { filter: { processInstanceKey: '2251799813685301' }, moveInstructions: [] });
      assert.equal(badMod.status, 400);
      const modify = await app.req('POST', '/v2/process-instances/modification', {
        filter: { processInstanceKey: '2251799813685301' },
        moveInstructions: [{ sourceElementId: 'a', targetElementId: 'b' }],
      });
      assert.equal(modify.status, 200);
      assert.equal(modify.body?.batchOperationType, 'MODIFY_PROCESS_INSTANCE');
      const modCall = app.calls.find((c) => c.name === 'modify');
      assert.deepEqual((modCall?.args as { plan?: unknown })?.plan, { move: [{ source: { elementId: 'a' }, targetElementId: 'b' }] });

      const migrate = await app.req('POST', '/v2/process-instances/migration', {
        filter: { processInstanceKey: '2251799813685301' },
        migrationPlan: {
          targetProcessDefinitionKey: '2251799813685251',
          mappingInstructions: [{ sourceElementId: 'a', targetElementId: 'a2' }],
        },
      });
      assert.equal(migrate.status, 200);
      assert.equal(migrate.body?.batchOperationType, 'MIGRATE_PROCESS_INSTANCE');
      const migCall = app.calls.find((c) => c.name === 'migrate');
      assert.equal(migCall?.key, 'pi-2251799813685301');
      assert.equal((migCall?.args as { targetProcessDefinitionVersion?: number })?.targetProcessDefinitionVersion, 2);

      // Missing targetProcessDefinitionKey fails item without aborting batch creation response.
      const migrateMissing = await app.req('POST', '/v2/process-instances/migration', {
        filter: { processInstanceKey: '2251799813685301' },
        migrationPlan: { targetProcessDefinitionKey: '2251799813689999', mappingInstructions: [] },
      });
      assert.equal(migrateMissing.status, 200);
      const migFailedOp = await app.store.projections.get('batchOperation', String(migrateMissing.body?.batchOperationKey));
      assert.equal(migFailedOp?.state, 'FAILED');
      assert.equal(migFailedOp?.operationsFailedCount, 1);
    } finally {
      await app.close();
    }
  });

  test('decision-instances deletion deletes matched evaluation instances inside tenant scope and sets processInstanceKey to null', async () => {
    const app = await setup({ tenants: ['<default>'] });
    try {
      const res = await app.req('POST', '/v2/decision-instances/deletion', {
        filter: { decisionDefinitionId: 'tier' },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body?.batchOperationType, 'DELETE_DECISION_INSTANCE');
      const key = String(res.body?.batchOperationKey);

      // Deleted default-tenant 'tier' row, preserved default-tenant 'bonus' row and t2 'tier' row.
      assert.equal(await app.store.projections.get('decisionInstance', '2251799813685601-1'), undefined);
      assert.ok(await app.store.projections.get('decisionInstance', '2251799813685601-2'));
      assert.ok(await app.store.projections.get('decisionInstance', '2251799813685602-1'));

      const op = await app.store.projections.get('batchOperation', key);
      assert.equal(op?.state, 'COMPLETED');
      assert.equal(op?.operationsTotalCount, 1);
      const items = await app.store.projections.search('batchOperationItem', { filter: { batchOperationKey: key } });
      assert.equal(items.items[0]?.itemKey, '2251799813685601-1');
      assert.equal(items.items[0]?.processInstanceKey, null);
      assert.equal(items.items[0]?.rootProcessInstanceKey, null);
    } finally {
      await app.close();
    }
  });

  test('jobs batch-update validates filter/changeset, updates matched jobs, and records partial completion on closed jobs', async () => {
    const app = await setup({ tenants: ['<default>'] });
    try {
      const emptyFilter = await app.req('POST', '/v2/jobs/batch-update', { filter: {}, changeset: { retries: 5 } });
      assert.equal(emptyFilter.status, 400);
      const emptyChangeset = await app.req('POST', '/v2/jobs/batch-update', { filter: { type: 'work' }, changeset: {} });
      assert.equal(emptyChangeset.status, 400);

      // Matches 2251799813685501 (CREATED) and 2251799813685503 (COMPLETED); leaves t2 job 2251799813685504 and type='other' untouched.
      const res = await app.req('POST', '/v2/jobs/batch-update', {
        filter: { type: 'work' },
        changeset: { retries: 5, priority: 90 },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body?.batchOperationType, 'UPDATE_JOB');
      const key = String(res.body?.batchOperationKey);

      const updated = await app.store.projections.get('job', '2251799813685501');
      assert.equal(updated?.retries, 5);
      assert.equal(updated?.priority, 90);
      const untouchedOther = await app.store.projections.get('job', '2251799813685502');
      assert.equal(untouchedOther?.retries, 1);
      const untouchedTenant = await app.store.projections.get('job', '2251799813685504');
      assert.equal(untouchedTenant?.retries, 1);
      assert.ok(app.getPumpCount() >= 1);

      const op = await app.store.projections.get('batchOperation', key);
      assert.equal(op?.state, 'PARTIALLY_COMPLETED');
      assert.equal(op?.operationsTotalCount, 2);
      assert.equal(op?.operationsCompletedCount, 1);
      assert.equal(op?.operationsFailedCount, 1);
    } finally {
      await app.close();
    }
  });

  test('zero matches completes cleanly and reader role is forbidden', async () => {
    const writer = await setup();
    try {
      const zero = await writer.req('POST', '/v2/process-instances/cancellation', { filter: { processDefinitionId: 'missing' } });
      assert.equal(zero.status, 200);
      const op = await writer.store.projections.get('batchOperation', String(zero.body?.batchOperationKey));
      assert.equal(op?.state, 'COMPLETED');
      assert.equal(op?.operationsTotalCount, 0);
      assert.equal(op?.operationsCompletedCount, 0);
      assert.equal(op?.operationsFailedCount, 0);

      const badKey = await writer.req('POST', '/v2/process-instances/deletion', { filter: { processInstanceKey: 'not-a-key' } });
      assert.equal(badKey.status, 400);
      assert.equal(badKey.body?.title, 'INVALID_ARGUMENT');
    } finally {
      await writer.close();
    }

    const reader = await setup({ role: 'reader' });
    try {
      const forbidden = await reader.req('POST', '/v2/jobs/batch-update', { filter: { type: 'work' }, changeset: { retries: 2 } });
      assert.equal(forbidden.status, 403);
    } finally {
      await reader.close();
    }
  });
});
