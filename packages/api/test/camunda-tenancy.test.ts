// Tenant isolation and long-poll cancellation on `/v2`: a principal limited to some tenants sees and acts only in them,
// an empty tenant list sees nothing, and a job activation long poll is aborted when the client disconnects, not before.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createMemoryStore } from '@moabualruz/rice-flow-store/memory';
import { type CamundaRuntime, camundaModule, createGateway, type Principal, sha256Hex, type TenantScope } from '../src/index.ts';

const definition = (key: string, tenantId: string) => ({
  name: `p${key}`,
  resourceName: 'p.bpmn',
  version: 1,
  versionTag: null,
  processDefinitionId: `p${key}`,
  tenantId,
  processDefinitionKey: key,
  hasStartForm: false,
  state: 'ACTIVE',
});

const principals: Record<string, Principal> = {
  alpha: { subject: 'alpha', roles: ['writer'], namespaces: [], tenants: ['alpha'] },
  none: { subject: 'none', roles: ['writer'], namespaces: [], tenants: [] },
  all: { subject: 'all', roles: ['admin'], namespaces: ['*'], tenants: ['*'] },
};

async function setup(runtime: Partial<CamundaRuntime> = {}) {
  const store = createMemoryStore();
  await store.projections.apply([
    { op: 'upsert', entity: 'processDefinition', row: definition('2251799813685249', 'alpha') as never, processInstanceKey: null, sequence: 1 },
    { op: 'upsert', entity: 'processDefinition', row: definition('2251799813685250', 'beta') as never, processInstanceKey: null, sequence: 2 },
  ]);
  const gateway = createGateway({
    auth: { apiKeys: Object.entries(principals).map(([key, principal]) => ({ sha256: sha256Hex(key), principal })) },
    namespaces: { tenants: { alpha: 'ns-alpha', beta: 'ns-beta' } },
    modules: [camundaModule({ store: store.projections, runtime: runtime as CamundaRuntime })],
  });
  const base = `http://127.0.0.1:${(await gateway.listen()).port}`;
  const call = (key: string, method: string, path: string, body?: unknown, signal?: AbortSignal) =>
    fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    });
  return {
    call,
    close: async () => {
      await gateway.close();
      await store.close();
    },
  };
}

describe('/v2 tenant isolation', () => {
  test('search returns only the tenants of the principal; an empty list returns nothing', async () => {
    const { call, close } = await setup();
    try {
      const ids = async (key: string) =>
        ((await (await call(key, 'POST', '/v2/process-definitions/search', {})).json()) as { items: { tenantId: string }[] }).items.map((item) => item.tenantId);
      assert.deepEqual(await ids('alpha'), ['alpha']);
      assert.deepEqual(await ids('none'), []);
      assert.deepEqual(await ids('all'), ['alpha', 'beta']);
    } finally {
      await close();
    }
  });

  test('a get or XML read of another tenant answers not found', async () => {
    const { call, close } = await setup({ processDefinitionXml: async () => '<xml/>' });
    try {
      assert.equal((await call('alpha', 'GET', '/v2/process-definitions/2251799813685250')).status, 404);
      assert.equal((await call('alpha', 'GET', '/v2/process-definitions/2251799813685250/xml')).status, 404);
      assert.equal((await call('alpha', 'GET', '/v2/process-definitions/2251799813685249/xml')).status, 200);
    } finally {
      await close();
    }
  });

  test('key-addressed commands carry the tenant scope to the runtime', async () => {
    const scopes: TenantScope[] = [];
    const record = async (...args: unknown[]) => {
      scopes.push(args.at(-1) as TenantScope);
    };
    const { call, close } = await setup({
      cancelProcessInstance: record,
      completeJob: record,
      failJob: record,
      throwJobError: record,
      updateJob: record,
      assignUserTask: record,
      unassignUserTask: record,
      completeUserTask: record,
      updateUserTask: record,
      resolveIncident: record,
    });
    try {
      await call('alpha', 'POST', '/v2/process-instances/1/cancellation');
      await call('alpha', 'POST', '/v2/jobs/1/completion', {});
      await call('alpha', 'POST', '/v2/jobs/1/failure', { retries: 0 });
      await call('alpha', 'POST', '/v2/jobs/1/error', { errorCode: 'E' });
      await call('alpha', 'PATCH', '/v2/jobs/1', { changeset: { retries: 1 } });
      await call('alpha', 'POST', '/v2/user-tasks/1/assignment', { assignee: 'x' });
      await call('alpha', 'DELETE', '/v2/user-tasks/1/assignee');
      await call('alpha', 'POST', '/v2/user-tasks/1/completion', {});
      await call('alpha', 'PATCH', '/v2/user-tasks/1', { changeset: {} });
      await call('alpha', 'POST', '/v2/incidents/1/resolution');
      await call('all', 'POST', '/v2/incidents/1/resolution');
      assert.equal(scopes.length, 11);
      for (const scope of scopes.slice(0, 10)) assert.deepEqual(scope, ['alpha']);
      assert.equal(scopes[10], undefined);
    } finally {
      await close();
    }
  });

  test('creating in another tenant is forbidden', async () => {
    const { call, close } = await setup({ createProcessInstance: async () => assert.fail('must not reach the runtime') });
    try {
      assert.equal((await call('alpha', 'POST', '/v2/process-instances', { processDefinitionId: 'p', tenantId: 'beta' })).status, 403);
    } finally {
      await close();
    }
  });
});

describe('/v2 job activation long poll', () => {
  test('the runtime signal stays open while the client waits and aborts when it disconnects', async () => {
    let seen: AbortSignal | undefined;
    let release: (() => void) | undefined;
    const { call, close } = await setup({
      activateJobs: (_request, signal) =>
        new Promise((resolve) => {
          seen = signal;
          release = () => resolve([]);
          signal.addEventListener('abort', () => resolve([]));
        }),
    });
    try {
      const pending = call('alpha', 'POST', '/v2/jobs/activation', { type: 't', timeout: 1000, maxJobsToActivate: 1, tenantIds: ['alpha'] });
      while (!seen) await new Promise((resolve) => setTimeout(resolve, 10));
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(seen.aborted, false);
      release?.();
      assert.equal((await pending).status, 200);
      assert.equal(seen.aborted, false);

      seen = undefined;
      const controller = new AbortController();
      const abandoned = call('alpha', 'POST', '/v2/jobs/activation', { type: 't', timeout: 1000, maxJobsToActivate: 1, tenantIds: ['alpha'] }, controller.signal).catch(
        () => undefined,
      );
      while (!seen) await new Promise((resolve) => setTimeout(resolve, 10));
      controller.abort();
      await abandoned;
      const until = Date.now() + 2000;
      while (!(seen as AbortSignal).aborted && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal((seen as AbortSignal).aborted, true);
    } finally {
      await close();
    }
  });
});
