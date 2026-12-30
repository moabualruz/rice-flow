import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { describe, test } from 'node:test';
import { createMemoryStore } from '@moabualruz/rice-flow-store/memory';
import { camundaModule, createGateway } from '../src/index.ts';

async function fixture() {
  const store = createMemoryStore();
  await store.projections.write([
    {
      entity: 'processDefinition',
      row: {
        processDefinitionKey: '2251799813685250',
        processDefinitionId: 'order-process',
        name: 'Order Process',
        resourceName: 'order.bpmn',
        version: 1,
        versionTag: null,
        tenantId: 'tenant-a',
        hasStartForm: false,
        state: 'ACTIVE',
        irSha256: 'a'.repeat(64),
        xml: '<definitions/>',
      } as never,
    },
    {
      entity: 'processDefinition',
      row: {
        processDefinitionKey: '2251799813685251',
        processDefinitionId: 'secret-process',
        name: 'Secret Process',
        resourceName: 'secret.bpmn',
        version: 1,
        versionTag: null,
        tenantId: 'tenant-b',
        hasStartForm: false,
        state: 'ACTIVE',
        irSha256: 'b'.repeat(64),
        xml: '<definitions/>',
      } as never,
    },
  ]);

  await store.seedRows([
    {
      entity: 'processInstance',
      row: {
        processInstanceKey: '2251799813685300',
        processDefinitionKey: '2251799813685250',
        processDefinitionId: 'order-process',
        processDefinitionName: 'Order Process',
        processDefinitionVersion: 1,
        processDefinitionVersionTag: null,
        startDate: '2026-12-01T00:00:00.000Z',
        endDate: null,
        state: 'ACTIVE',
        suspendedDate: null,
        hasIncident: false,
        tenantId: 'tenant-a',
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
        processInstanceKey: '2251799813685301',
        processDefinitionKey: '2251799813685251',
        processDefinitionId: 'secret-process',
        processDefinitionName: 'Secret Process',
        processDefinitionVersion: 1,
        processDefinitionVersionTag: null,
        startDate: '2026-12-01T00:00:00.000Z',
        endDate: null,
        state: 'ACTIVE',
        suspendedDate: null,
        hasIncident: false,
        tenantId: 'tenant-b',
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
        elementInstanceKey: '2251799813685400',
        processInstanceKey: '2251799813685300',
        rootProcessInstanceKey: '2251799813685300',
        processDefinitionKey: '2251799813685250',
        processDefinitionId: 'order-process',
        elementId: 'sub_1',
        elementName: 'Sub',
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
        elementInstanceKey: '2251799813685401',
        processInstanceKey: '2251799813685300',
        rootProcessInstanceKey: '2251799813685300',
        processDefinitionKey: '2251799813685250',
        processDefinitionId: 'order-process',
        elementId: 'task_approve',
        elementName: 'Approve',
        type: 'USER_TASK',
        state: 'ACTIVE',
        startDate: '2026-12-01T00:00:02.000Z',
        endDate: null,
        hasIncident: false,
        incidentKey: null,
        tenantId: 'tenant-a',
        flowScopeKey: '2251799813685400',
      },
    },
    {
      entity: 'elementInstance',
      row: {
        elementInstanceKey: '2251799813685402',
        processInstanceKey: '2251799813685300',
        rootProcessInstanceKey: '2251799813685300',
        processDefinitionKey: '2251799813685250',
        processDefinitionId: 'order-process',
        elementId: 'task_charge',
        elementName: 'Charge',
        type: 'SERVICE_TASK',
        state: 'ACTIVE',
        startDate: '2026-12-01T00:00:03.000Z',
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
        elementInstanceKey: '2251799813685403',
        processInstanceKey: '2251799813685300',
        rootProcessInstanceKey: '2251799813685300',
        processDefinitionKey: '2251799813685250',
        processDefinitionId: 'order-process',
        elementId: 'catch_paid',
        elementName: 'Paid',
        type: 'INTERMEDIATE_CATCH_EVENT',
        state: 'ACTIVE',
        startDate: '2026-12-01T00:00:04.000Z',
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
        elementInstanceKey: '2251799813685404',
        processInstanceKey: '2251799813685301',
        rootProcessInstanceKey: '2251799813685301',
        processDefinitionKey: '2251799813685251',
        processDefinitionId: 'secret-process',
        elementId: 'task_secret',
        elementName: 'Secret',
        type: 'USER_TASK',
        state: 'ACTIVE',
        startDate: '2026-12-01T00:00:05.000Z',
        endDate: null,
        hasIncident: false,
        incidentKey: null,
        tenantId: 'tenant-b',
        flowScopeKey: '2251799813685301',
      },
    },
    {
      entity: 'userTask',
      row: {
        userTaskKey: '2251799813685501',
        name: 'Approve',
        state: 'CREATED',
        assignee: null,
        elementId: 'task_approve',
        elementInstanceKey: '2251799813685401',
        candidateGroups: [],
        candidateUsers: [],
        processDefinitionId: 'order-process',
        processDefinitionKey: '2251799813685250',
        processInstanceKey: '2251799813685300',
        rootProcessInstanceKey: '2251799813685300',
        processDefinitionVersion: 1,
        creationDate: '2026-12-01T00:00:02.000Z',
        completionDate: null,
        followUpDate: null,
        dueDate: '2026-12-02T00:00:00.000Z',
        tenantId: 'tenant-a',
        externalFormReference: null,
        formKey: null,
        customHeaders: {},
        priority: 50,
        processName: 'Order Process',
        tags: [],
      },
    },
    {
      entity: 'userTask',
      row: {
        userTaskKey: '2251799813685502',
        name: 'Secret',
        state: 'CREATED',
        assignee: null,
        elementId: 'task_secret',
        elementInstanceKey: '2251799813685404',
        candidateGroups: [],
        candidateUsers: [],
        processDefinitionId: 'secret-process',
        processDefinitionKey: '2251799813685251',
        processInstanceKey: '2251799813685301',
        rootProcessInstanceKey: '2251799813685301',
        processDefinitionVersion: 1,
        creationDate: '2026-12-01T00:00:05.000Z',
        completionDate: null,
        followUpDate: null,
        dueDate: null,
        tenantId: 'tenant-b',
        externalFormReference: null,
        formKey: null,
        customHeaders: {},
        priority: 50,
        processName: 'Secret Process',
        tags: [],
      },
    },
    {
      entity: 'job',
      row: {
        jobKey: '2251799813685601',
        type: 'payment',
        kind: 'BPMN_ELEMENT',
        listenerEventType: 'UNSPECIFIED',
        priority: 0,
        retries: 3,
        state: 'CREATED',
        errorCode: '',
        errorMessage: '',
        deadline: null,
        endTime: null,
        elementId: 'task_charge',
        elementInstanceKey: '2251799813685402',
        processDefinitionId: 'order-process',
        processDefinitionKey: '2251799813685250',
        processInstanceKey: '2251799813685300',
        rootProcessInstanceKey: '2251799813685300',
        tenantId: 'tenant-a',
        worker: '',
        customHeaders: {},
        isDenied: false,
        deniedReason: null,
        hasFailedWithRetriesLeft: false,
        creationTime: '2026-12-01T00:00:03.000Z',
        lastUpdateTime: '2026-12-01T00:00:03.000Z',
        tags: [],
      },
    },
    {
      entity: 'messageSubscription',
      row: {
        messageSubscriptionKey: '2251799813685701',
        processDefinitionId: 'order-process',
        processDefinitionKey: '2251799813685250',
        processInstanceKey: '2251799813685300',
        rootProcessInstanceKey: '2251799813685300',
        elementId: 'catch_paid',
        elementInstanceKey: '2251799813685403',
        messageSubscriptionState: 'CREATED',
        lastUpdatedDate: '2026-12-01T00:00:04.000Z',
        messageName: 'payment_received',
        correlationKey: 'ord-42',
        messageSubscriptionType: 'PROCESS_EVENT',
        tenantId: 'tenant-a',
        businessId: null,
        processDefinitionName: 'Order Process',
        processDefinitionVersion: 1,
        toolName: null,
        inboundConnectorType: null,
        toolProperties: {},
      },
    },
    {
      entity: 'correlatedMessageSubscription',
      row: {
        correlationId: '9001',
        businessId: null,
        correlationKey: 'ord-42',
        correlationTime: '2026-12-01T00:00:06.000Z',
        elementId: 'catch_paid',
        elementInstanceKey: '2251799813685403',
        messageKey: '2251799813685801',
        messageName: 'payment_received',
        partitionId: 1,
        processDefinitionId: 'order-process',
        processDefinitionKey: '2251799813685250',
        processInstanceKey: '2251799813685300',
        rootProcessInstanceKey: '2251799813685300',
        subscriptionKey: '2251799813685701',
        tenantId: 'tenant-a',
      },
    },
    {
      entity: 'correlatedMessageSubscription',
      row: {
        correlationId: '9002',
        businessId: null,
        correlationKey: 'sec-1',
        correlationTime: '2026-12-01T00:00:06.000Z',
        elementId: 'catch_secret',
        elementInstanceKey: '2251799813685404',
        messageKey: '2251799813685802',
        messageName: 'secret_msg',
        partitionId: 1,
        processDefinitionId: 'secret-process',
        processDefinitionKey: '2251799813685251',
        processInstanceKey: '2251799813685301',
        rootProcessInstanceKey: '2251799813685301',
        subscriptionKey: '2251799813685702',
        tenantId: 'tenant-b',
      },
    },
    {
      entity: 'variable',
      row: {
        variableKey: '2251799813685901',
        name: 'amount',
        value: '10',
        isTruncated: false,
        scopeKey: '2251799813685300',
        processInstanceKey: '2251799813685300',
        rootProcessInstanceKey: '2251799813685300',
        tenantId: 'tenant-a',
      },
    },
    {
      entity: 'variable',
      row: {
        variableKey: '2251799813685902',
        name: 'tier',
        value: '"silver"',
        isTruncated: false,
        scopeKey: '2251799813685400',
        processInstanceKey: '2251799813685300',
        rootProcessInstanceKey: '2251799813685300',
        tenantId: 'tenant-a',
      },
    },
    {
      entity: 'variable',
      row: {
        variableKey: '2251799813685903',
        name: 'tier',
        value: '"gold"',
        isTruncated: false,
        scopeKey: '2251799813685401',
        processInstanceKey: '2251799813685300',
        rootProcessInstanceKey: '2251799813685300',
        tenantId: 'tenant-a',
      },
    },
    {
      entity: 'variable',
      row: {
        variableKey: '2251799813685904',
        name: 'note',
        value: '"urgent"',
        isTruncated: false,
        scopeKey: '2251799813685401',
        processInstanceKey: '2251799813685300',
        rootProcessInstanceKey: '2251799813685300',
        tenantId: 'tenant-a',
      },
    },
    {
      entity: 'variable',
      row: {
        variableKey: '2251799813685905',
        name: 'secretOnly',
        value: 'true',
        isTruncated: false,
        scopeKey: '2251799813685301',
        processInstanceKey: '2251799813685301',
        rootProcessInstanceKey: '2251799813685301',
        tenantId: 'tenant-b',
      },
    },
  ]);

  const gateway = createGateway({
    auth: { anonymous: { subject: 'reader', roles: ['admin'], namespaces: ['*'], tenants: ['tenant-a'] } },
    modules: [camundaModule({ store: store.projections })],
  });
  return { gateway, store };
}

async function setup() {
  const { gateway, store } = await fixture();
  const port = (await gateway.listen()).port;
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return {
    post,
    close: async () => {
      await gateway.close();
      await store.close();
    },
  };
}

describe('Camunda 8.10 derived searches', () => {
  async function inProcess() {
    const { gateway, store } = await fixture();
    const post = async (url: string, body: unknown) => {
      const req = Object.assign(Readable.from([JSON.stringify(body)]), { method: 'POST', url, headers: { 'content-type': 'application/json' } });
      let payload = '';
      const res = {
        statusCode: 0,
        setHeader() {},
        end(data: Buffer) {
          payload = data.toString();
        },
      };
      await gateway.handle(req as never, res as never);
      return { status: res.statusCode, body: JSON.parse(payload) };
    };
    return { post, close: () => store.close() };
  }

  test('process instance searches require valid instants with an explicit offset', async (t) => {
    const app = await inProcess();
    t.after(app.close);
    const path = '/v2/process-instances/search';
    for (const startDate of ['2026-02-28', '2026-02-30T00:00:00Z', '2026-02-28T12:00:00']) {
      const result = await app.post(path, { filter: { startDate } });
      assert.equal(result.status, 400, startDate);
    }
    const valid = await app.post(path, { filter: { startDate: '2026-12-01T01:00:00+01:00' } });
    assert.equal(valid.status, 200);
    assert.equal(valid.body.page.totalItems, 1);
  });

  test('wait states apply explicit order before paging', async (t) => {
    const app = await inProcess();
    t.after(app.close);
    const path = '/v2/element-instances/wait-states/search';
    for (const [order, expected] of [
      ['DESC', 'catch_paid'],
      ['ASC', 'task_approve'],
    ]) {
      const result = await app.post(path, { sort: [{ field: 'elementInstanceKey', order }], page: { limit: 1 } });
      assert.equal(result.status, 200);
      assert.equal(result.body.items[0].elementId, expected);
      assert.equal(result.body.page.totalItems, 3);
    }
    const unsupported = { sort: [{ field: 'rootProcessInstanceKey' }] };
    const ordinary = await app.post('/v2/element-instances/search', unsupported);
    const refused = await app.post(path, unsupported);
    assert.equal(refused.status, 400);
    assert.equal(refused.body.title, ordinary.body.title);
    assert.match(refused.body.detail, /rootProcessInstanceKey/);
  });

  test('offset-only searches reject after and before with a clear 400', async (t) => {
    const app = await inProcess();
    t.after(app.close);
    for (const path of ['/v2/element-instances/wait-states/search', '/v2/process-definitions/2251799813685250/variable-names/search']) {
      for (const cursor of ['after', 'before']) {
        const result = await app.post(path, { page: { [cursor]: '!', limit: 1 } });
        assert.equal(result.status, 400);
        assert.match(result.body.detail, /after.*before.*from.*limit/);
      }
    }
    const ordinary = await app.post('/v2/element-instances/search', { page: { after: '!' } });
    assert.equal(ordinary.status, 400);
    assert.match(ordinary.body.detail, /Cannot decode pagination cursor/);
  });

  test('correlated message subscriptions search respects filters and tenant scope', async () => {
    const app = await setup();
    try {
      const all = await app.post('/v2/correlated-message-subscriptions/search', {});
      assert.equal(all.status, 200);
      assert.deepEqual(
        (all.body.items as { messageKey: string }[]).map((i) => i.messageKey),
        ['2251799813685801'],
      );
      const item = (all.body.items as Record<string, unknown>[])[0];
      assert.equal(item.correlationKey, 'ord-42');
      assert.equal(item.subscriptionKey, '2251799813685701');
      assert.equal(item.partitionId, 1);

      const filtered = await app.post('/v2/correlated-message-subscriptions/search', { filter: { messageName: 'payment_received' } });
      assert.equal(filtered.status, 200);
      assert.equal((filtered.body.items as unknown[]).length, 1);

      const bad = await app.post('/v2/correlated-message-subscriptions/search', { filter: { bogus: '1' } });
      assert.equal(bad.status, 400);
    } finally {
      await app.close();
    }
  });

  test('element instance wait states search covers user task, job, and message waits within tenant scope', async () => {
    const app = await setup();
    try {
      const all = await app.post('/v2/element-instances/wait-states/search', {});
      assert.equal(all.status, 200);
      const items = all.body.items as { elementId: string; waitStateType?: string; details: { waitStateType: string } }[];
      assert.deepEqual(
        items.map((i) => [i.elementId, i.details.waitStateType]),
        [
          ['task_approve', 'USER_TASK'],
          ['task_charge', 'JOB'],
          ['catch_paid', 'MESSAGE'],
        ],
      );

      const jobOnly = await app.post('/v2/element-instances/wait-states/search', { filter: { waitStateType: 'JOB' } });
      assert.equal(jobOnly.status, 200);
      assert.deepEqual(
        (jobOnly.body.items as { elementId: string }[]).map((i) => i.elementId),
        ['task_charge'],
      );

      const invalid = await app.post('/v2/element-instances/wait-states/search', { filter: { unknownField: 'x' } });
      assert.equal(invalid.status, 400);
    } finally {
      await app.close();
    }
  });

  test('process definition variable names search returns distinct names, filters by name, and guards tenant visibility', async () => {
    const app = await setup();
    try {
      const all = await app.post('/v2/process-definitions/2251799813685250/variable-names/search', {});
      assert.equal(all.status, 200);
      assert.deepEqual(all.body.items, [{ name: 'amount' }, { name: 'note' }, { name: 'tier' }]);

      const filtered = await app.post('/v2/process-definitions/2251799813685250/variable-names/search', {
        filter: { name: { $like: 'ti*' } },
      });
      assert.equal(filtered.status, 200);
      assert.deepEqual(filtered.body.items, [{ name: 'tier' }]);

      const paged = await app.post('/v2/process-definitions/2251799813685250/variable-names/search', { page: { from: 1, limit: 1 } });
      assert.equal(paged.status, 200);
      assert.deepEqual(paged.body.items, [{ name: 'note' }]);
      assert.equal((paged.body.page as { totalItems: number }).totalItems, 3);

      const otherTenant = await app.post('/v2/process-definitions/2251799813685251/variable-names/search', {});
      assert.equal(otherTenant.status, 404);
    } finally {
      await app.close();
    }
  });

  test('user task variables and effective variables enforce scope precedence and tenant visibility', async () => {
    const app = await setup();
    try {
      const local = await app.post('/v2/user-tasks/2251799813685501/variables/search', {
        sort: [{ field: 'name', order: 'ASC' }],
      });
      assert.equal(local.status, 200);
      assert.deepEqual(
        (local.body.items as { name: string; value: string }[]).map((v) => [v.name, v.value]),
        [
          ['note', '"urgent"'],
          ['tier', '"gold"'],
        ],
      );

      const effective = await app.post('/v2/user-tasks/2251799813685501/effective-variables/search', {
        sort: [{ field: 'name', order: 'ASC' }],
      });
      assert.equal(effective.status, 200);
      assert.deepEqual(
        (effective.body.items as { name: string; value: string }[]).map((v) => [v.name, v.value]),
        [
          ['amount', '10'],
          ['note', '"urgent"'],
          ['tier', '"gold"'],
        ],
      );

      const filtered = await app.post('/v2/user-tasks/2251799813685501/effective-variables/search', {
        filter: { name: 'tier' },
      });
      assert.equal(filtered.status, 200);
      assert.deepEqual(
        (filtered.body.items as { name: string; value: string }[]).map((v) => [v.name, v.value]),
        [['tier', '"gold"']],
      );

      const otherTenantLocal = await app.post('/v2/user-tasks/2251799813685502/variables/search', {});
      assert.equal(otherTenantLocal.status, 404);
      const otherTenantEffective = await app.post('/v2/user-tasks/2251799813685502/effective-variables/search', {});
      assert.equal(otherTenantEffective.status, 404);
    } finally {
      await app.close();
    }
  });
});
