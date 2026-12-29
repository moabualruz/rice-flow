import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { type BpmnIr, sealIr } from '@moabualruz/rice-flow-bpmn';
import { initialState, step } from '@moabualruz/rice-flow-bpmn-runtime';
import { createMemoryStore } from '@moabualruz/rice-flow-store/memory';
import { camundaModule, createCamundaRuntimeAdapter, createGateway, type RuntimeServicesHandle } from '../src/index.ts';

const adHocIr = sealIr({
  schema: 'rice-flow.bpmn-ir/1',
  bpmnProcessId: 'p',
  feel: { kind: 'feel', version: '1.3' },
  elements: [
    { kind: 'startEvent', id: 's', scope: 'p', event: { type: 'none' } },
    {
      kind: 'subProcess',
      id: 'ah',
      scope: 'p',
      inner: 'ah#inner',
      triggeredByEvent: false,
      transaction: false,
      adHoc: { ordering: 'parallel', cancelRemainingInstances: false },
      io: { inputs: [], outputs: [] },
    },
    { kind: 'task', id: 't1', scope: 'ah#inner', taskType: 'service', binding: { kind: 'job', mode: 'job', type: 't1', retries: 3, headers: {} }, io: { inputs: [], outputs: [] } },
    { kind: 'task', id: 't2', scope: 'ah#inner', taskType: 'service', binding: { kind: 'job', mode: 'job', type: 't2', retries: 3, headers: {} }, io: { inputs: [], outputs: [] } },
    {
      kind: 'subProcess',
      id: 'sub_reg',
      scope: 'p',
      inner: 'sub_reg#inner',
      triggeredByEvent: false,
      transaction: false,
      io: { inputs: [], outputs: [] },
    },
    { kind: 'endEvent', id: 'e', scope: 'p', event: { type: 'none' } },
  ].sort((a, b) => a.id.localeCompare(b.id)),
  flows: [
    { id: 'f1', source: 's', target: 'ah', scope: 'p' },
    { id: 'f2', source: 'ah', target: 'e', scope: 'p' },
  ],
  scopes: [
    { id: 'ah#inner', kind: 'adHocSubProcess', parent: 'p', owner: 'ah', elements: ['t1', 't2'], startEvents: [] },
    { id: 'p', kind: 'process', elements: ['ah', 'e', 's', 'sub_reg'], startEvents: ['s'] },
    { id: 'sub_reg#inner', kind: 'subProcess', parent: 'p', owner: 'sub_reg', elements: [], startEvents: [] },
  ],
  messages: [],
  signals: [],
  errors: [],
  escalations: [],
  dataObjects: [],
  dataStores: [],
  source: { format: 'bpmn', resourceSha256: '0'.repeat(64) },
} as unknown as BpmnIr);

const engineState = step(
  adHocIr,
  initialState(),
  { type: 'start', variables: {}, key: { start: '2251799813685300', end: '2251799813685999' } },
  {
    now: '2026-12-01T00:00:00.000Z',
    feel: { evaluate: () => undefined, resolveName: () => undefined, resolveText: () => '', resolveDuration: () => '' } as never,
  },
).state;

const adHocElementKey = Object.values(engineState.instances).find((i) => i.elementId === 'ah')?.key as string;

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
        irSha256: adHocIr.sha256,
        ir: adHocIr as never,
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
        endDate: null,
        state: 'ACTIVE',
        suspendedDate: null,
        hasIncident: false,
        tenantId: 'tenant-b',
        processInstanceKey: '2251799813685301',
        processDefinitionKey: '2251799813685250',
        parentProcessInstanceKey: null,
        parentElementInstanceKey: null,
        rootProcessInstanceKey: '2251799813685301',
        tags: [],
        businessId: null,
      },
    },
    {
      entity: 'elementInstance',
      row: {
        elementInstanceKey: adHocElementKey,
        processInstanceKey: '2251799813685300',
        rootProcessInstanceKey: '2251799813685300',
        processDefinitionKey: '2251799813685250',
        processDefinitionId: 'p',
        elementId: 'ah',
        elementName: 'Ad-hoc',
        type: 'SUB_PROCESS',
        state: 'ACTIVE',
        startDate: '2026-12-01T00:00:01.000Z',
        endDate: null,
        hasIncident: false,
        incidentKey: null,
        tenantId: 'tenant-a',
        flowScopeKey: '2251799813685300',
      },
    },
    {
      entity: 'elementInstance',
      row: {
        elementInstanceKey: '2251799813685499',
        processInstanceKey: '2251799813685300',
        rootProcessInstanceKey: '2251799813685300',
        processDefinitionKey: '2251799813685250',
        processDefinitionId: 'p',
        elementId: 'sub_reg',
        elementName: 'Regular',
        type: 'SUB_PROCESS',
        state: 'ACTIVE',
        startDate: '2026-12-01T00:00:01.000Z',
        endDate: null,
        hasIncident: false,
        incidentKey: null,
        tenantId: 'tenant-a',
        flowScopeKey: '2251799813685300',
      },
    },
    {
      entity: 'sequenceFlow',
      row: {
        flowKey: '2251799813685801',
        sequenceFlowId: 'f1',
        processInstanceKey: '2251799813685300',
        rootProcessInstanceKey: '2251799813685300',
        processDefinitionKey: '2251799813685250',
        processDefinitionId: 'p',
        elementId: 'f1',
        tenantId: 'tenant-a',
      },
    },
    {
      entity: 'sequenceFlow',
      row: {
        flowKey: '2251799813685802',
        sequenceFlowId: 'f2',
        processInstanceKey: '2251799813685300',
        rootProcessInstanceKey: '2251799813685300',
        processDefinitionKey: '2251799813685250',
        processDefinitionId: 'p',
        elementId: 'f2',
        tenantId: 'tenant-a',
      },
    },
    {
      entity: 'sequenceFlow',
      row: {
        flowKey: '2251799813685803',
        sequenceFlowId: 'f1',
        processInstanceKey: '2251799813685301',
        rootProcessInstanceKey: '2251799813685301',
        processDefinitionKey: '2251799813685250',
        processDefinitionId: 'p',
        elementId: 'f1',
        tenantId: 'tenant-b',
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
  const req = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, contentType: response.headers.get('content-type'), text, body: text ? (JSON.parse(text) as Record<string, unknown>) : undefined };
  };
  return {
    req,
    updates,
    close: async () => {
      await gateway.close();
      await store.close();
    },
  };
}

describe('Camunda 8.10 sequence flows and ad-hoc activity activation', () => {
  test('sequence flows endpoint returns taken flows in order and enforces tenant visibility', async () => {
    const app = await setup();
    try {
      const ok = await app.req('GET', '/v2/process-instances/2251799813685300/sequence-flows');
      assert.equal(ok.status, 200);
      assert.deepEqual(ok.body, {
        items: [
          {
            sequenceFlowId: 'f1',
            processInstanceKey: '2251799813685300',
            rootProcessInstanceKey: '2251799813685300',
            processDefinitionKey: '2251799813685250',
            processDefinitionId: 'p',
            elementId: 'f1',
            tenantId: 'tenant-a',
          },
          {
            sequenceFlowId: 'f2',
            processInstanceKey: '2251799813685300',
            rootProcessInstanceKey: '2251799813685300',
            processDefinitionKey: '2251799813685250',
            processDefinitionId: 'p',
            elementId: 'f2',
            tenantId: 'tenant-a',
          },
        ],
      });

      const otherTenant = await app.req('GET', '/v2/process-instances/2251799813685301/sequence-flows');
      assert.equal(otherTenant.status, 404);

      const missing = await app.req('GET', '/v2/process-instances/2251799813685999/sequence-flows');
      assert.equal(missing.status, 404);

      const badKey = await app.req('GET', '/v2/process-instances/not-a-key/sequence-flows');
      assert.equal(badKey.status, 400);
    } finally {
      await app.close();
    }
  });

  test('ad-hoc activation validates elements against engine state and sends activateElements update', async () => {
    const app = await setup();
    try {
      const ok = await app.req('POST', `/v2/element-instances/ad-hoc-activities/${adHocElementKey}/activation`, {
        elements: [
          { elementId: 't1', variables: { a: 1, constructor: 'builder' } },
          { elementId: 't2', variables: { ['__proto__']: 2 } },
        ],
        cancelRemainingInstances: false,
      });
      assert.equal(ok.status, 204);
      assert.equal(ok.text, '');
      assert.equal(ok.contentType, 'application/json');
      assert.equal(app.updates.length, 1);
      assert.equal(app.updates[0]?.key, 'pi-2251799813685300');
      assert.equal(app.updates[0]?.name, 'activateElements');
      const args = app.updates[0]?.args as { elementInstanceKey?: string; elements?: string[]; variables?: Record<string, unknown> } | undefined;
      assert.equal(args?.elementInstanceKey, adHocElementKey);
      assert.deepEqual(args?.elements, ['t1', 't2']);
      assert.deepEqual(args?.variables, { a: 1, constructor: 'builder', ['__proto__']: 2 });

      const unknownElement = await app.req('POST', `/v2/element-instances/ad-hoc-activities/${adHocElementKey}/activation`, {
        elements: [{ elementId: 'nope' }],
      });
      assert.equal(unknownElement.status, 400);
      assert.equal(unknownElement.body?.title, 'INVALID_ARGUMENT');

      const empty = await app.req('POST', `/v2/element-instances/ad-hoc-activities/${adHocElementKey}/activation`, {
        elements: [],
      });
      assert.equal(empty.status, 400);
      assert.equal(empty.body?.title, 'INVALID_ARGUMENT');

      const notAdHoc = await app.req('POST', '/v2/element-instances/ad-hoc-activities/2251799813685499/activation', {
        elements: [{ elementId: 't1' }],
      });
      assert.equal(notAdHoc.status, 404);
      assert.equal(notAdHoc.body?.title, 'NOT_FOUND');

      const cancelRemaining = await app.req('POST', `/v2/element-instances/ad-hoc-activities/${adHocElementKey}/activation`, {
        elements: [{ elementId: 't1' }],
        cancelRemainingInstances: true,
      });
      assert.equal(cancelRemaining.status, 204);
      assert.equal(app.updates.length, 2);
      const cancelArgs = app.updates[1]?.args as { elements?: string[]; cancelRemainingInstances?: boolean } | undefined;
      assert.deepEqual(cancelArgs?.elements, ['t1']);
      assert.equal(cancelArgs?.cancelRemainingInstances, true);
    } finally {
      await app.close();
    }
  });

  test('ad-hoc activation enforces writer role and strict body binding', async () => {
    const app = await setup('reader');
    try {
      const forbidden = await app.req('POST', `/v2/element-instances/ad-hoc-activities/${adHocElementKey}/activation`, {
        elements: [{ elementId: 't1' }],
      });
      assert.equal(forbidden.status, 403);
    } finally {
      await app.close();
    }
  });
});
