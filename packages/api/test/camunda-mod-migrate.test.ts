import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { type BpmnIr, sealIr } from '@moabualruz/rice-flow-bpmn';
import { initialState, step } from '@moabualruz/rice-flow-bpmn-runtime';
import { createMemoryStore } from '@moabualruz/rice-flow-store/memory';
import { camundaModule, createCamundaRuntimeAdapter, createGateway, type RuntimeServicesHandle } from '../src/index.ts';

function buildIr(elements: readonly (Record<string, unknown> & { id: string })[], flows: readonly (Record<string, unknown> & { id: string })[]): BpmnIr {
  return sealIr({
    schema: 'rice-flow.bpmn-ir/1',
    bpmnProcessId: 'p',
    feel: { kind: 'feel', version: '1.3' },
    elements: [...elements].sort((a, b) => a.id.localeCompare(b.id)),
    flows: flows.map((f) => ({ ...f, scope: 'p' })).sort((a, b) => a.id.localeCompare(b.id)),
    scopes: [
      {
        id: 'p',
        kind: 'process',
        elements: elements.map((e) => String(e.id)).sort(),
        startEvents: elements
          .filter((e) => e.kind === 'startEvent')
          .map((e) => String(e.id))
          .sort(),
      },
    ],
    messages: [],
    signals: [],
    errors: [],
    escalations: [],
    dataObjects: [],
    dataStores: [],
    source: { format: 'bpmn', resourceSha256: '0'.repeat(64) },
  } as unknown as BpmnIr);
}

const sourceIr = buildIr(
  [
    { kind: 'startEvent', id: 's', scope: 'p', event: { type: 'none' } },
    { kind: 'task', id: 'a', scope: 'p', taskType: 'service', binding: { kind: 'job', mode: 'job', type: 'a', retries: 3, headers: {} }, io: { inputs: [], outputs: [] } },
    { kind: 'task', id: 'b', scope: 'p', taskType: 'service', binding: { kind: 'job', mode: 'job', type: 'b', retries: 3, headers: {} }, io: { inputs: [], outputs: [] } },
    { kind: 'endEvent', id: 'e', scope: 'p', event: { type: 'none' } },
  ],
  [
    { id: 'f1', source: 's', target: 'a' },
    { id: 'f2', source: 'a', target: 'e' },
    { id: 'f3', source: 'b', target: 'e' },
  ],
);

const targetIr = buildIr(
  [
    { kind: 'startEvent', id: 's', scope: 'p', event: { type: 'none' } },
    { kind: 'task', id: 'a2', scope: 'p', taskType: 'service', binding: { kind: 'job', mode: 'job', type: 'a', retries: 3, headers: {} }, io: { inputs: [], outputs: [] } },
    { kind: 'task', id: 'u2', scope: 'p', taskType: 'user', binding: { kind: 'userTask', headers: {} }, io: { inputs: [], outputs: [] } },
    { kind: 'endEvent', id: 'e', scope: 'p', event: { type: 'none' } },
  ],
  [
    { id: 'f1', source: 's', target: 'a2' },
    { id: 'f2', source: 'a2', target: 'e' },
    { id: 'f3', source: 'u2', target: 'e' },
  ],
);

const engineState = step(
  sourceIr,
  initialState(),
  { type: 'start', variables: {}, key: { start: '2251799813685300', end: '2251799813685999' } },
  {
    now: '2026-12-01T00:00:00.000Z',
    feel: { evaluate: () => undefined, resolveName: () => undefined, resolveText: () => '', resolveDuration: () => '' } as never,
  },
).state;

const taskAKey = Object.values(engineState.instances).find((i) => i.elementId === 'a')?.key as string;

const stubServices: RuntimeServicesHandle = {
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
  decide: async () => ({ decisionEvaluationKey: '1', output: null }),
};

async function setup(role: 'reader' | 'writer' = 'writer', tenants: string[] = ['tenant-a']) {
  const store = createMemoryStore();
  await store.projections.write([
    {
      entity: 'processDefinition',
      row: {
        name: 'p',
        resourceName: 'p.bpmn',
        version: 1,
        versionTag: null,
        processDefinitionId: 'p',
        tenantId: 'tenant-a',
        processDefinitionKey: '2251799813685250',
        hasStartForm: false,
        state: 'ACTIVE',
        irSha256: sourceIr.sha256,
        ir: sourceIr as never,
        xml: '<definitions/>',
      } as never,
    },
    {
      entity: 'processDefinition',
      row: {
        name: 'p',
        resourceName: 'p-v2.bpmn',
        version: 2,
        versionTag: null,
        processDefinitionId: 'p',
        tenantId: 'tenant-a',
        processDefinitionKey: '2251799813685251',
        hasStartForm: false,
        state: 'ACTIVE',
        irSha256: targetIr.sha256,
        ir: targetIr as never,
        xml: '<definitions/>',
      } as never,
    },
    {
      entity: 'processDefinition',
      row: {
        name: 'other',
        resourceName: 'other.bpmn',
        version: 1,
        versionTag: null,
        processDefinitionId: 'other',
        tenantId: 'tenant-b',
        processDefinitionKey: '2251799813685252',
        hasStartForm: false,
        state: 'ACTIVE',
        irSha256: targetIr.sha256,
        ir: targetIr as never,
        xml: '<definitions/>',
      } as never,
    },
  ]);

  await store.seedRows([
    {
      entity: 'processInstance',
      row: {
        processDefinitionId: 'p',
        processDefinitionName: 'p',
        processDefinitionVersion: 1,
        processDefinitionVersionTag: null,
        startDate: '2026-12-01T00:00:00.000Z',
        endDate: null,
        state: 'ACTIVE',
        suspendedDate: null,
        hasIncident: false,
        tenantId: 'tenant-a',
        processInstanceKey: '2251799813685300',
        processDefinitionKey: '2251799813685250',
        parentProcessInstanceKey: null,
        parentElementInstanceKey: null,
        rootProcessInstanceKey: '2251799813685300',
        tags: [],
        businessId: null,
      },
    },
    {
      entity: 'processInstance',
      row: {
        processDefinitionId: 'p',
        processDefinitionName: 'p',
        processDefinitionVersion: 1,
        processDefinitionVersionTag: null,
        startDate: '2026-12-01T00:00:00.000Z',
        endDate: '2026-12-01T00:01:00.000Z',
        state: 'COMPLETED',
        suspendedDate: null,
        hasIncident: false,
        tenantId: 'tenant-a',
        processInstanceKey: '2251799813685301',
        processDefinitionKey: '2251799813685250',
        parentProcessInstanceKey: null,
        parentElementInstanceKey: null,
        rootProcessInstanceKey: '2251799813685301',
        tags: [],
        businessId: null,
      },
    },
  ]);

  const updates: { key: string; name: string; args: unknown }[] = [];
  const client = {
    workflow: {
      getHandle: (workflowId: string) => ({
        signal: async () => undefined,
        query: async () => ({ engine: engineState, sequence: 1, runs: 1 }),
        executeUpdate: async (def: { name: string }, opts: { args: unknown[] }) => {
          updates.push({ key: workflowId, name: def.name, args: opts.args[0] });
          return { accepted: true, sequence: 2 };
        },
        result: async () => ({ processInstanceKey: workflowId, outcome: 'completed', variables: {} }),
      }),
    },
  };
  const runtime = createCamundaRuntimeAdapter({
    store,
    services: stubServices,
    gateway: { startInstance: async () => undefined, deliverMessage: async () => 'accepted', signal: async () => undefined },
    client: client as never,
  });
  const gateway = createGateway({
    auth: { anonymous: { subject: 'caller', roles: [role], namespaces: ['*'], tenants } },
    modules: [camundaModule({ store: store.projections, runtime })],
  });
  const port = (await gateway.listen()).port;
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, contentType: response.headers.get('content-type'), text, body: text ? (JSON.parse(text) as Record<string, unknown>) : undefined };
  };
  return {
    post,
    updates,
    close: async () => {
      await gateway.close();
      await store.close();
    },
  };
}

describe('Camunda 8.10 instance modification and migration', () => {
  test('modification converts instructions, validates with engine state, and sends modify Temporal update', async () => {
    const app = await setup();
    try {
      const ok = await app.post('/v2/process-instances/2251799813685300/modification', {
        operationReference: 7,
        activateInstructions: [{ elementId: 'b', ancestorElementInstanceKey: '-1', variableInstructions: [{ variables: { flag: true } }] }],
        moveInstructions: [
          {
            sourceElementInstruction: { sourceType: 'byKey', sourceElementInstanceKey: taskAKey },
            targetElementId: 'b',
            ancestorScopeInstruction: { ancestorScopeType: 'inferred' },
          },
        ],
        terminateInstructions: [{ elementInstanceKey: taskAKey }],
      });
      assert.equal(ok.status, 204);
      assert.equal(ok.text, '');
      assert.equal(ok.contentType, 'application/json');
      assert.equal(app.updates.length, 1);
      assert.equal(app.updates[0]?.key, 'pi-2251799813685300');
      assert.equal(app.updates[0]?.name, 'modify');
      assert.deepEqual((app.updates[0]?.args as { plan?: unknown } | undefined)?.plan, {
        activate: [{ elementId: 'b', ancestorElementInstanceKey: '-1', variables: [{ variables: { flag: true } }] }],
        move: [{ source: { elementInstanceKey: taskAKey }, targetElementId: 'b', ancestor: { kind: 'inferred' } }],
        terminate: [{ elementInstanceKey: taskAKey }],
      });
    } finally {
      await app.close();
    }
  });

  test('modification rejects invalid instruction shapes, bad keys, and engine plan problems without sending an update', async () => {
    const app = await setup();
    try {
      const unknownField = await app.post('/v2/process-instances/2251799813685300/modification', { extra: true });
      assert.equal(unknownField.status, 400);

      const bothTerminate = await app.post('/v2/process-instances/2251799813685300/modification', {
        terminateInstructions: [{ elementId: 'a', elementInstanceKey: taskAKey }],
      });
      assert.equal(bothTerminate.status, 400);
      assert.equal(bothTerminate.body?.title, 'INVALID_ARGUMENT');

      const badSource = await app.post('/v2/process-instances/2251799813685300/modification', {
        moveInstructions: [{ sourceElementInstruction: { sourceType: 'byId', sourceElementInstanceKey: '1' }, targetElementId: 'b' }],
      });
      assert.equal(badSource.status, 400);

      const invalidElement = await app.post('/v2/process-instances/2251799813685300/modification', {
        activateInstructions: [{ elementId: 'does_not_exist' }],
      });
      assert.equal(invalidElement.status, 400);
      assert.equal(invalidElement.body?.title, 'INVALID_ARGUMENT');
      assert.match(String(invalidElement.body?.detail), /does_not_exist/);

      const completed = await app.post('/v2/process-instances/2251799813685301/modification', {
        activateInstructions: [{ elementId: 'b' }],
      });
      assert.equal(completed.status, 404);
      assert.equal(completed.body?.title, 'NOT_FOUND');
      assert.equal(app.updates.length, 0);
    } finally {
      await app.close();
    }
  });

  test('migration validates mappings against source/target IR, prevents cross-tenant targets, and sends migrate update', async () => {
    const app = await setup('writer', ['*']);
    try {
      const ok = await app.post('/v2/process-instances/2251799813685300/migration', {
        targetProcessDefinitionKey: '2251799813685251',
        mappingInstructions: [{ sourceElementId: 'a', targetElementId: 'a2' }],
        operationReference: 11,
      });
      assert.equal(ok.status, 204);
      assert.equal(ok.text, '');
      assert.equal(app.updates.length, 1);
      assert.equal(app.updates[0]?.name, 'migrate');
      assert.equal((app.updates[0]?.args as Record<string, unknown> | undefined)?.targetProcessDefinitionVersion, 2);
      assert.deepEqual((app.updates[0]?.args as Record<string, unknown> | undefined)?.plan, {
        targetIrSha256: targetIr.sha256,
        mappings: [{ sourceElementId: 'a', targetElementId: 'a2' }],
      });

      const unmapped = await app.post('/v2/process-instances/2251799813685300/migration', {
        targetProcessDefinitionKey: '2251799813685251',
        mappingInstructions: [],
      });
      assert.equal(unmapped.status, 400);
      assert.equal(unmapped.body?.title, 'INVALID_ARGUMENT');

      const incompatible = await app.post('/v2/process-instances/2251799813685300/migration', {
        targetProcessDefinitionKey: '2251799813685251',
        mappingInstructions: [{ sourceElementId: 'a', targetElementId: 'u2' }],
      });
      assert.equal(incompatible.status, 400);
      assert.equal(incompatible.body?.title, 'INVALID_ARGUMENT');

      const crossTenantTarget = await app.post('/v2/process-instances/2251799813685300/migration', {
        targetProcessDefinitionKey: '2251799813685252',
        mappingInstructions: [{ sourceElementId: 'a', targetElementId: 'a2' }],
      });
      assert.equal(crossTenantTarget.status, 404);
      assert.equal(crossTenantTarget.body?.title, 'NOT_FOUND');

      const missingBodyFields = await app.post('/v2/process-instances/2251799813685300/migration', {});
      assert.equal(missingBodyFields.status, 400);
      assert.equal(app.updates.length, 1);
    } finally {
      await app.close();
    }
  });

  test('modification and migration enforce writer role', async () => {
    const app = await setup('reader');
    try {
      const mod = await app.post('/v2/process-instances/2251799813685300/modification', {});
      assert.equal(mod.status, 403);
      const mig = await app.post('/v2/process-instances/2251799813685300/migration', {
        targetProcessDefinitionKey: '2251799813685251',
        mappingInstructions: [],
      });
      assert.equal(mig.status, 403);
    } finally {
      await app.close();
    }
  });
});
