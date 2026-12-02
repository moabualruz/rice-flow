// Forms, generic resources, resource deletion and process instance call hierarchy over the store and runtime services,
// checked against the recorded Camunda 8.10.12 fixtures and tenant isolation rules.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { createDeploymentService, createResourceService } from '@moabualruz/rice-flow-runtime-services';
import { createMemoryStore } from '@moabualruz/rice-flow-store/memory';
import { camundaModule, createCamundaRuntimeAdapter, createGateway, type Gateway, type GoldenFixture, type Principal, sha256Hex } from '../src/index.ts';

const fixture = (id: string) => JSON.parse(readFileSync(new URL(`./fixtures/camunda-8.10/${id}.json`, import.meta.url), 'utf8')) as GoldenFixture;
const exchange = (id: string, name: string) => {
  const found = fixture(id).exchanges.find((e) => e.name === name);
  if (!found) throw new Error(`${id}: no exchange ${name}`);
  return found;
};

const FORM = JSON.stringify({ id: 'rf-approve', type: 'default', components: [{ type: 'textfield', key: 'reason', label: 'Reason' }] });
const RPA = JSON.stringify({ id: 'rf-bot', name: 'Bot', script: '*** Tasks ***\nRun\n    Log    hi' });
const APPROVAL = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="d" targetNamespace="http://example.org/rice-flow">
  <bpmn:process id="rf-approval" isExecutable="true">
    <bpmn:startEvent id="requested"><bpmn:extensionElements><zeebe:formDefinition formId="rf-approve" /></bpmn:extensionElements><bpmn:outgoing>a1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:userTask id="decide"><bpmn:extensionElements><zeebe:userTask /><zeebe:formDefinition formId="rf-approve" bindingType="deployment" /></bpmn:extensionElements><bpmn:incoming>a1</bpmn:incoming><bpmn:outgoing>a2</bpmn:outgoing></bpmn:userTask>
    <bpmn:endEvent id="decided"><bpmn:incoming>a2</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="a1" sourceRef="requested" targetRef="decide" />
    <bpmn:sequenceFlow id="a2" sourceRef="decide" targetRef="decided" />
  </bpmn:process>
</bpmn:definitions>`;

const alpha: Principal = { subject: 'alpha', roles: ['admin'], namespaces: ['*'], tenants: ['<default>'] };
const beta: Principal = { subject: 'beta', roles: ['admin'], namespaces: ['*'], tenants: ['tenant-b'] };

describe('/v2 forms, generic resources, deletion and call hierarchy', () => {
  const store = createMemoryStore();
  let gateway: Gateway;
  let base: string;
  let formKey: string;
  let defWithFormKey: string;
  let defNoFormKey: string;
  let rpaKey: string;
  let drainingDefKey: string;

  const call = (method: string, path: string, body?: unknown, key = 'alpha') =>
    fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  before(async () => {
    const deployments = createDeploymentService({
      store,
      bpmn: {
        compile: async (r) => {
          const idMatch = /<bpmn:process id="([^"]+)"/.exec(r.content);
          const id = idMatch?.[1] ?? 'p';
          const hasStartForm = r.content.includes('zeebe:formDefinition');
          return {
            processes: [
              {
                bpmnProcessId: id,
                name: id === 'rf-parent' ? 'Parent' : id === 'rf-child' ? 'Child' : null,
                versionTag: null,
                elementNames: {},
                hasStartForm,
                ir: {
                  schema: 'rice-flow.bpmn-ir/1',
                  sha256: `${id}-${r.content.length}`,
                  bpmnProcessId: id,
                  scopes: [{ id: 'root', kind: 'process' }],
                  elements: hasStartForm
                    ? [
                        {
                          id: 'requested',
                          kind: 'startEvent',
                          scope: 'root',
                          event: { type: 'none' },
                          extensions: { startForm: { formId: 'rf-approve' } },
                        },
                      ]
                    : [],
                  flows: [],
                  messages: [],
                  signals: [],
                  errors: [],
                  escalations: [],
                } as never,
              },
            ],
            diagnostics: [],
          };
        },
      },
      schedules: { list: async () => [], upsert: async () => undefined, remove: async () => undefined },
    });
    const resources = createResourceService({ store, deployments });
    const services = {
      deployments,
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
      resources,
    };
    const runtime = createCamundaRuntimeAdapter({
      store,
      services,
      gateway: { startInstance: async () => undefined, deliverMessage: async () => 'accepted', signal: async () => undefined },
      client: { workflow: { getHandle: () => ({}) } } as never,
    });
    gateway = createGateway({
      auth: {
        apiKeys: [
          { sha256: sha256Hex('alpha'), principal: alpha },
          { sha256: sha256Hex('beta'), principal: beta },
        ],
      },
      modules: [camundaModule({ store: store.projections, runtime, services: { resources } })],
    });
    base = `http://127.0.0.1:${(await gateway.listen()).port}`;

    const d1 = await deployments.deploy({
      resources: [
        { name: 'rf-approval.bpmn', content: APPROVAL },
        { name: 'rf-approve.form', content: FORM },
        { name: 'rf-bot.rpa', content: RPA },
      ],
    });
    defWithFormKey = d1.deployments[0]?.processDefinition?.processDefinitionKey ?? '';
    formKey = d1.deployments[1]?.form?.formKey ?? '';
    rpaKey = d1.deployments[2]?.resource?.resourceKey ?? '';

    const d2 = await deployments.deploy({
      resources: [{ name: 'rf-noform.bpmn', content: '<bpmn:process id="rf-noform"/>' }],
    });
    defNoFormKey = d2.deployments[0]?.processDefinition?.processDefinitionKey ?? '';

    const d3 = await deployments.deploy({
      resources: [{ name: 'rf-drain.bpmn', content: '<bpmn:process id="rf-drain"/>' }],
    });
    drainingDefKey = d3.deployments[0]?.processDefinition?.processDefinitionKey ?? '';

    await store.seedRows([
      {
        entity: 'processInstance',
        row: {
          processDefinitionId: 'rf-parent',
          processDefinitionName: 'Parent',
          processDefinitionVersion: 1,
          processDefinitionVersionTag: null,
          startDate: '2026-12-01T00:00:00.000Z',
          endDate: null,
          state: 'ACTIVE',
          suspendedDate: null,
          hasIncident: false,
          tenantId: '<default>',
          processInstanceKey: '2251799813685397',
          processDefinitionKey: '2251799813685396',
          parentProcessInstanceKey: null,
          parentElementInstanceKey: null,
          rootProcessInstanceKey: '2251799813685397',
          tags: [],
          businessId: null,
        },
      },
      {
        entity: 'processInstance',
        row: {
          processDefinitionId: 'rf-child',
          processDefinitionName: 'Child',
          processDefinitionVersion: 1,
          processDefinitionVersionTag: null,
          startDate: '2026-12-01T00:00:00.000Z',
          endDate: null,
          state: 'ACTIVE',
          suspendedDate: null,
          hasIncident: false,
          tenantId: '<default>',
          processInstanceKey: '2251799813685402',
          processDefinitionKey: '2251799813685395',
          parentProcessInstanceKey: '2251799813685397',
          parentElementInstanceKey: '2251799813685401',
          rootProcessInstanceKey: '2251799813685397',
          tags: [],
          businessId: null,
        },
      },
      {
        entity: 'processInstance',
        row: {
          processDefinitionId: 'rf-drain',
          processDefinitionName: null,
          processDefinitionVersion: 1,
          processDefinitionVersionTag: null,
          startDate: '2026-12-01T00:00:00.000Z',
          endDate: null,
          state: 'ACTIVE',
          suspendedDate: null,
          hasIncident: false,
          tenantId: '<default>',
          processInstanceKey: '2251799813685500',
          processDefinitionKey: drainingDefKey,
          parentProcessInstanceKey: null,
          parentElementInstanceKey: null,
          rootProcessInstanceKey: '2251799813685500',
          tags: [],
          businessId: null,
        },
      },
      {
        entity: 'userTask',
        row: {
          name: 'decide',
          state: 'CREATED',
          assignee: null,
          elementId: 'decide',
          candidateGroups: [],
          candidateUsers: [],
          processDefinitionId: 'rf-approval',
          creationDate: '2026-12-01T00:00:00.000Z',
          completionDate: null,
          followUpDate: null,
          dueDate: null,
          tenantId: '<default>',
          externalFormReference: null,
          processDefinitionVersion: 1,
          customHeaders: {},
          priority: 50,
          userTaskKey: '2251799813685417',
          elementInstanceKey: '2251799813685416',
          processName: null,
          processDefinitionKey: defWithFormKey,
          processInstanceKey: '2251799813685412',
          rootProcessInstanceKey: '2251799813685412',
          businessId: null,
          formKey,
          tags: [],
        },
      },
      {
        entity: 'userTask',
        row: {
          name: 'plain',
          state: 'CREATED',
          assignee: null,
          elementId: 'plain',
          candidateGroups: [],
          candidateUsers: [],
          processDefinitionId: 'rf-approval',
          creationDate: '2026-12-01T00:00:00.000Z',
          completionDate: null,
          followUpDate: null,
          dueDate: null,
          tenantId: '<default>',
          externalFormReference: null,
          processDefinitionVersion: 1,
          customHeaders: {},
          priority: 50,
          userTaskKey: '2251799813685422',
          elementInstanceKey: '2251799813685421',
          processName: null,
          processDefinitionKey: defWithFormKey,
          processInstanceKey: '2251799813685412',
          rootProcessInstanceKey: '2251799813685412',
          businessId: null,
          formKey: null,
          tags: [],
        },
      },
    ]);
  });

  after(async () => {
    await gateway.close();
    await store.close();
  });

  test('forms: by key, start form, user task form, 204 when absent, 404 when missing or out of tenant', async () => {
    const form = await call('GET', `/v2/forms/${formKey}`);
    assert.equal(form.status, 200);
    assert.deepEqual(await form.json(), { tenantId: '<default>', formId: 'rf-approve', schema: FORM, version: 1, formKey });
    assert.equal((await call('GET', `/v2/forms/${formKey}`, undefined, 'beta')).status, 404);
    assert.equal((await call('GET', '/v2/forms/1')).status, 404);

    const startForm = await call('GET', `/v2/process-definitions/${defWithFormKey}/form`);
    assert.equal(startForm.status, 200);
    assert.equal(((await startForm.json()) as { formKey: string }).formKey, formKey);

    const noStartForm = await call('GET', `/v2/process-definitions/${defNoFormKey}/form`);
    assert.equal(noStartForm.status, 204);
    assert.equal(noStartForm.headers.get('content-type'), null);
    assert.equal(await noStartForm.text(), '');

    const taskForm = await call('GET', '/v2/user-tasks/2251799813685417/form');
    assert.equal(taskForm.status, 200);
    assert.deepEqual(await taskForm.json(), { tenantId: '<default>', formId: 'rf-approve', schema: FORM, version: 1, formKey });

    const noTaskForm = await call('GET', '/v2/user-tasks/2251799813685422/form');
    assert.equal(noTaskForm.status, 204);
    assert.equal(noTaskForm.headers.get('content-type'), null);

    const missingTaskForm = await call('GET', '/v2/user-tasks/1/form');
    assert.equal(missingTaskForm.status, 404);
    assert.equal(await missingTaskForm.text(), exchange('forms', 'form of a missing task').response.body);
  });

  test('resources: get, content, binary content, search, deletion and draining', async () => {
    const getRes = await call('GET', `/v2/resources/${rpaKey}`);
    assert.equal(getRes.status, 200);
    assert.deepEqual(await getRes.json(), {
      resourceName: 'rf-bot.rpa',
      version: 1,
      versionTag: null,
      resourceId: 'rf-bot',
      tenantId: '<default>',
      resourceKey: rpaKey,
    });
    assert.equal((await call('GET', `/v2/resources/${rpaKey}`, undefined, 'beta')).status, 404);

    const content = await call('GET', `/v2/resources/${rpaKey}/content`);
    assert.equal(content.status, 200);
    assert.equal(content.headers.get('content-type'), 'application/json');
    assert.equal(await content.text(), RPA);

    const binary = await call('GET', `/v2/resources/${rpaKey}/content/binary`);
    assert.equal(binary.status, 200);
    assert.equal(binary.headers.get('content-type'), 'application/octet-stream');
    assert.equal(Buffer.from(await binary.arrayBuffer()).toString('utf8'), RPA);

    const search = await call('POST', '/v2/resources/search', { filter: { resourceId: 'rf-bot' } });
    assert.equal(search.status, 200);
    assert.equal(((await search.json()) as { items: unknown[] }).items.length, 1);
    const otherTenantSearch = await call('POST', '/v2/resources/search', { filter: { resourceId: 'rf-bot' } }, 'beta');
    assert.equal(((await otherTenantSearch.json()) as { items: unknown[] }).items.length, 0);

    // Other-tenant deletion is refused as NOT_FOUND.
    assert.equal((await call('POST', `/v2/resources/${rpaKey}/deletion`, {}, 'beta')).status, 404);
    const del = await call('POST', `/v2/resources/${rpaKey}/deletion`, {});
    assert.equal(del.status, 200);
    assert.deepEqual(await del.json(), { resourceKey: rpaKey, batchOperation: null });
    assert.equal((await call('GET', `/v2/resources/${rpaKey}`)).status, 404);
    assert.equal((await call('POST', `/v2/resources/${rpaKey}/deletion`, {})).status, 404);

    // Draining process definition rejects deleteHistory and new instances with 409 INVALID_STATE.
    const drain = await call('POST', `/v2/resources/${drainingDefKey}/deletion`, {});
    assert.equal(drain.status, 200);
    assert.equal((await call('POST', `/v2/resources/${drainingDefKey}/deletion`, { deleteHistory: true })).status, 409);
    assert.equal((await call('POST', '/v2/process-instances', { processDefinitionKey: drainingDefKey })).status, 409);
  });

  test('call hierarchy matches the recorded Camunda 8.10 fixture byte for byte', async () => {
    const child = await call('GET', '/v2/process-instances/2251799813685402/call-hierarchy');
    assert.equal(child.status, 200);
    assert.equal(await child.text(), exchange('call-hierarchy', 'child hierarchy').response.body);

    const root = await call('GET', '/v2/process-instances/2251799813685397/call-hierarchy');
    assert.equal(root.status, 200);
    assert.equal(await root.text(), exchange('call-hierarchy', 'parent hierarchy').response.body);

    const missing = await call('GET', '/v2/process-instances/1/call-hierarchy');
    assert.equal(missing.status, 404);
    assert.equal(await missing.text(), exchange('call-hierarchy', 'missing instance').response.body);

    assert.equal((await call('GET', '/v2/process-instances/2251799813685402/call-hierarchy', undefined, 'beta')).status, 404);
  });

  test('decision instance deletion removes the evaluation rows and enforces tenant scope', async () => {
    await store.projections.write([
      {
        entity: 'decisionInstance',
        row: {
          businessId: null,
          decisionDefinitionId: 'tier',
          decisionDefinitionKey: '70',
          decisionDefinitionName: 'Tier',
          decisionDefinitionType: 'DECISION_TABLE',
          decisionDefinitionVersion: 1,
          decisionEvaluationInstanceKey: '2251799813685900-1',
          decisionEvaluationKey: '2251799813685900',
          elementInstanceKey: null,
          evaluationDate: '2026-01-01T00:00:00.000Z',
          evaluationFailure: null,
          processDefinitionKey: null,
          processInstanceKey: null,
          result: '"small"',
          rootDecisionDefinitionKey: '70',
          rootProcessInstanceKey: null,
          state: 'EVALUATED',
          tenantId: '<default>',
        },
      },
    ]);
    assert.equal((await call('POST', '/v2/decision-instances/2251799813685900/deletion', {}, 'beta')).status, 404);
    assert.equal((await call('POST', '/v2/decision-instances/2251799813685900/deletion', {})).status, 204);
    assert.equal((await call('GET', '/v2/decision-instances/2251799813685900-1')).status, 404);
    assert.equal((await call('POST', '/v2/decision-instances/2251799813685900/deletion', {})).status, 404);
  });

  test('user task audit logs search returns entries, enforces tenant scope and validates filters', async () => {
    await store.projections.apply(
      [
        { processInstanceKey: '2251799813685412', sequence: 10, valueType: 'userTask', intent: 'assigned', key: '2251799813685417', value: { assignee: 'alice' } },
        { processInstanceKey: '2251799813685412', sequence: 11, valueType: 'userTask', intent: 'completed', key: '2251799813685417' },
      ],
      { at: '2026-12-01T00:05:00.000Z', tenantId: '<default>', processDefinitionKey: defWithFormKey, processDefinitionId: 'rf-approval', processDefinitionVersion: 1 },
    );
    assert.equal((await call('POST', '/v2/user-tasks/1/audit-logs/search', {})).status, 404);
    assert.equal((await call('POST', '/v2/user-tasks/2251799813685417/audit-logs/search', {}, 'beta')).status, 404);
    assert.equal((await call('POST', '/v2/user-tasks/2251799813685417/audit-logs/search', { filter: { auditLogKey: 'bad-key' } })).status, 400);

    const res = await call('POST', '/v2/user-tasks/2251799813685417/audit-logs/search', {
      filter: { operationType: { $in: ['ASSIGN', 'COMPLETE'] } },
      sort: [{ field: 'auditLogKey', order: 'ASC' }],
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      items: { operationType: string; entityType: string; userTaskKey: string; relatedEntityKey: string | null }[];
      page: { totalItems: number };
    };
    assert.equal(body.page.totalItems, 2);
    assert.deepEqual(
      body.items.map((i) => [i.operationType, i.entityType, i.userTaskKey, i.relatedEntityKey]),
      [
        ['ASSIGN', 'USER_TASK', '2251799813685417', 'alice'],
        ['COMPLETE', 'USER_TASK', '2251799813685417', null],
      ],
    );
  });
});
