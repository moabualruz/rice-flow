import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { type BpmnIr, sealIr, type UnsealedBpmnIr } from '@moabualruz/rice-flow-bpmn';
import { start as engineStart, step as engineStep, fromFeelEvaluator } from '@moabualruz/rice-flow-bpmn-runtime';
import { bpmnCompilerLanguages } from '@moabualruz/rice-flow-bpmn-temporal';
import { context as feelContext, fromJson, parseDateTime, toJson } from '@moabualruz/rice-flow-feel';
import { createBpmnCompiler, createDeploymentService } from '@moabualruz/rice-flow-runtime-services';
import type { RiceFlowStore } from '@moabualruz/rice-flow-store';
import { createMemoryStore } from '@moabualruz/rice-flow-store/memory';
import { createGateway, createRiceFlowPorts, type Gateway, type Principal, riceFlowModule, sha256Hex, startUnifiedServer, type UnifiedServer } from '../src/index.ts';

const evaluator = { id: 'test-feel', version: '0.0.0', implementationDigest: '0'.repeat(64) };
const minimal: UnsealedBpmnIr = {
  schema: 'rice-flow.bpmn-ir/1',
  bpmnProcessId: 'p',
  feel: evaluator,
  elements: [
    { kind: 'endEvent', id: 'e', scope: 'p', event: { type: 'none' } },
    { kind: 'startEvent', id: 's', scope: 'p', event: { type: 'none' } },
  ],
  flows: [{ id: 'f', scope: 'p', source: 's', target: 'e', isDefault: false }],
  scopes: [{ id: 'p', kind: 'process', elements: ['e', 's'], startEvents: ['s'] }],
  dataObjects: [],
  dataStores: [],
  messages: [],
  signals: [],
  errors: [],
  escalations: [],
  source: { format: 'bpmn', resourceSha256: 'a'.repeat(64) },
} as unknown as UnsealedBpmnIr;

const reader: Principal = { subject: 'r', roles: ['reader'], namespaces: [], tenants: ['<default>'] };

describe('/rice-flow/v1', () => {
  let gateway: Gateway;
  let base: string;
  before(async () => {
    gateway = createGateway({
      auth: { apiKeys: [{ sha256: sha256Hex('r'), principal: reader }] },
      modules: [
        riceFlowModule({
          definitions: {
            getProcessDefinitionIr: async (key) =>
              key === '2251799813685249' ? { ir: sealIr(minimal), tenantId: '<default>' } : key === '7' ? { ir: {}, tenantId: 'other' } : undefined,
          },
          converter: { convert: async (request) => ({ target: request.target, content: request.content.toUpperCase(), losses: [{ code: 'lossy', message: 'x' }] }) },
        }),
      ],
    });
    base = `http://127.0.0.1:${(await gateway.listen()).port}`;
  });
  after(() => gateway.close());

  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, { method: 'POST', headers: { authorization: 'Bearer r', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const get = (path: string) => fetch(`${base}${path}`, { headers: { authorization: 'Bearer r' } });

  test('validates an IR and reports its canonical hash', async () => {
    const sealed = sealIr(minimal);
    const ok = (await (await post('/rice-flow/v1/ir/validation', sealed)).json()) as { valid: boolean; sha256: string; sealed: boolean; diagnostics: unknown[] };
    assert.deepEqual(ok.diagnostics, []);
    assert.equal(ok.valid, true);
    assert.equal(ok.sha256, sealed.sha256);
    assert.equal(ok.sealed, true);
    const broken = (await (await post('/rice-flow/v1/ir/validation', { ...sealed, schema: 'nope' })).json()) as { valid: boolean; sealed: boolean };
    assert.equal(broken.valid, false);
    assert.equal(broken.sealed, false);
  });

  test('serves a deployed IR with tenant checks', async () => {
    assert.equal(((await (await get('/rice-flow/v1/process-definitions/2251799813685249/ir')).json()) as { bpmnProcessId: string }).bpmnProcessId, 'p');
    assert.equal((await get('/rice-flow/v1/process-definitions/7/ir')).status, 403);
    assert.equal((await get('/rice-flow/v1/process-definitions/8/ir')).status, 404);
  });

  test('delegates conversion and validates its request', async () => {
    const result = (await (await post('/rice-flow/v1/conversions', { source: 'camunda7', target: 'camunda8', content: 'abc' })).json()) as { content: string; losses: unknown[] };
    assert.equal(result.content, 'ABC');
    assert.equal(result.losses.length, 1);
    assert.equal((await post('/rice-flow/v1/conversions', { source: 'docx', target: 'camunda8', content: 'abc' })).status, 400);
  });

  test('an unconfigured port answers 501 with a problem detail', async () => {
    const response = await get('/rice-flow/v1/conformance');
    assert.equal(response.status, 501);
    assert.equal(response.headers.get('content-type'), 'application/problem+json');
    assert.equal((await post('/rice-flow/v1/migration-plans/validation', {})).status, 501);
  });
});

const C8_SERVICE_V1 = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="defs-v1" targetNamespace="http://rice-flow.test">
  <bpmn:process id="order" name="Order V1" isExecutable="true">
    <bpmn:startEvent id="start"><bpmn:outgoing>f1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:serviceTask id="charge" name="Charge">
      <bpmn:extensionElements><zeebe:taskDefinition type="charge-card" retries="3" /></bpmn:extensionElements>
      <bpmn:incoming>f1</bpmn:incoming><bpmn:outgoing>f2</bpmn:outgoing>
    </bpmn:serviceTask>
    <bpmn:endEvent id="end"><bpmn:incoming>f2</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="charge" />
    <bpmn:sequenceFlow id="f2" sourceRef="charge" targetRef="end" />
  </bpmn:process>
</bpmn:definitions>`;

const C8_SERVICE_V2 = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="defs-v2" targetNamespace="http://rice-flow.test">
  <bpmn:process id="order" name="Order V2" isExecutable="true">
    <bpmn:startEvent id="start"><bpmn:outgoing>f1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:serviceTask id="chargeV2" name="Charge V2">
      <bpmn:extensionElements><zeebe:taskDefinition type="charge-card-v2" retries="5" /></bpmn:extensionElements>
      <bpmn:incoming>f1</bpmn:incoming><bpmn:outgoing>f2</bpmn:outgoing>
    </bpmn:serviceTask>
    <bpmn:endEvent id="end"><bpmn:incoming>f2</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="chargeV2" />
    <bpmn:sequenceFlow id="f2" sourceRef="chargeV2" targetRef="end" />
  </bpmn:process>
</bpmn:definitions>`;

const C8_USERTASK_V2 = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="defs-u2" targetNamespace="http://rice-flow.test">
  <bpmn:process id="order" name="Order User V2" isExecutable="true">
    <bpmn:startEvent id="start"><bpmn:outgoing>f1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:userTask id="approve" name="Approve">
      <bpmn:extensionElements><zeebe:userTask /></bpmn:extensionElements>
      <bpmn:incoming>f1</bpmn:incoming><bpmn:outgoing>f2</bpmn:outgoing>
    </bpmn:userTask>
    <bpmn:endEvent id="end"><bpmn:incoming>f2</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="approve" />
    <bpmn:sequenceFlow id="f2" sourceRef="approve" targetRef="end" />
  </bpmn:process>
</bpmn:definitions>`;

const C7_SAMPLE = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:camunda="http://camunda.org/schema/1.0/bpmn" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" id="defs-c7" targetNamespace="http://rice-flow.test">
  <bpmn:process id="c7proc" isExecutable="true">
    <bpmn:startEvent id="start"><bpmn:outgoing>f1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:exclusiveGateway id="gw"><bpmn:incoming>f1</bpmn:incoming><bpmn:outgoing>yes</bpmn:outgoing><bpmn:outgoing>no</bpmn:outgoing></bpmn:exclusiveGateway>
    <bpmn:serviceTask id="work" camunda:type="external" camunda:topic="c7-worker"><bpmn:incoming>yes</bpmn:incoming><bpmn:outgoing>f2</bpmn:outgoing></bpmn:serviceTask>
    <bpmn:endEvent id="endYes"><bpmn:incoming>f2</bpmn:incoming></bpmn:endEvent>
    <bpmn:endEvent id="endNo"><bpmn:incoming>no</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="gw" />
    <bpmn:sequenceFlow id="yes" sourceRef="gw" targetRef="work">
      <bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">\${amount > 100}</bpmn:conditionExpression>
    </bpmn:sequenceFlow>
    <bpmn:sequenceFlow id="no" sourceRef="gw" targetRef="endNo">
      <bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">\${amount &lt;= 100}</bpmn:conditionExpression>
    </bpmn:sequenceFlow>
    <bpmn:sequenceFlow id="f2" sourceRef="work" targetRef="endYes" />
  </bpmn:process>
</bpmn:definitions>`;

const PLAIN_BPMN = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="defs-plain" targetNamespace="http://rice-flow.test">
  <bpmn:process id="plainProc" isExecutable="true">
    <bpmn:startEvent id="start"><bpmn:outgoing>f1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:manualTask id="step"><bpmn:incoming>f1</bpmn:incoming><bpmn:outgoing>f2</bpmn:outgoing></bpmn:manualTask>
    <bpmn:endEvent id="end"><bpmn:incoming>f2</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="step" />
    <bpmn:sequenceFlow id="f2" sourceRef="step" targetRef="end" />
  </bpmn:process>
</bpmn:definitions>`;

const BOUNDED_MODEL = {
  schema: 'rice-flow.workflow-model/1',
  modelId: 'rice.order.bounded',
  revision: 1,
  baseRevision: 0,
  profile: { id: 'rice-flow-bounded-v1', configurationVersion: 1 },
  dependencies: {
    operationCatalog: { id: 'rice-flow.operations', version: '1.0.0' },
    inputSchema: { id: 'rice.order.input', version: '1.0.0' },
    decisionReleases: [],
  },
  inputs: [{ name: 'orderId', type: 'string', factPath: 'order.id', required: true, nullable: false, unknown: 'error' }],
  start: 'start',
  nodes: [
    { id: 'start', kind: 'start' },
    {
      id: 'reserve',
      kind: 'action',
      operation: { id: 'op.reserve', version: '1.0.0' },
      inputs: [{ name: 'orderId', type: 'string', source: { kind: 'input', input: 'orderId' } }],
      idempotencyBinding: 'orderId',
    },
    { id: 'done', kind: 'end', disposition: 'successful' },
  ],
  edges: [
    { id: 'e1', from: 'start', to: 'reserve', kind: 'next' },
    { id: 'e2', from: 'reserve', to: 'done', kind: 'next' },
  ],
};

describe('/rice-flow/v1 real ports (createRiceFlowPorts)', () => {
  let store: RiceFlowStore;
  let gateway: Gateway;
  let base: string;
  let defaultV1Key: string;
  let defaultV2Key: string;
  let userTaskV2Key: string;
  let acmeV1Key: string;
  const acmeReader: Principal = { subject: 'acme-r', roles: ['reader'], namespaces: ['ns-acme'], tenants: ['acme'] };

  before(async () => {
    store = createMemoryStore();
    const { feel, languages } = bpmnCompilerLanguages();
    const deployments = createDeploymentService({
      store,
      bpmn: createBpmnCompiler({ feel, languages }),
      schedules: { list: async () => [], upsert: async () => {}, remove: async () => {} },
    });
    const d1 = await deployments.deploy({ resources: [{ name: 'order-v1.bpmn', content: C8_SERVICE_V1 }], tenantId: '<default>' });
    const d2 = await deployments.deploy({ resources: [{ name: 'order-v2.bpmn', content: C8_SERVICE_V2 }], tenantId: '<default>' });
    const d3 = await deployments.deploy({ resources: [{ name: 'order-user.bpmn', content: C8_USERTASK_V2 }], tenantId: '<default>' });
    const dAcme = await deployments.deploy({ resources: [{ name: 'order-acme.bpmn', content: C8_SERVICE_V1 }], tenantId: 'acme' });

    const defKey = (res: Awaited<ReturnType<typeof deployments.deploy>>) => {
      const proc = res.deployments.find((item) => item.processDefinition !== null)?.processDefinition;
      if (!proc) throw new Error('expected processDefinition deployment');
      return proc.processDefinitionKey;
    };
    defaultV1Key = defKey(d1);
    defaultV2Key = defKey(d2);
    userTaskV2Key = defKey(d3);
    acmeV1Key = defKey(dAcme);

    const row = (await store.projections.get('processDefinition', defaultV1Key)) as { ir: BpmnIr };
    const env = {
      now: '2026-12-01T00:00:00.000Z',
      feel: fromFeelEvaluator(feel, {
        toJson,
        context: (vars) => feelContext(Object.entries(vars).map(([k, v]) => [k, fromJson(v)] as const)),
        dateTime: (iso) => {
          const dt = parseDateTime(iso);
          if (!dt) throw new Error(`invalid dateTime: ${iso}`);
          return dt;
        },
      }),
    };
    const started = engineStart(row.ir, { type: 'start', variables: {}, key: { start: '9001', end: '9500' } }, env);
    const records1 = started.commands.flatMap((c) => (c.type === 'project' ? c.records : []));
    await store.projections.apply(records1, {
      processDefinitionKey: defaultV1Key,
      processDefinitionId: 'order',
      processDefinitionVersion: 1,
      processDefinitionName: 'Order V1',
      tenantId: '<default>',
      at: '2026-12-01T00:00:00.000Z',
    });

    const completedStart = engineStart(row.ir, { type: 'start', variables: {}, key: { start: '10001', end: '10500' } }, env);
    const jobKey = Object.keys(completedStart.state.jobs)[0];
    if (!jobKey) throw new Error('expected active job for completed test instance');
    const completedDone = engineStep(row.ir, completedStart.state, { type: 'jobCompleted', jobKey, payload: {} }, { ...env, now: '2026-12-01T00:01:00.000Z' });
    const records3 = [...completedStart.commands, ...completedDone.commands].flatMap((c) => (c.type === 'project' ? c.records : []));
    await store.projections.apply(records3, {
      processDefinitionKey: defaultV1Key,
      processDefinitionId: 'order',
      processDefinitionVersion: 1,
      processDefinitionName: 'Order V1',
      tenantId: '<default>',
      at: '2026-12-01T00:01:00.000Z',
    });

    gateway = createGateway({
      auth: {
        apiKeys: [
          { sha256: sha256Hex('r'), principal: reader },
          { sha256: sha256Hex('acme'), principal: acmeReader },
        ],
      },
      modules: [riceFlowModule(createRiceFlowPorts({ store }))],
    });
    base = `http://127.0.0.1:${(await gateway.listen()).port}`;
  });
  after(async () => {
    await gateway.close();
    await store.close();
  });

  const post = (path: string, body: unknown, key = 'r') =>
    fetch(`${base}${path}`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const get = (path: string, key = 'r') => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${key}` } });

  test('definitions port returns deployed sealed IR and enforces tenant scope', async () => {
    const res = await get(`/rice-flow/v1/process-definitions/${defaultV1Key}/ir`);
    assert.equal(res.status, 200);
    const ir = (await res.json()) as BpmnIr;
    assert.equal(ir.schema, 'rice-flow.bpmn-ir/1');
    assert.equal(ir.bpmnProcessId, 'order');

    const check = (await (await post('/rice-flow/v1/ir/validation', ir)).json()) as { valid: boolean; sealed: boolean; sha256: string };
    assert.equal(check.valid, true);
    assert.equal(check.sealed, true);
    assert.equal(check.sha256, ir.sha256);

    assert.equal((await get(`/rice-flow/v1/process-definitions/${acmeV1Key}/ir`, 'r')).status, 403);
    assert.equal((await get(`/rice-flow/v1/process-definitions/${acmeV1Key}/ir`, 'acme')).status, 200);
    assert.equal((await get('/rice-flow/v1/process-definitions/9999999/ir')).status, 404);
  });

  test('converter exports bounded model to sealed IR and Camunda 8 BPMN', async () => {
    const toIr = await post('/rice-flow/v1/conversions', { source: 'bounded', target: 'ir', content: JSON.stringify(BOUNDED_MODEL) });
    assert.equal(toIr.status, 200);
    const irResult = (await toIr.json()) as { target: string; content: string; losses: unknown[] };
    assert.equal(irResult.target, 'ir');
    const ir = JSON.parse(irResult.content) as BpmnIr;
    assert.equal(ir.bpmnProcessId, 'rice.order.bounded');

    const valid = (await (await post('/rice-flow/v1/ir/validation', ir)).json()) as { valid: boolean; sealed: boolean };
    assert.equal(valid.valid, true);
    assert.equal(valid.sealed, true);

    const toC8 = await post('/rice-flow/v1/conversions', { source: 'bounded', target: 'camunda8', content: JSON.stringify(BOUNDED_MODEL) });
    assert.equal(toC8.status, 200);
    const c8Result = (await toC8.json()) as { target: string; content: string };
    assert.equal(c8Result.target, 'camunda8');
    assert.match(c8Result.content, /zeebe:taskDefinition/);
  });

  test('converter translates between Camunda 7, Camunda 8, plain BPMN and IR with loss reporting', async () => {
    const c7ToC8 = await post('/rice-flow/v1/conversions', { source: 'camunda7', target: 'camunda8', content: C7_SAMPLE });
    assert.equal(c7ToC8.status, 200);
    const c8 = (await c7ToC8.json()) as { target: string; content: string; losses: { code: string }[] };
    assert.equal(c8.target, 'camunda8');
    assert.match(c8.content, /xmlns:zeebe/);
    assert.ok(c8.losses.length > 0);

    const c8ToIr = await post('/rice-flow/v1/conversions', { source: 'camunda8', target: 'ir', content: C8_SERVICE_V1 });
    assert.equal(c8ToIr.status, 200);
    const irPayload = (await c8ToIr.json()) as { content: string };
    const irToBpmn = await post('/rice-flow/v1/conversions', { source: 'ir', target: 'bpmn', content: irPayload.content });
    assert.equal(irToBpmn.status, 200);
    const bpmnResult = (await irToBpmn.json()) as { content: string; losses: { code: string }[] };
    assert.ok(!bpmnResult.content.includes('zeebe:taskDefinition'));
    assert.ok(bpmnResult.losses.some((l) => l.code === 'bpmn.extension-stripped'));

    const bpmnToIr = await post('/rice-flow/v1/conversions', { source: 'bpmn', target: 'ir', content: PLAIN_BPMN });
    assert.equal(bpmnToIr.status, 200);

    const irToC7 = await post('/rice-flow/v1/conversions', { source: 'ir', target: 'camunda7', content: irPayload.content });
    assert.equal(irToC7.status, 200);
    assert.match(((await irToC7.json()) as { content: string }).content, /xmlns:camunda/);

    assert.equal((await post('/rice-flow/v1/conversions', { source: 'bounded', target: 'ir', content: '{bad json' })).status, 400);
    assert.equal((await post('/rice-flow/v1/conversions', { source: 'camunda8', target: 'bounded', content: C8_SERVICE_V1 })).status, 400);
  });

  test('migration planner reads later pages of active elements and incidents', async (t) => {
    const search = store.projections.search.bind(store.projections);
    const continued = new Set<string>();
    t.mock.method(store.projections, 'search', (async (entity, query, options) => {
      if (query.page?.after) continued.add(entity);
      if (entity === 'incident') {
        const more = !query.page?.after;
        return {
          items: [{ incidentKey: more ? '1' : '2', elementInstanceKey: '9002', elementId: 'charge' }],
          page: { totalItems: 2, hasMoreTotalItems: false, startCursor: null, endCursor: more ? 'next' : null },
        };
      }
      return search(entity, { ...query, page: { ...query.page, limit: 1 } }, options);
    }) satisfies typeof search);
    const response = await post('/rice-flow/v1/migration-plans/validation', {
      processInstanceKey: '9001',
      targetProcessDefinitionKey: defaultV2Key,
      mappingInstructions: [],
    });
    assert.match(await response.text(), /active element 'charge' has no mapping/);
    assert.deepEqual(continued, new Set(['elementInstance', 'incident']));
  });

  test('migration planner validates mappings against definitions, live instance tokens and tenants', async () => {
    const defValid = await post('/rice-flow/v1/migration-plans/validation', {
      sourceProcessDefinitionKey: defaultV1Key,
      targetProcessDefinitionKey: defaultV2Key,
      mappingInstructions: [{ sourceElementId: 'charge', targetElementId: 'chargeV2' }],
    });
    assert.equal(defValid.status, 200);
    assert.deepEqual(await defValid.json(), { valid: true, diagnostics: [] });

    const typeMismatch = (await (
      await post('/rice-flow/v1/migration-plans/validation', {
        sourceProcessDefinitionKey: defaultV1Key,
        targetProcessDefinitionKey: userTaskV2Key,
        mappingInstructions: [{ sourceElementId: 'charge', targetElementId: 'approve' }],
      })
    ).json()) as { valid: boolean; diagnostics: { code: string; message: string }[] };
    assert.equal(typeMismatch.valid, false);
    assert.ok(typeMismatch.diagnostics.some((d) => d.message.includes('cannot be mapped')));

    const missingActive = (await (
      await post('/rice-flow/v1/migration-plans/validation', {
        processInstanceKey: '9001',
        targetProcessDefinitionKey: defaultV2Key,
        mappingInstructions: [],
      })
    ).json()) as { valid: boolean; diagnostics: { message: string }[] };
    assert.equal(missingActive.valid, false);
    assert.ok(missingActive.diagnostics.some((d) => d.message.includes("active element 'charge' has no mapping")));

    const mappedActive = (await (
      await post('/rice-flow/v1/migration-plans/validation', {
        processInstanceKey: '9001',
        targetProcessDefinitionKey: defaultV2Key,
        mappingInstructions: [{ sourceElementId: 'charge', targetElementId: 'chargeV2' }],
      })
    ).json()) as { valid: boolean; diagnostics: unknown[] };
    assert.equal(mappedActive.valid, true);
    assert.deepEqual(mappedActive.diagnostics, []);

    const completedInstance = (await (
      await post('/rice-flow/v1/migration-plans/validation', {
        processInstanceKey: '10001',
        targetProcessDefinitionKey: defaultV2Key,
        mappingInstructions: [{ sourceElementId: 'charge', targetElementId: 'chargeV2' }],
      })
    ).json()) as { valid: boolean; diagnostics: { message: string }[] };
    assert.equal(completedInstance.valid, false);
    assert.ok(completedInstance.diagnostics.some((d) => d.message.includes('not active')));

    // Tenant isolation hides instances and definitions outside caller scope as 404.
    assert.equal(
      (await post('/rice-flow/v1/migration-plans/validation', { processInstanceKey: '9001', targetProcessDefinitionKey: defaultV2Key, mappingInstructions: [] }, 'acme')).status,
      404,
    );
    assert.equal((await post('/rice-flow/v1/migration-plans/validation', { mappingInstructions: 'bad' })).status, 400);
  });

  test('migration planner refuses an inline model that is not the one the migration would use', async () => {
    const mappingInstructions = [{ sourceElementId: 'charge', targetElementId: 'chargeV2' }];
    const validate = (plan: Record<string, unknown>) => post('/rice-flow/v1/migration-plans/validation', { mappingInstructions, ...plan });
    const irOf = async (key: string) => {
      const row = (await store.projections.get('processDefinition', key)) as { ir: unknown };
      return (typeof row.ir === 'string' ? JSON.parse(row.ir) : row.ir) as Record<string, unknown>;
    };
    const v1 = await irOf(defaultV1Key);
    const v2 = await irOf(defaultV2Key);
    const other = await irOf(userTaskV2Key);

    const same = await validate({ processInstanceKey: '9001', targetProcessDefinitionKey: defaultV2Key, sourceIr: v1, targetIr: v2 });
    assert.equal(same.status, 200);
    assert.deepEqual(await same.json(), { valid: true, diagnostics: [] });

    const target = await validate({ processInstanceKey: '9001', targetProcessDefinitionKey: userTaskV2Key, targetIr: v2 });
    assert.equal(target.status, 400);
    assert.match(await target.text(), /targetIr is not the model of targetProcessDefinitionKey/);
    // A copied hash does not make another model the stored one.
    assert.equal((await validate({ processInstanceKey: '9001', targetProcessDefinitionKey: userTaskV2Key, targetIr: { ...v2, sha256: other.sha256 } })).status, 400);

    const source = await validate({ processInstanceKey: '9001', targetProcessDefinitionKey: defaultV2Key, sourceIr: other });
    assert.equal(source.status, 400);
    assert.match(await source.text(), /sourceIr is not the model of the source process definition/);
    const sourceKey = await validate({ processInstanceKey: '9001', sourceProcessDefinitionKey: userTaskV2Key, targetProcessDefinitionKey: defaultV2Key });
    assert.equal(sourceKey.status, 400);
    assert.match(await sourceKey.text(), /sourceProcessDefinitionKey is not the definition of the process instance/);

    // Models without a key stay a dry comparison of two drafts.
    assert.equal((await validate({ sourceIr: v1, targetIr: v2 })).status, 200);
  });

  test('conformance port serves manifest-backed gate reports', async () => {
    const res = await get('/rice-flow/v1/conformance');
    assert.equal(res.status, 200);
    const body = (await res.json()) as { reports: { gate: string; status: string; passed: number; failed: number; generatedAt: string }[] };
    const byGate = new Map(body.reports.map((r) => [r.gate, r]));
    for (const gate of ['dmn-tck', 'bpmn-miwg', 'bpmn-corpus', 'api-compatibility', 'coexistence-g8']) {
      const report = byGate.get(gate);
      assert.ok(report, `missing conformance report for ${gate}`);
      assert.equal(report.status, 'pass', gate);
      assert.ok(report.passed > 0, gate);
      assert.equal(report.failed, 0, gate);
      assert.ok(!Number.isNaN(Date.parse(report.generatedAt)), gate);
    }
  });

  test('startUnifiedServer wires real /rice-flow/v1 ports automatically when store is provided', async () => {
    const temporalStub: Server = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end('{}');
    });
    await new Promise<void>((resolve) => temporalStub.listen(0, '127.0.0.1', resolve));
    const port = (temporalStub.address() as AddressInfo).port;
    const server: UnifiedServer = await startUnifiedServer({
      auth: { apiKeys: [{ sha256: sha256Hex('r'), principal: reader }] },
      temporal: { http: { upstream: `http://127.0.0.1:${port}` }, grpc: { upstream: `127.0.0.1:${port}` } },
      store,
    });
    try {
      const serverBase = `http://127.0.0.1:${server.http.port}`;
      const conf = await fetch(`${serverBase}/rice-flow/v1/conformance`, { headers: { authorization: 'Bearer r' } });
      assert.equal(conf.status, 200);
      const ir = await fetch(`${serverBase}/rice-flow/v1/process-definitions/${defaultV1Key}/ir`, { headers: { authorization: 'Bearer r' } });
      assert.equal(ir.status, 200);
    } finally {
      await server.close();
      temporalStub.close();
    }
  });
});
