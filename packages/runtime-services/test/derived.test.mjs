// Derived searches: correlated subscriptions, variable names, user task variables (local and effective), wait states.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, makeHarness } from './support.mjs';

const CTX = (definitionKey) => ({
  at: '2026-01-01T00:00:00.000Z',
  tenantId: '<default>',
  processDefinitionKey: definitionKey,
  processDefinitionId: 'order',
  processDefinitionVersion: 1,
});
const rec = (pik, sequence, valueType, intent, key, extra = {}) => ({ processInstanceKey: pik, sequence, valueType, intent, key, ...extra });

async function instance(h) {
  const v1 = (await h.deployments.deploy({ resources: [fixture('order-v1.bpmn')] })).deployments[0].processDefinition;
  const pik = '9000';
  await h.project({
    records: [
      rec(pik, 1, 'processInstance', 'activated', pik, { value: { bpmnProcessId: 'order' } }),
      rec(pik, 2, 'elementInstance', 'activated', '9001', { elementId: 'sub', scopeKey: pik, value: { bpmnElementType: 'subProcess', role: 'activity' } }),
      rec(pik, 3, 'elementInstance', 'activated', '9002', { elementId: 'review', scopeKey: '9001', value: { bpmnElementType: 'userTask', role: 'activity' } }),
      rec(pik, 4, 'userTask', 'created', '9003', { elementId: 'review', elementInstanceKey: '9002', value: { headers: {} } }),
      rec(pik, 5, 'variable', 'created', '9010', { scopeKey: pik, value: { name: 'amount', value: 5 } }),
      rec(pik, 6, 'variable', 'created', '9011', { scopeKey: pik, value: { name: 'note', value: 'outer' } }),
      rec(pik, 7, 'variable', 'created', '9012', { scopeKey: '9001', value: { name: 'note', value: 'middle' } }),
      rec(pik, 8, 'variable', 'created', '9013', { scopeKey: '9002', value: { name: 'local', value: true } }),
      rec(pik, 9, 'elementInstance', 'activated', '9004', { elementId: 'pay', scopeKey: pik, value: { bpmnElementType: 'serviceTask', role: 'activity' } }),
    ],
    context: CTX(v1.processDefinitionKey),
  });
  return { v1, pik };
}

test('variable names of a definition are distinct and filterable', async () => {
  const h = makeHarness();
  const { v1 } = await instance(h);
  const names = await h.derived.variableNames(v1.processDefinitionKey, {});
  assert.deepEqual(
    names.items.map((n) => n.name),
    ['amount', 'local', 'note'],
  );
  const filtered = await h.derived.variableNames(v1.processDefinitionKey, { filter: { name: { $like: 'n*' } } });
  assert.deepEqual(filtered.items, [{ name: 'note' }]);
  await assert.rejects(h.derived.variableNames('1', {}), (e) => e.code === 'not-found');
});

test('user task variables: local only, and effective with the innermost scope winning', async () => {
  const h = makeHarness();
  await instance(h);
  const local = await h.derived.userTaskVariables('9003', {});
  assert.deepEqual(
    local.items.map((v) => [v.name, v.value]),
    [['local', 'true']],
  );
  const effective = await h.derived.userTaskEffectiveVariables('9003', { sort: [{ field: 'name' }] });
  assert.deepEqual(
    effective.items.map((v) => [v.name, v.value]),
    [
      ['amount', '5'],
      ['local', 'true'],
      ['note', '"middle"'],
    ],
  );
  const named = await h.derived.userTaskEffectiveVariables('9003', { filter: { name: 'note' } });
  assert.deepEqual(
    named.items.map((v) => v.value),
    ['"middle"'],
  );
  await assert.rejects(h.derived.userTaskVariables('1', {}), (e) => e.code === 'not-found');
});

test('wait states report the job, message or user task an element instance waits on', async () => {
  const h = makeHarness();
  const { pik } = await instance(h);
  await h.jobs.register(
    {
      processInstanceKey: pik,
      tenantId: '<default>',
      definitionKey: '100',
      job: {
        jobKey: '9020',
        processInstanceKey: pik,
        elementInstanceKey: '9004',
        elementId: 'pay',
        bpmnProcessId: 'order',
        type: 'pay',
        mode: 'job',
        retries: 3,
        headers: {},
        variables: {},
      },
    },
    'token',
  );
  const waits = await h.derived.waitStates({ filter: { processInstanceKey: pik } });
  assert.deepEqual(
    waits.items.map((w) => [w.elementId, w.elementType, w.details.waitStateType]),
    [
      ['review', 'USER_TASK', 'USER_TASK'],
      ['pay', 'SERVICE_TASK', 'JOB'],
    ],
  );
  assert.deepEqual(Object.keys(waits.items[0]), [
    'rootProcessInstanceKey',
    'processInstanceKey',
    'elementInstanceKey',
    'elementId',
    'elementType',
    'tenantId',
    'bpmnProcessId',
    'details',
  ]);
  assert.equal(waits.items[0].details.taskKey, '9003');
  assert.equal(waits.items[1].details.jobType, 'pay');
  const jobsOnly = await h.derived.waitStates({ filter: { waitStateType: 'JOB' } });
  assert.deepEqual(
    jobsOnly.items.map((w) => w.elementId),
    ['pay'],
  );
  await assert.rejects(h.derived.waitStates({ filter: { nope: 1 } }), (e) => e.code === 'invalid-query');
});

test('correlated message subscriptions are searchable', async () => {
  const h = makeHarness();
  await h.store.correlation.subscribe({
    id: '3100',
    kind: 'message',
    name: 'paid',
    correlationKey: 'o-1',
    processInstanceKey: '5100',
    elementInstanceKey: '3101',
    elementId: 'wait',
    interrupting: true,
    tenantId: '<default>',
    processDefinitionKey: '100',
    bpmnProcessId: 'order',
  });
  await h.router.publish({ name: 'paid', correlationKey: 'o-1' });
  const result = await h.derived.correlatedMessageSubscriptions({ filter: { messageName: 'paid' } });
  assert.deepEqual(
    result.items.map((r) => [r.subscriptionKey, r.processInstanceKey, r.elementId]),
    [['3100', '5100', 'wait']],
  );
});

test('user task audit logs search projects user task lifecycle and filters/sorts cleanly', async () => {
  const h = makeHarness();
  const context = { at: '2026-01-01T00:00:00.000Z', tenantId: '<default>', processDefinitionKey: '100', processDefinitionId: 'order', processDefinitionVersion: 1 };
  const pik = '5200';
  const ut = '9501';
  await h.project({
    records: [
      { processInstanceKey: pik, sequence: 1, valueType: 'processInstance', intent: 'activated', key: pik },
      { processInstanceKey: pik, sequence: 2, valueType: 'userTask', intent: 'created', key: ut, elementId: 'review', elementInstanceKey: '9502' },
      { processInstanceKey: pik, sequence: 3, valueType: 'userTask', intent: 'assigned', key: ut, value: { assignee: 'bob', actorType: 'USER', actorId: 'admin' } },
      { processInstanceKey: pik, sequence: 4, valueType: 'userTask', intent: 'completed', key: ut },
    ],
    context,
  });

  await assert.rejects(h.derived.userTaskAuditLogs('9999', {}), (e) => e.code === 'not-found');
  await assert.rejects(h.derived.userTaskAuditLogs(ut, {}, { tenantIds: ['other'] }), (e) => e.code === 'not-found');

  const all = await h.derived.userTaskAuditLogs(ut, { sort: [{ field: 'auditLogKey', order: 'DESC' }] });
  assert.deepEqual(
    all.items.map((i) => i.operationType),
    ['COMPLETE', 'ASSIGN', 'CREATE'],
  );
  const assign = await h.derived.userTaskAuditLogs(ut, { filter: { operationType: 'ASSIGN' } });
  assert.equal(assign.items.length, 1);
  assert.equal(assign.items[0].actorId, 'admin');
  assert.equal(assign.items[0].relatedEntityKey, 'bob');
});

test('effective variables include a local override beyond the first page', async () => {
  const h = makeHarness();
  await instance(h);
  await h.store.projections.apply(
    Array.from({ length: 10_001 }, (_, i) =>
      rec('9000', 10 + i, 'variable', 'created', String(10000 + i), {
        scopeKey: i === 10000 ? '9002' : '9000',
        value: { name: i === 10000 ? 'amount' : 'padding', value: i },
      }),
    ),
    CTX('100'),
  );
  const result = await h.derived.userTaskEffectiveVariables('9003', {});
  assert.equal(result.items.find((v) => v.name === 'amount').scopeKey, '9002');
});

test('wait states count every page and batch only the requested element types', async () => {
  const h = makeHarness();
  await instance(h);
  const { projections } = h.store;
  await projections.apply(
    [
      ...Array.from({ length: 10_000 }, (_, i) =>
        rec('9000', 10 + i, 'elementInstance', 'activated', String(10000 + i), {
          elementId: 'review',
          scopeKey: '9000',
          value: { bpmnElementType: 'userTask', role: 'activity' },
        }),
      ),
      rec('9000', 10010, 'userTask', 'created', '20000', { elementId: 'review', elementInstanceKey: '19999', value: { headers: {} } }),
    ],
    CTX('100'),
  );
  const query = projections.query;
  let taskQueries = 0;
  const types = new Set();
  projections.query = async (entity, q) => {
    if (entity === 'userTask') taskQueries++;
    const page = await query(entity, q);
    if (entity === 'elementInstance') for (const row of page.rows) types.add(row.type);
    return page;
  };
  const result = await h.derived.waitStates({ filter: { waitStateType: { $eq: 'USER_TASK' } }, page: { from: 1, limit: 1 } });
  assert.equal(result.page.totalItems, 2);
  assert.equal(result.items[0].details.taskKey, '20000');
  assert.deepEqual([...types], ['USER_TASK']);
  assert.ok(taskQueries < 20, `${taskQueries} task queries`);

  const descending = await h.derived.waitStates({
    filter: { waitStateType: 'USER_TASK' },
    sort: [{ field: 'elementId' }, { field: 'elementInstanceKey', order: 'DESC' }],
    page: { from: 1, limit: 1 },
  });
  assert.equal(descending.page.totalItems, 2);
  assert.equal(descending.items[0].details.taskKey, '9003');
  await assert.rejects(h.derived.waitStates({ sort: [{ field: 'rootProcessInstanceKey' }] }), {
    code: 'invalid-query',
    message: 'elementInstance cannot sort by rootProcessInstanceKey',
  });
});

test('a receive task held by a job is found among the job waits', async () => {
  const h = makeHarness();
  await instance(h);
  await h.store.projections.apply(
    [rec('9000', 10, 'elementInstance', 'activated', '9100', { elementId: 'wait', scopeKey: '9000', value: { bpmnElementType: 'receiveTask', role: 'activity' } })],
    CTX('100'),
  );
  const job = {
    jobKey: '9101',
    processInstanceKey: '9000',
    elementInstanceKey: '9100',
    elementId: 'wait',
    bpmnProcessId: 'order',
    type: 'listener',
    mode: 'job',
    retries: 3,
    headers: {},
    variables: {},
  };
  await h.jobs.register({ processInstanceKey: '9000', tenantId: '<default>', definitionKey: '100', job }, 'token');
  const found = async (waitStateType) => (await h.derived.waitStates({ filter: { waitStateType } })).items.map((i) => i.elementInstanceKey);
  assert.deepEqual(await found('JOB'), ['9100']);
  assert.deepEqual(await found('MESSAGE'), []);
  assert.deepEqual(await found('NOTHING'), []);
});
