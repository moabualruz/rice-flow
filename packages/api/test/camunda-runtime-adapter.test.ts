// The CamundaRuntime adapter over fakes of the runtime services, the start gateway and the Temporal client: rejections are
// decided from the store, commands reach the right workflow update or signal, and unsupported operations answer 501.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { DuplicateMessageError, NotCorrelatedError } from '@moabualruz/rice-flow-runtime-services';
import { StoreError } from '@moabualruz/rice-flow-store';
import { createMemoryStore } from '@moabualruz/rice-flow-store/memory';
import { WorkflowNotFoundError } from '@temporalio/client';
import { CamundaRejection, camundaModule, createCamundaRuntimeAdapter, createGateway, GatewayError, GrpcCode, type RuntimeServicesHandle } from '../src/index.ts';

const definition = {
  name: 'p',
  resourceName: 'p.bpmn',
  version: 2,
  versionTag: null,
  processDefinitionId: 'p',
  tenantId: '<default>',
  processDefinitionKey: '2251799813685250',
  hasStartForm: false,
  state: 'ACTIVE',
  irSha256: 'a'.repeat(64),
  xml: '<definitions/>',
};
const instance = (key: string, state: string) => ({
  processDefinitionId: 'p',
  processDefinitionName: 'p',
  processDefinitionVersion: 2,
  processDefinitionVersionTag: null,
  startDate: '2026-12-01T00:00:00.000Z',
  endDate: null,
  state,
  suspendedDate: null,
  hasIncident: false,
  tenantId: '<default>',
  processInstanceKey: key,
  processDefinitionKey: '2251799813685250',
  parentProcessInstanceKey: null,
  parentElementInstanceKey: null,
  rootProcessInstanceKey: key,
  tags: [],
  businessId: null,
});

async function setup(services: Partial<RuntimeServicesHandle> = {}) {
  const store = createMemoryStore();
  await store.projections.write([{ entity: 'processDefinition', row: definition as never }]);
  await store.seedRows([
    { entity: 'processInstance', row: instance('2251799813685300', 'ACTIVE') },
    { entity: 'processInstance', row: instance('2251799813685301', 'COMPLETED') },
  ]);
  const calls: { kind: string; key?: string; name?: string; args?: unknown }[] = [];
  const client = {
    workflow: {
      getHandle: (workflowId: string) => ({
        signal: async (def: { name: string }, args: unknown) => void calls.push({ kind: 'signal', key: workflowId, name: def.name, args }),
        executeUpdate: async (def: { name: string }, options: { args: unknown[] }) => {
          calls.push({ kind: 'update', key: workflowId, name: def.name, args: options.args[0] });
          return { accepted: true, sequence: 1 };
        },
        result: async () => ({ processInstanceKey: workflowId, outcome: 'completed', variables: { a: 1, b: 2 } }),
      }),
    },
  };
  const gateway = {
    startInstance: async (start: unknown) => void calls.push({ kind: 'start', args: start }),
    deliverMessage: async () => 'accepted' as const,
    signal: async () => undefined,
  };
  const defaults: RuntimeServicesHandle = {
    deployments: { deploy: async () => ({ deploymentKey: '1', tenantId: '<default>', deployments: [] }) },
    router: {
      publish: async () => ({ tenantId: '<default>', messageKey: '9' }),
      correlate: async () => ({ tenantId: '<default>', messageKey: '9', processInstanceKey: '2251799813685300' }),
      broadcastSignal: async () => ({ tenantId: '<default>', signalKey: '9' }),
    },
    jobs: {
      activate: async () => [],
      complete: async () => undefined,
      fail: async () => undefined,
      throwError: async () => undefined,
      pumpOutcomes: async () => 0,
    },
    decide: async () => ({ decisionEvaluationKey: '7', output: 'x' }),
  };
  const runtime = createCamundaRuntimeAdapter({ store, services: { ...defaults, ...services }, gateway, client: client as never });
  return { store, runtime, calls, client, peer: createCamundaRuntimeAdapter({ store, services: defaults, gateway, client: client as never }) };
}

const rejects = (promise: Promise<unknown>, command: string, code: string, detail: RegExp) =>
  assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof CamundaRejection, String(error));
    assert.equal(error.command, command);
    assert.equal(error.code, code);
    assert.match(error.reason, detail);
    return true;
  });

describe('CamundaRuntime adapter', () => {
  test('create resolves the latest version, allocates a key block and starts the workflow', async () => {
    const { runtime, calls } = await setup();
    const created = await runtime.createProcessInstance({ processDefinitionId: 'p', tenantId: '<default>', variables: { x: 1 } });
    assert.equal(created.processDefinitionKey, '2251799813685250');
    assert.equal(created.processDefinitionVersion, 2);
    assert.deepEqual(created.variables, {});
    const latestSentinel = await runtime.createProcessInstance({ processDefinitionId: 'p', processDefinitionVersion: -1, tenantId: '<default>' });
    assert.equal(latestSentinel.processDefinitionVersion, 2);
    const start = calls.find((call) => call.kind === 'start')?.args as { keyBlock: { start: string }; irSha256: string; variables: unknown };
    assert.equal(start.keyBlock.start, created.processInstanceKey);
    assert.equal(start.irSha256, 'a'.repeat(64));
    assert.deepEqual(start.variables, { x: 1 });
  });

  test('the end of the connection reaches the waiting activation', async () => {
    const { store, runtime } = await setup({
      jobs: {
        activate: (request: { signal?: AbortSignal }) =>
          new Promise((resolve) => {
            const late = setTimeout(() => resolve(['late']), 2000);
            request.signal?.addEventListener('abort', () => {
              clearTimeout(late);
              resolve([]);
            });
            setTimeout(() => caller.abort(), 20);
          }),
      },
    } as never);
    const caller = new AbortController();
    assert.deepEqual(await runtime.activateJobs({ type: 'pay', timeout: 1000, maxJobsToActivate: 1, tenantIds: ['<default>'] }, caller.signal), []);
    await store.close();
  });

  test('create forwards per-deployment options onto gateway.startInstance', async () => {
    const { store, runtime, calls } = await setup();
    await store.projections.write([
      {
        entity: 'processDefinition',
        row: { ...definition, processDefinitionKey: '2251799813685251', version: 3, options: { terminateEndEvent: 'terminate' } } as never,
      },
    ]);
    await runtime.createProcessInstance({ processDefinitionKey: '2251799813685251', tenantId: '<default>', variables: {} });
    const start = calls.find((call) => call.kind === 'start')?.args as { options?: { terminateEndEvent?: string } };
    assert.deepEqual(start.options, { terminateEndEvent: 'terminate' });
  });

  test('create with awaitCompletion returns the fetched result variables', async () => {
    const { runtime } = await setup();
    const created = await runtime.createProcessInstance({ processDefinitionId: 'p', tenantId: '<default>', awaitCompletion: true, fetchVariables: ['b'] });
    assert.deepEqual(created.variables, { b: 2 });
  });

  test('create of an unknown process id or another tenant is the recorded NOT_FOUND rejection', async () => {
    const { runtime } = await setup();
    await rejects(runtime.createProcessInstance({ processDefinitionId: 'nope', tenantId: '<default>' }), 'CREATE', 'NOT_FOUND', /process ID 'nope'/);
    await rejects(runtime.createProcessInstance({ processDefinitionId: 'p', tenantId: 'other' }), 'CREATE', 'NOT_FOUND', /process ID 'p'/);
  });

  test('cancel signals an active instance and refuses finished, missing or out-of-scope ones', async () => {
    const { runtime, calls } = await setup();
    await runtime.cancelProcessInstance('2251799813685300', undefined);
    assert.equal(calls.at(-1)?.name, 'cancel');
    assert.equal(calls.at(-1)?.key, 'pi-2251799813685300');
    await rejects(runtime.cancelProcessInstance('2251799813685301', undefined), 'CANCEL', 'NOT_FOUND', /no such process/);
    await rejects(runtime.cancelProcessInstance('2251799813685300', ['other']), 'CANCEL', 'NOT_FOUND', /no such process/);
  });

  test('deleting an active instance is INVALID_STATE; deleting finished history removes it idempotently', async () => {
    const { runtime, store } = await setup();
    await rejects(runtime.deleteProcessInstance('2251799813685300', undefined), 'DELETE', 'INVALID_STATE', /still active/);
    await store.projections.apply([{ processInstanceKey: '2251799813685300', sequence: 2, valueType: 'processInstance', intent: 'completed', key: '2251799813685300' }], {
      at: '2026-01-01T00:01:00.000Z',
      tenantId: '<default>',
      processDefinitionKey: '10',
      processDefinitionId: 'order',
      processDefinitionVersion: 1,
    });
    await runtime.deleteProcessInstance('2251799813685300', ['other']);
    assert.ok(await store.projections.get('processInstance', '2251799813685300'), 'out-of-scope tenant cannot delete');
    await runtime.deleteProcessInstance('2251799813685300', undefined);
    assert.equal(await store.projections.get('processInstance', '2251799813685300'), undefined);
    await runtime.deleteProcessInstance('2251799813685300', undefined);
  });

  test('a refused job timeout leaves retries unchanged', async () => {
    const { store, runtime } = await setup();
    await store.jobs.insert({
      jobKey: '10',
      type: 'pay',
      elementId: 'pay',
      elementInstanceKey: '11',
      processInstanceKey: '12',
      processDefinitionId: 'p',
      processDefinitionKey: '13',
      customHeaders: {},
      variables: {},
      tenantId: '<default>',
      retries: 1,
    });
    await store.jobs.resolve('10', { kind: 'fail', retries: 0 });
    await rejects(runtime.updateJob('10', { retries: 2, timeout: 100, priority: 25 }, undefined), 'UPDATE', 'INVALID_STATE', /not activated/);
    assert.equal((await store.jobs.get('10'))?.retries, 0);
  });

  test('job table errors become Camunda rejections and outcomes are pumped', async () => {
    let pumped = 0;
    const { runtime } = await setup({
      jobs: {
        activate: async () => [],
        complete: async () => {
          throw new StoreError('not-found', 'x');
        },
        fail: async () => {
          throw new StoreError('invalid-state', 'job 5 is in an incident (no retries left)');
        },
        throwError: async () => undefined,
        pumpOutcomes: async () => {
          pumped += 1;
          return 1;
        },
      },
    });
    await rejects(runtime.completeJob('5', undefined, undefined), 'COMPLETE', 'NOT_FOUND', /complete job with key '5'/);
    await rejects(runtime.failJob('5', { retries: 0 }, undefined), 'FAIL', 'INVALID_STATE', /incident/);
    await runtime.throwJobError('5', { errorCode: 'E' }, undefined);
    assert.equal(pumped, 1);
  });

  test('message errors map to the recorded rejections', async () => {
    const { runtime } = await setup({
      router: {
        publish: async () => {
          throw new DuplicateMessageError('9');
        },
        correlate: async () => {
          throw new NotCorrelatedError();
        },
        broadcastSignal: async () => ({ tenantId: '<default>', signalKey: '9' }),
      },
    });
    await rejects(runtime.publishMessage({ name: 'm', correlationKey: 'k', timeToLive: 0, messageId: 'id-1', tenantId: '<default>' }), 'PUBLISH', 'ALREADY_EXISTS', /id 'id-1'/);
    await rejects(runtime.correlateMessage({ name: 'm', correlationKey: 'k', tenantId: '<default>' }), 'CORRELATE', 'NOT_FOUND', /name 'm' and correlation key 'k'/);
  });

  test('set variables targets the owning instance workflow with the scope key', async () => {
    const { runtime, calls } = await setup();
    await runtime.setVariables('2251799813685300', { variables: { v: 1 } }, undefined);
    const call = calls.at(-1) as { name: string; key: string; args: { scopeKey: string; variables: unknown } };
    assert.equal(call.name, 'setVariables');
    assert.equal(call.key, 'pi-2251799813685300');
    assert.equal(call.args.scopeKey, '2251799813685300');
    assert.deepEqual(call.args.variables, { v: 1 });
  });

  test('definition XML comes from the stored definition row', async () => {
    const { runtime } = await setup();
    assert.equal(await runtime.processDefinitionXml('2251799813685250'), '<definitions/>');
    assert.equal(await runtime.processDefinitionXml('1'), undefined);
  });

  test('unsupported operations answer 501 through the /v2 surface and completed deletion answers 204', async () => {
    const { store, runtime } = await setup();
    const gateway = createGateway({
      auth: { anonymous: { subject: 'a', roles: ['admin'], namespaces: ['*'], tenants: ['*'] } },
      modules: [camundaModule({ store: store.projections, runtime })],
    });
    const port = (await gateway.listen()).port;
    try {
      const unsupported = await fetch(`http://127.0.0.1:${port}/v2/resources/2251799813685250/deletion`, { method: 'POST', body: '{}' });
      assert.equal(unsupported.status, 501);
      const body = (await unsupported.json()) as { title: string; detail: string };
      assert.equal(body.title, 'NOT_IMPLEMENTED');
      assert.match(body.detail, /is not supported by this engine yet/);
      const utSearch = await fetch(`http://127.0.0.1:${port}/v2/user-tasks/search`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filter: { candidateGroup: 'g1', candidateUser: 'u1' } }),
      });
      assert.equal(utSearch.status, 200);

      const deleted = await fetch(`http://127.0.0.1:${port}/v2/process-instances/2251799813685301/deletion`, { method: 'POST' });
      assert.equal(deleted.status, 204);
      assert.equal(await store.projections.get('processInstance', '2251799813685301'), undefined);
    } finally {
      await gateway.close();
    }
  });

  test('suspend, resume, business id, user task lifecycle, startInstructions and clock forward to Temporal', async () => {
    const { store, runtime, calls, client } = await setup();
    await store.seedRows([
      { entity: 'processInstance', row: instance('2251799813685302', 'SUSPENDED') },
      {
        entity: 'userTask',
        row: {
          name: 'Approve',
          state: 'CREATED',
          assignee: null,
          elementId: 'approve',
          candidateGroups: [],
          candidateUsers: [],
          processDefinitionId: 'p',
          creationDate: '2026-12-01T00:00:00.000Z',
          completionDate: null,
          followUpDate: null,
          dueDate: null,
          tenantId: '<default>',
          externalFormReference: null,
          processDefinitionVersion: 2,
          customHeaders: {},
          priority: 50,
          userTaskKey: '2251799813685310',
          elementInstanceKey: '2251799813685311',
          processName: 'p',
          processDefinitionKey: '2251799813685250',
          processInstanceKey: '2251799813685300',
          rootProcessInstanceKey: '2251799813685300',
          tags: [],
          businessId: null,
        },
      },
    ]);

    await rejects(runtime.suspendProcessInstance('2251799813685302', undefined), 'SUSPEND', 'INVALID_STATE', /already suspended/);
    await rejects(runtime.suspendProcessInstance('2251799813685301', undefined), 'SUSPEND', 'NOT_FOUND', /no such process/);
    await runtime.suspendProcessInstance('2251799813685300', undefined);
    assert.equal((calls.at(-1) as { name: string }).name, 'suspend');

    await rejects(runtime.resumeProcessInstance('2251799813685300', undefined), 'RESUME', 'INVALID_STATE', /not currently suspended/);
    await runtime.resumeProcessInstance('2251799813685302', undefined);
    assert.equal((calls.at(-1) as { name: string }).name, 'resume');

    await runtime.assignBusinessId('2251799813685300', 'biz-1', undefined);
    assert.deepEqual((calls.at(-1) as { name: string; args: unknown }).name, 'assignBusinessId');

    await runtime.assignUserTask('2251799813685310', { assignee: 'alice', allowOverride: false }, undefined);
    assert.equal((calls.at(-1) as { name: string; args: { assignee: string } }).args.assignee, 'alice');
    await runtime.updateUserTask('2251799813685310', { changeset: { priority: 90 } }, undefined);
    assert.equal((calls.at(-1) as { name: string; args: { changeset: { priority: number } } }).args.changeset.priority, 90);
    await runtime.unassignUserTask('2251799813685310', undefined);
    assert.equal((calls.at(-1) as { name: string }).name, 'unassignUserTask');

    await runtime.pinClock(1_700_000_000_000);
    assert.equal(calls.filter((c) => c.name === 'setClock').length, 2);
    await runtime.createProcessInstance({
      processDefinitionId: 'p',
      tenantId: '<default>',
      startInstructions: [{ elementId: 'task-2' }],
    });
    const startCall = calls.at(-1) as { kind: string; args: { startInstructions?: unknown[]; clock?: { pinnedAtMs?: number } } };
    assert.equal(startCall.kind, 'start');
    assert.deepEqual(startCall.args.startInstructions, [{ elementId: 'task-2' }]);

    const getHandle = client.workflow.getHandle;
    client.workflow.getHandle = (id) => ({
      ...getHandle(id),
      async executeUpdate(def) {
        throw new Error('update failed', { cause: { type: def.name === 'assignUserTask' ? 'UserTaskAlreadyAssigned' : 'UserTaskNotOpen' } });
      },
    });
    await rejects(runtime.assignUserTask('2251799813685310', { assignee: 'second', allowOverride: false }, undefined), 'ASSIGN', 'INVALID_STATE', /already assigned/);
    await rejects(runtime.completeUserTask('2251799813685310', {}, undefined), 'COMPLETE', 'NOT_FOUND', /no such user task/);
    client.workflow.getHandle = getHandle;
    assert.equal(startCall.args.clock?.pinnedAtMs, 1_700_000_000_000);

    await runtime.resetClock();
    const resetCalls = calls.filter((c) => c.name === 'setClock' && (c.args as { pinnedAtMs: number | null }).pinnedAtMs === null);
    assert.equal(resetCalls.length, 2);
  });

  test('conditional evaluation starts matching deployed conditional start events via /v2/conditionals/evaluation', async () => {
    const { store, calls } = await setup();
    const { createBpmnCompiler, createConditionalEvaluationService, createDeploymentService } = await import('@moabualruz/rice-flow-runtime-services');
    const { bpmnLanguages } = await import('@moabualruz/rice-flow-bpmn-temporal');
    const { conditionalStartProcess } = await import('../src/camunda/conformance/scenarios.ts');
    const { feel } = bpmnLanguages();
    const gatewayPort = {
      deliverMessage: async () => 'accepted' as const,
      startInstance: async (start: unknown) => void calls.push({ kind: 'start', args: start }),
      signal: async () => undefined,
    };
    const schedules = { upsert: async () => undefined, remove: async () => undefined, list: async () => [] as string[] };
    const deployments = createDeploymentService({ store, bpmn: createBpmnCompiler({ feel }), schedules });
    const conditionals = createConditionalEvaluationService({ store, gateway: gatewayPort });
    const runtime = createCamundaRuntimeAdapter({
      store,
      services: {
        deployments,
        conditionals,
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
          pumpOutcomes: async () => 0,
        },
        decide: async () => ({ decisionEvaluationKey: '1', output: null }),
      },
      gateway: gatewayPort,
      client: { workflow: { getHandle: () => ({}) } } as never,
    });
    const gateway = createGateway({
      auth: { anonymous: { subject: 'a', roles: ['admin'], namespaces: ['*'], tenants: ['*'] } },
      modules: [camundaModule({ store: store.projections, runtime })],
    });
    const port = (await gateway.listen()).port;
    try {
      const deployRes = await deployments.deploy({ resources: [{ name: 'rf-cond.bpmn', content: conditionalStartProcess('rf-cond') }], tenantId: '<default>' });
      const defKey = deployRes.deployments[0]?.processDefinition?.processDefinitionKey as string;

      const missing = await fetch(`http://127.0.0.1:${port}/v2/conditionals/evaluation`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ variables: { go: true }, processDefinitionKey: '1' }),
      });
      assert.equal(missing.status, 404);

      const noMatch = await fetch(`http://127.0.0.1:${port}/v2/conditionals/evaluation`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ variables: { go: false } }),
      });
      assert.equal(noMatch.status, 200);
      const noMatchBody = (await noMatch.json()) as { processInstances: unknown[] };
      assert.deepEqual(noMatchBody.processInstances, []);

      const match = await fetch(`http://127.0.0.1:${port}/v2/conditionals/evaluation`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ variables: { go: true }, processDefinitionKey: defKey }),
      });
      assert.equal(match.status, 200);
      const matchBody = (await match.json()) as {
        conditionalEvaluationKey: string;
        tenantId: string;
        processInstances: { processDefinitionKey: string; processInstanceKey: string }[];
      };
      assert.ok(matchBody.conditionalEvaluationKey);
      assert.equal(matchBody.tenantId, '<default>');
      assert.equal(matchBody.processInstances.length, 1);
      assert.equal(matchBody.processInstances[0].processDefinitionKey, defKey);
      assert.equal(calls.filter((c) => c.kind === 'start').length, 1);
    } finally {
      await gateway.close();
      await store.close();
    }
  });
});

test('create rejects non-empty tags before starting and accepts empty tags', async () => {
  const { runtime, calls } = await setup();
  const request = { processDefinitionId: 'p', tenantId: '<default>' };
  await assert.rejects(
    runtime.createProcessInstance({ ...request, tags: ['priority'] }),
    (error) => error instanceof GatewayError && error.status === 501 && /tags/i.test(error.detail),
  );
  assert.deepEqual(calls, []);
  assert.deepEqual((await runtime.createProcessInstance({ ...request, tags: [] })).tags, []);
});

test('awaitCompletion skips zero and absent deadlines and clears a pending timer on success', async (t) => {
  const { runtime } = await setup();
  const request = { processDefinitionId: 'p', tenantId: '<default>', awaitCompletion: true };
  const schedule = t.mock.method(globalThis, 'setTimeout');
  const clear = t.mock.method(globalThis, 'clearTimeout');
  await runtime.createProcessInstance(request);
  await runtime.createProcessInstance({ ...request, requestTimeout: 0 });
  assert.equal(schedule.mock.callCount(), 0);
  await runtime.createProcessInstance({ ...request, requestTimeout: 100 });
  assert.equal(schedule.mock.callCount(), 1);
  assert.equal(clear.mock.calls[0].arguments[0], schedule.mock.calls[0].result);
});

test('awaitCompletion times out only the wait and handles a later workflow failure', async (t) => {
  const { runtime, calls, client } = await setup();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let failWorkflow!: (reason: Error) => void;
  const handle = client.workflow.getHandle('test');
  handle.result = () =>
    new Promise((_, reject) => {
      failWorkflow = reject;
    });
  client.workflow.getHandle = () => handle;
  const result = runtime.createProcessInstance({ processDefinitionId: 'p', tenantId: '<default>', awaitCompletion: true, requestTimeout: 25 });
  await new Promise((resolve) => setImmediate(resolve));
  const outcome = result.catch((error: unknown) => error);
  t.mock.timers.tick(24);
  const pending = () => Promise.race([outcome, new Promise((resolve) => setImmediate(() => resolve('waiting')))]);
  assert.equal(await pending(), 'waiting');
  t.mock.timers.tick(1);
  const error = await pending();
  assert.ok(error instanceof GatewayError, 'expected a GatewayError at 25 ms');
  assert.equal(error.grpcCode, GrpcCode.DEADLINE_EXCEEDED);
  assert.equal(error.status, 504);
  const start = calls[0].args as { keyBlock: { start: string } };
  assert.ok(error.detail.includes(start.keyBlock.start));
  failWorkflow(new Error('late workflow failure'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    calls.map((call) => call.kind),
    ['start'],
  );
});

function shortPage(rows: Record<string, unknown>[], after?: string) {
  const index = Number(after ?? 0);
  const cursor = index + 1 < rows.length ? String(index + 1) : null;
  return { items: rows.slice(index, index + 1), page: { totalItems: rows.length, hasMoreTotalItems: false, startCursor: null, endCursor: cursor } };
}

test('clock reaches every page of both running states before any update', async () => {
  const { store, runtime, calls } = await setup();
  store.projections.search = async (entity, query) => {
    assert.equal(entity, 'processInstance');
    assert.equal(calls.length, 0);
    const keys = query.filter?.state === 'ACTIVE' ? ['11', '12'] : ['21', '22'];
    return shortPage(
      keys.map((processInstanceKey) => ({ processInstanceKey })),
      query.page?.after,
    );
  };
  await runtime.pinClock(123);
  assert.deepEqual(
    calls.map((call) => call.key?.slice(-2)),
    ['11', '12', '21', '22'],
  );
});

test('an instance that ends during the clock change does not keep the others from it', async () => {
  const { store, runtime, calls, client } = await setup();
  store.projections.search = async (_, query) => shortPage(query.filter?.state === 'ACTIVE' ? [{ processInstanceKey: '11' }, { processInstanceKey: '12' }] : [], query.page?.after);
  const { getHandle } = client.workflow;
  let failure: Error = new WorkflowNotFoundError('ended', '11', undefined);
  client.workflow.getHandle = (id) => ({ ...getHandle(id), ...(id.endsWith('11') ? { executeUpdate: async () => Promise.reject(failure) } : {}) });
  await runtime.pinClock(1);
  assert.deepEqual(
    calls.map((call) => call.key?.slice(-2)),
    ['12'],
  );
  failure = new Error('server away');
  await assert.rejects(runtime.pinClock(2), /server away/);
});

test('a requestTimeout longer than a timer can be does not end at once', async (t) => {
  const { runtime } = await setup();
  const schedule = t.mock.method(globalThis, 'setTimeout');
  await runtime.createProcessInstance({ processDefinitionId: 'p', tenantId: '<default>', awaitCompletion: true, requestTimeout: 2 ** 31 });
  assert.equal(schedule.mock.calls[0].arguments[1], 2 ** 31 - 1);
});

test('incident resolution collects every page before changing active incidents', async () => {
  const { store, runtime, calls } = await setup();
  store.projections.search = async (entity, query, options) => {
    assert.equal(entity, 'incident');
    assert.deepEqual(query.filter, { processInstanceKey: '1', state: 'ACTIVE' });
    assert.deepEqual(options?.tenantIds, ['t']);
    assert.equal(calls.length, 0);
    return shortPage([{ incidentKey: '8' }, { incidentKey: '9' }], query.page?.after);
  };
  await runtime.resolveProcessInstanceIncidents('1', ['t']);
  assert.deepEqual(
    calls.map((call) => (call.args as { incidentKey: string }).incidentKey),
    ['8', '9'],
  );
});

const decisionRequest = { decisionDefinitionKey: '5', variables: {}, tenantId: '<default>' };
async function decisionSetup(missing?: string) {
  const { store, runtime } = await setup();
  store.projections.get = async (entity, key) => {
    if (entity === 'decisionDefinition') return { ...decisionRequest, decisionDefinitionId: 'd' } as never;
    return key === missing ? undefined : ({ decisionEvaluationInstanceKey: key } as never);
  };
  store.projections.search = async (entity, query) => {
    assert.equal(entity, 'decisionInstance');
    assert.deepEqual(query.filter, { decisionEvaluationKey: '7' });
    assert.deepEqual(query.sort, [{ field: 'decisionEvaluationInstanceKey', order: 'ASC' }]);
    return shortPage([{ decisionEvaluationInstanceKey: '71' }, { decisionEvaluationInstanceKey: '72' }], query.page?.after);
  };
  return runtime;
}

test('decision evaluation loads every page in evaluation order', async () => {
  const runtime = await decisionSetup();
  const result = await runtime.evaluateDecision(decisionRequest);
  assert.deepEqual(
    result.evaluatedDecisions.map((row) => row.decisionEvaluationInstanceKey),
    ['71', '72'],
  );
});

test('decision evaluation fails when a later match cannot be loaded', async () => {
  const runtime = await decisionSetup('72');
  await assert.rejects(runtime.evaluateDecision(decisionRequest), /decision instance 72/i);
});

test('awaitCompletion waits past the timer limit and clears the last timer on completion', async (t) => {
  const { runtime, client } = await setup();
  const max = 2 ** 31 - 1;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const schedule = t.mock.method(globalThis, 'setTimeout');
  const clear = t.mock.method(globalThis, 'clearTimeout');
  const handle = client.workflow.getHandle('test');
  const value = await handle.result();
  client.workflow.getHandle = () => handle;
  const request = { processDefinitionId: 'p', tenantId: '<default>', awaitCompletion: true, requestTimeout: max + 25 };
  for (const complete of [false, true]) {
    let finish!: () => void;
    handle.result = () =>
      new Promise((resolve) => {
        finish = () => resolve(value);
      });
    const result = runtime.createProcessInstance(request).catch((error: unknown) => error);
    await new Promise((resolve) => setImmediate(resolve));
    const count = schedule.mock.callCount();
    const late = complete ? 10 : 0;
    t.mock.timers.tick(max + late);
    t.mock.timers.tick(24 - late);
    assert.equal(await Promise.race([result.then(() => 'ended'), new Promise((resolve) => setImmediate(() => resolve('waiting')))]), 'waiting');
    assert.equal(schedule.mock.callCount(), count + 1);
    assert.equal(schedule.mock.calls[count].arguments[1], 25 - late);
    if (complete) {
      finish();
      assert.deepEqual(((await result) as { variables: unknown }).variables, value.variables);
      assert.equal(clear.mock.calls.at(-1)?.arguments[0], schedule.mock.calls[count].result);
    } else {
      t.mock.timers.tick(1);
      const error = await result;
      assert.ok(error instanceof GatewayError && error.status === 504 && error.grpcCode === GrpcCode.DEADLINE_EXCEEDED);
    }
  }
});

test('a clock reset reaches starts on another adapter', async () => {
  const { runtime, peer, calls } = await setup();
  await runtime.pinClock(123);
  await peer.resetClock();
  await runtime.createProcessInstance({ processDefinitionId: 'p', tenantId: '<default>' });
  const start = calls.at(-1)?.args as { clock?: { pinnedAtMs?: number | null; revision?: number } };
  assert.equal(start.clock?.pinnedAtMs ?? null, null);
  assert.equal(start.clock?.revision, 2);
});

test('an accepted start keeps its definition before the first projection', async () => {
  const { runtime, store } = await setup();
  const key = '9000';
  await store.projections.write([{ entity: 'processDefinition', row: { ...definition, processDefinitionKey: key, version: 3 } as never }]);
  await runtime.createProcessInstance({ processDefinitionKey: key, tenantId: '<default>' });
  await store.projections.drainDefinition(key);
  assert.equal((await store.projections.get('processDefinition', key))?.state, 'DRAINING');
});

test('clock broadcasts carry increasing revisions across adapters', async () => {
  const { runtime, peer, calls } = await setup();
  await runtime.pinClock(123);
  await peer.resetClock();
  assert.deepEqual(
    calls.filter((c) => c.name === 'setClock').map((c) => (c.args as { revision: number }).revision),
    [1, 2],
  );
});

test('deployment text rejects invalid UTF-8', async () => {
  const { runtime } = await setup({ deployments: { deploy: async () => ({}) } as never });
  await assert.rejects(runtime.deploy([{ name: 'a.bpmn', content: Buffer.from([0xff]) }], 'tenant'), { status: 400 });
});
