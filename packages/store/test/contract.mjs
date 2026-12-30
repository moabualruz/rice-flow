// The shared store contract: every implementation (memory, PostgreSQL, OpenSearch search) runs this suite unchanged.
//
//   runContract('memory', async ({ clock }) => ({ store, close }))
//
// The factory receives a controllable clock and must return a fresh, empty store bound to it.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { initialState, step } from '../../bpmn-runtime/src/index.ts';
import { testEvaluator } from '../../bpmn-runtime/test/support/feel.mjs';
import { chain, end, process, serviceTask, start } from '../../bpmn-runtime/test/support/ir.mjs';
import { decodeCursor, encodeCursor, FIRST_KEY, isStoreError, validateRow } from '../src/index.ts';

const T0 = Date.parse('2026-01-01T00:00:00.000Z');

export function makeClock() {
  let now = T0;
  let tick = 0;
  return {
    tick: (ms) => {
      tick = ms;
    },
    now: () => {
      const value = now;
      now += tick;
      return value;
    },
    advance: (ms) => (now += ms),
    set: (ms) => (now = ms),
  };
}

async function rejectsCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(isStoreError(error), `expected a StoreError, got ${error}`);
    assert.equal(error.code, code, error.message);
    return true;
  });
}

const iso = (ms) => new Date(ms).toISOString();

function processInstance(key, extra = {}) {
  return {
    processDefinitionId: 'order',
    processDefinitionName: 'Order',
    processDefinitionVersion: 1,
    processDefinitionVersionTag: null,
    startDate: iso(T0),
    endDate: null,
    state: 'ACTIVE',
    suspendedDate: null,
    hasIncident: false,
    tenantId: '<default>',
    processInstanceKey: key,
    processDefinitionKey: '100',
    parentProcessInstanceKey: null,
    parentElementInstanceKey: null,
    rootProcessInstanceKey: null,
    tags: [],
    businessId: null,
    ...extra,
  };
}

const decision = (key) => ({
  entity: 'decisionInstance',
  row: {
    businessId: null,
    decisionDefinitionId: 'tier',
    decisionDefinitionKey: '70',
    decisionDefinitionName: 'Tier',
    decisionDefinitionType: 'DECISION_TABLE',
    decisionDefinitionVersion: 1,
    decisionEvaluationInstanceKey: key,
    decisionEvaluationKey: key.split('-')[0],
    elementInstanceKey: null,
    evaluationDate: iso(T0),
    evaluationFailure: null,
    processDefinitionKey: null,
    processInstanceKey: null,
    result: '"small"',
    rootDecisionDefinitionKey: '70',
    rootProcessInstanceKey: null,
    state: 'EVALUATED',
    tenantId: '<default>',
  },
});

function pdef(key, id, version, extra = {}) {
  return {
    name: id,
    resourceName: `${id}.bpmn`,
    version,
    versionTag: null,
    processDefinitionId: id,
    tenantId: '<default>',
    processDefinitionKey: key,
    hasStartForm: false,
    state: 'ACTIVE',
    ...extra,
  };
}

function variable(key, pik, scopeKey, name, value) {
  return { name, tenantId: '<default>', variableKey: key, scopeKey, processInstanceKey: pik, rootProcessInstanceKey: null, value, isTruncated: false };
}

function elementInstance(key, pik, elementId, state, extra = {}) {
  return {
    processDefinitionId: 'order',
    startDate: iso(T0),
    endDate: null,
    elementId,
    elementName: elementId,
    type: 'SERVICE_TASK',
    state,
    hasIncident: false,
    tenantId: '<default>',
    elementInstanceKey: key,
    processInstanceKey: pik,
    rootProcessInstanceKey: null,
    processDefinitionKey: '100',
    incidentKey: null,
    flowScopeKey: pik,
    ...extra,
  };
}

function userTask(key, pik, extra = {}) {
  return {
    name: 'Review',
    state: 'CREATED',
    assignee: null,
    elementId: 'review',
    candidateGroups: [],
    candidateUsers: [],
    processDefinitionId: 'order',
    creationDate: iso(T0),
    completionDate: null,
    followUpDate: null,
    dueDate: null,
    tenantId: '<default>',
    externalFormReference: null,
    processDefinitionVersion: 1,
    customHeaders: {},
    priority: 50,
    userTaskKey: key,
    elementInstanceKey: String(BigInt(key) + 1n),
    processName: null,
    processDefinitionKey: '100',
    processInstanceKey: pik,
    rootProcessInstanceKey: null,
    businessId: null,
    formKey: null,
    tags: [],
    ...extra,
  };
}

const up = (entity, row) => ({ entity, row });

function job(key, extra = {}) {
  return {
    jobKey: key,
    type: 'pay',
    processInstanceKey: '1000',
    elementInstanceKey: String(BigInt(key) + 1n),
    elementId: 'pay',
    processDefinitionId: 'order',
    processDefinitionKey: '100',
    tenantId: '<default>',
    customHeaders: { a: '1' },
    variables: { amount: 5 },
    retries: 3,
    taskToken: `token-${key}`,
    ...extra,
  };
}

function sub(id, extra = {}) {
  return {
    id,
    kind: 'message',
    name: 'paid',
    correlationKey: 'order-1',
    tenantId: '<default>',
    processInstanceKey: '5000',
    elementInstanceKey: String(BigInt(id) + 1n),
    elementId: 'wait',
    processDefinitionKey: '100',
    bpmnProcessId: 'order',
    interrupting: true,
    ...extra,
  };
}

const msg = (extra = {}) => ({ name: 'paid', correlationKey: 'order-1', tenantId: '<default>', variables: { ok: true }, timeToLiveMs: 60_000, ...extra });

// Real engine output: bpmn-runtime's reducer on a one-job process.
const ENGINE_MODEL = process({ id: 'order', elements: [start('s'), serviceTask('w', 'pay'), end('e')], flows: chain('s', 'w', 'e') });
const ENGINE_KEYS = { start: '2251799813685250', end: '2251799813686250' };
const ENGINE_PI = ENGINE_KEYS.start;
const ENGINE_ENV = { now: '2026-01-01T00:00:00.000Z', feel: testEvaluator };
const engineStart = () => step(ENGINE_MODEL, initialState(), { type: 'start', variables: {}, key: ENGINE_KEYS }, ENGINE_ENV);
const engineStep = (state, event) => step(ENGINE_MODEL, state, event, ENGINE_ENV);
const projectRecords = (commands) => commands.filter((c) => c.type === 'project').flatMap((c) => c.records);
const CONTEXT = { at: '2026-01-01T00:00:00.000Z', tenantId: '<default>', processDefinitionKey: '100', processDefinitionId: 'order', processDefinitionVersion: 1 };
const rec = (valueType, intent, key, sequence, extra = {}, pik = key) => ({ processInstanceKey: pik, sequence, valueType, intent, key, ...extra });

const keysOf = (page, field) => page.items.map((item) => item[field]);

export function runContract(name, factory) {
  const withStore = (title, fn) =>
    test(title, async () => {
      const clock = makeClock();
      const { store, close, seed } = await factory({ clock: clock.now });
      try {
        await fn({ ...store, seed }, clock);
      } finally {
        await close();
      }
    });

  describe(`${name}: projections`, () => {
    withStore('a decision is committed once even without history rows', async ({ projections: p }) => {
      const first = { decisionEvaluationKey: '800', output: 1, decisionDefinitionKey: '70', decisionDefinitionVersion: 1 };
      const second = { ...first, output: 2, decisionDefinitionVersion: 2 };
      const results = await Promise.all([first, second].map((value) => p.commitDecision(value, [])));
      assert.deepEqual(results[0], results[1]);
      assert.deepEqual(await p.decision('800'), results[0]);
      await p.deleteDecisionInstance('800');
      assert.equal(await p.decision('800'), undefined, 'the answer goes with its history');
    });

    withStore('only new timer reservations require the latest active process in the tenant', async ({ projections: p }) => {
      await p.write([{ entity: 'processDefinition', row: pdef('100', 'order', 1) }]);
      await p.reserveStart('100', '5000', 'timer');
      await p.write([
        { entity: 'processDefinition', row: pdef('101', 'order', 2) },
        { entity: 'processDefinition', row: pdef('102', 'order', 3, { tenantId: 'other' }) },
        { entity: 'processDefinition', row: pdef('103', 'other', 4) },
      ]);
      await rejectsCode(p.reserveStart('100', '5001', 'timer'), 'invalid-state');
      assert.equal(await p.reservedDefinition('5001'), undefined);
      await p.reserveStart('100', '5000', 'timer');
      await p.reserveStart('100', '5002');
      await p.reserveStart('101', '5003', 'timer');
      await p.drainDefinition('101');
      await p.reserveStart('100', '5004', 'timer');
    });

    withStore('a reservation protects the definition until its instance takes over', async ({ projections: p }) => {
      await p.write([{ entity: 'processDefinition', row: pdef('100', 'order', 1) }]);
      await p.reserveStart('100', '5000');
      assert.equal(await p.reservedDefinition('5000'), '100');
      await p.drainDefinition('100');
      assert.equal((await p.get('processDefinition', '100')).state, 'DRAINING');
      await rejectsCode(p.reserveStart('100', '5001'), 'invalid-state');
      await p.apply([rec('processInstance', 'activated', '5000', 1)], CONTEXT);
      assert.equal(await p.reservedDefinition('5000'), undefined);
      await p.drainDefinition('100');
      assert.ok(await p.get('processDefinition', '100'));
      await p.reserveStart('100', '5000'); // the start is delivered again after its instance took over
      await rejectsCode(p.reserveStart('101', '5000'), 'conflict');
      await p.apply([rec('processInstance', 'completed', '5000', 2)], CONTEXT);
      await p.drainDefinition('100');
      assert.equal(await p.get('processDefinition', '100'), undefined);
      await p.reserveStart('100', '5000');
      await rejectsCode(p.reserveStart('100', '5002'), 'not-found');
    });

    withStore('an abandoned start does not hold its definition for ever', async ({ projections: p }, clock) => {
      await p.write([{ entity: 'processDefinition', row: pdef('100', 'order', 1) }]);
      await p.reserveStart('100', '5000');
      clock.advance(6 * 86_400_000);
      await p.drainDefinition('100');
      assert.equal((await p.get('processDefinition', '100')).state, 'DRAINING');
      clock.advance(86_400_000);
      await p.drainDefinition('100', true);
      assert.equal(await p.get('processDefinition', '100'), undefined);
    });

    withStore('clock revisions advance across pins and resets', async ({ projections: p }) => {
      assert.deepEqual(await p.setClock(123), { revision: 1, pinnedAtMs: 123 });
      assert.deepEqual(await p.setClock(null), { revision: 2, pinnedAtMs: null });
      assert.deepEqual(await p.readClock(), { revision: 2, pinnedAtMs: null });
    });

    withStore('history deletion waits for keyed start release', async ({ correlation: c, projections: p }) => {
      await c.replaceStartSubscriptions('order', '<default>', [
        { kind: 'message', name: 'paid', tenantId: '<default>', bpmnProcessId: 'order', processDefinitionKey: '100', elementId: 'start', subscriptionKey: '3000' },
      ]);
      const [first] = (await c.publish(msg())).deliveries;
      const key = first.target.keys.start;
      await c.acknowledge(first.deliveryId);
      const second = await c.publish(msg());
      await p.apply([rec('processInstance', 'activated', key, 1), rec('processInstance', 'completed', key, 2)], CONTEXT);
      await rejectsCode(p.deleteProcessInstance(key), 'invalid-state');
      assert.equal((await c.releaseStart(key)).message.messageKey, second.messageKey);
      assert.equal(await p.deleteProcessInstance(key), true);
      assert.equal(await c.releaseStart(key), undefined);
    });

    withStore('a signal snapshot includes only the original starts and subscriptions', async ({ correlation: c }) => {
      const targets = () => c.signalTargets('alarm', '<default>', '123');
      const first = await targets();
      await c.subscribe(sub('2060', { kind: 'signal', name: 'alarm', correlationKey: undefined }));
      await c.replaceStartSubscriptions('fire', '<default>', [
        { kind: 'signal', name: 'alarm', tenantId: '<default>', bpmnProcessId: 'fire', processDefinitionKey: '110', elementId: 's', subscriptionKey: '3020' },
      ]);
      assert.deepEqual(await targets(), first);
    });

    withStore('a repeating subscription reserves early messages one at a time', async ({ correlation: c }) => {
      const first = await c.publish(msg());
      const second = await c.publish(msg());
      const subscription = sub('2080', { interrupting: false });
      const delivery = await c.subscribe(subscription);
      assert.equal(delivery.message?.messageKey, first.messageKey);
      assert.equal(await c.subscribe(subscription), undefined);
      const more = await c.acknowledge(delivery.deliveryId);
      assert.equal(more.message.messageKey, second.messageKey);
      assert.equal(await c.acknowledge(more.deliveryId), undefined);
    });

    withStore('real engine output projects to Camunda rows that pass the schema', async (store) => {
      await store.projections.write([{ entity: 'processDefinition', row: pdef('100', 'order', 1, { name: 'Order', elementNames: { w: 'Work' } }) }]);
      const first = engineStart();
      const r1 = await store.projections.apply(projectRecords(first.commands), CONTEXT);
      assert.equal(r1.unknown, 0);
      assert.ok(r1.ignored >= 1, 'the job record is ignored');
      const pi = await store.projections.get('processInstance', ENGINE_PI);
      assert.equal(pi.state, 'ACTIVE');
      assert.equal(pi.processDefinitionName, 'Order');
      assert.equal(pi.startDate, CONTEXT.at);
      const elements = await store.projections.search('elementInstance', { filter: { processInstanceKey: ENGINE_PI } });
      const byId = Object.fromEntries(elements.items.map((e) => [e.elementId, e]));
      assert.equal(byId.order.type, 'PROCESS');
      assert.equal(byId.s.type, 'START_EVENT');
      assert.equal(byId.s.state, 'COMPLETED');
      assert.equal(byId.w.type, 'SERVICE_TASK');
      assert.equal(byId.w.elementName, 'Work');
      assert.equal(byId.w.state, 'ACTIVE');
      const jobKey = Object.keys(first.state.jobs)[0];
      const second = engineStep(first.state, { type: 'jobCompleted', jobKey, payload: { variables: { paid: true } } });
      await store.projections.apply(projectRecords(second.commands), { ...CONTEXT, at: '2026-01-01T00:01:00.000Z' });
      const done = await store.projections.get('processInstance', ENGINE_PI);
      assert.equal(done.state, 'COMPLETED');
      assert.equal(done.endDate, '2026-01-01T00:01:00.000Z');
      const vars = await store.projections.search('variable', { filter: { processInstanceKey: ENGINE_PI } });
      assert.deepEqual(
        vars.items.map((v) => [v.name, v.value]),
        [['paid', 'true']],
      );
    });

    withStore('a migrated instance projects onto the target definition with the same element instance keys', async (store) => {
      await store.projections.write([
        { entity: 'processDefinition', row: pdef('100', 'order', 1, { name: 'Order', elementNames: { w: 'Work' } }) },
        { entity: 'processDefinition', row: pdef('101', 'order', 2, { name: 'Order', elementNames: { w2: 'Work again' } }) },
      ]);
      const first = engineStart();
      await store.projections.apply(projectRecords(first.commands), CONTEXT);
      const target = { ...process({ id: 'order', elements: [start('s'), serviceTask('w2', 'pay'), end('e')], flows: chain('s', 'w2', 'e') }), sha256: 'v2' };
      const plan = { targetIrSha256: 'v2', mappings: [{ sourceElementId: 'w', targetElementId: 'w2' }] };
      const migrated = engineStep(first.state, { type: 'migrate', plan, target });
      const result = await store.projections.apply(projectRecords(migrated.commands), { ...CONTEXT, processDefinitionKey: '101', processDefinitionVersion: 2 });
      assert.equal(result.unknown, 0);
      const pi = await store.projections.get('processInstance', ENGINE_PI);
      assert.equal(pi.processDefinitionKey, '101');
      assert.equal(pi.processDefinitionVersion, 2);
      const wKey = Object.values(first.state.instances).find((i) => i.elementId === 'w').key;
      const element = await store.projections.get('elementInstance', wKey);
      assert.equal(element.elementId, 'w2');
      assert.equal(element.elementName, 'Work again');
      assert.equal(element.processDefinitionKey, '101');
      assert.equal(element.state, 'ACTIVE');
    });

    withStore('apply is idempotent on (processInstanceKey, sequence) and skips stale records', async (store) => {
      const batch = projectRecords(engineStart().commands);
      const first = await store.projections.apply(batch, CONTEXT);
      assert.equal(first.applied, batch.length);
      assert.deepEqual(await store.projections.apply(batch, CONTEXT), { applied: 0, skipped: batch.length, ignored: 0, unknown: 0 });
      const later = [rec('processInstance', 'terminated', ENGINE_PI, batch.length + 5)];
      await store.projections.apply([...batch.slice(-1), ...later], CONTEXT);
      assert.equal((await store.projections.get('processInstance', ENGINE_PI)).state, 'TERMINATED');
    });

    withStore('apply refuses mixed instances, unordered sequences and malformed records atomically', async (store) => {
      const ok = rec('processInstance', 'activated', '8', 1, { value: { bpmnProcessId: 'order' } });
      await rejectsCode(store.projections.apply([ok, rec('processInstance', 'activated', '9', 2)], CONTEXT), 'invalid-record');
      await rejectsCode(store.projections.apply([ok, rec('variable', 'created', '20', 1, { value: { name: 'a', value: 1 } }, '8')], CONTEXT), 'invalid-record');
      await rejectsCode(store.projections.apply([ok, { ...ok, sequence: 2, processInstanceKey: 'x' }], CONTEXT), 'invalid-record');
      await rejectsCode(store.projections.apply([ok], { ...CONTEXT, at: 'never' }), 'invalid-argument');
      assert.equal(await store.projections.get('processInstance', '8'), undefined);
    });

    withStore('incidents flag their element and instance; unknown pairs are counted and skipped', async (store) => {
      const pik = '30';
      const ctx = { ...CONTEXT, processDefinitionKey: '100' };
      const result = await store.projections.apply(
        [
          rec('processInstance', 'activated', pik, 1, { value: { bpmnProcessId: 'order' } }),
          rec('elementInstance', 'activated', '31', 2, { elementId: 'w', scopeKey: pik, value: { bpmnElementType: 'serviceTask', role: 'activity' } }, pik),
          rec('incident', 'created', '32', 3, { elementId: 'w', elementInstanceKey: '31', value: { errorType: 'JOB_NO_RETRIES', errorMessage: 'boom', jobKey: '33' } }, pik),
          rec('timer', 'created', '34', 4, { elementId: 't' }, pik),
          rec('somethingNew', 'happened', '35', 5, {}, pik),
        ],
        ctx,
      );
      assert.deepEqual(result, { applied: 5, skipped: 0, ignored: 1, unknown: 1 });
      assert.equal((await store.projections.get('processInstance', pik)).hasIncident, true);
      const element = await store.projections.get('elementInstance', '31');
      assert.equal(element.hasIncident, true);
      assert.equal(element.incidentKey, '32');
      const incident = await store.projections.get('incident', '32');
      assert.equal(incident.errorHashCode, 3029739);
      assert.equal(incident.jobKey, '33');
      await store.projections.apply([rec('incident', 'resolved', '32', 6, { elementId: 'w', elementInstanceKey: '31' }, pik)], ctx);
      assert.equal((await store.projections.get('processInstance', pik)).hasIncident, false);
      assert.equal((await store.projections.get('incident', '32')).state, 'RESOLVED');
      assert.equal((await store.projections.get('elementInstance', '31')).incidentKey, null);
    });

    withStore('variable previews stop before a split surrogate pair', async (store) => {
      const prefix = 'x'.repeat(8189);
      const value = `${prefix}😀tail`;
      await store.projections.apply(
        [
          rec('processInstance', 'activated', '40', 1, { value: { bpmnProcessId: 'order' } }),
          rec('variable', 'created', '44', 2, { scopeKey: '40', value: { name: 'blob', value } }, '40'),
        ],
        CONTEXT,
      );
      const row = await store.projections.get('variable', '44');
      assert.equal(row.value.length, 8190);
      assert.equal(row.value, `"${prefix}`);
      assert.equal(row.fullValue, JSON.stringify(value));
      assert.equal(row.isTruncated, true);
    });

    withStore('user tasks and long variables project with Camunda defaults', async (store) => {
      const pik = '40';
      const long = 'x'.repeat(9000);
      await store.projections.apply(
        [
          rec('processInstance', 'activated', pik, 1, { value: { bpmnProcessId: 'order' } }),
          rec(
            'userTask',
            'created',
            '41',
            2,
            { elementId: 'review', elementInstanceKey: '42', value: { assignee: 'ann', candidateGroups: ['ops'], form: { kind: 'formKey', value: '43' }, headers: { h: '1' } } },
            pik,
          ),
          rec('variable', 'created', '44', 3, { scopeKey: pik, value: { name: 'blob', value: long } }, pik),
        ],
        CONTEXT,
      );
      const task = await store.projections.get('userTask', '41');
      assert.equal(task.assignee, 'ann');
      assert.deepEqual(task.candidateGroups, ['ops']);
      assert.equal(task.formKey, '43');
      assert.equal(task.priority, 50);
      const blob = await store.projections.get('variable', '44');
      assert.equal(blob.isTruncated, true);
      assert.equal(blob.value.length, 8191);
      assert.equal(blob.fullValue, JSON.stringify(long));
      await store.projections.apply([rec('userTask', 'completed', '41', 4, { elementId: 'review', elementInstanceKey: '42' }, pik)], CONTEXT);
      assert.equal((await store.projections.get('userTask', '41')).state, 'COMPLETED');
    });

    withStore('two keys for the same version in one batch reject the entire batch', async (store) => {
      await rejectsCode(
        store.projections.write([
          { entity: 'processDefinition', row: pdef('1', 'a', 1) },
          { entity: 'processDefinition', row: pdef('2', 'a', 1) },
        ]),
        'conflict',
      );
      assert.equal(await store.projections.get('processDefinition', '1'), undefined);
      assert.equal(await store.projections.get('processDefinition', '2'), undefined);
    });

    withStore('concurrent deployments leave only the highest version latest', async (store) => {
      const deploy = (version) => store.projections.write([{ entity: 'processDefinition', row: pdef(String(version), 'a', version) }]);
      await Promise.all([deploy(2), deploy(3)]);
      await deploy(1);
      const rows = await Promise.all(['1', '2', '3'].map((key) => store.projections.get('processDefinition', key)));
      assert.deepEqual(
        rows.map((row) => row.latest),
        [false, false, true],
      );
    });

    withStore('definition versions are unique per id and tenant, and the latest flag follows the highest version', async (store) => {
      await store.projections.write([{ entity: 'processDefinition', row: pdef('1', 'a', 1) }]);
      assert.equal((await store.projections.get('processDefinition', '1')).latest, true);
      await store.projections.write([{ entity: 'processDefinition', row: pdef('2', 'a', 2) }]);
      assert.equal((await store.projections.get('processDefinition', '1')).latest, false);
      assert.equal((await store.projections.get('processDefinition', '2')).latest, true);
      await rejectsCode(store.projections.write([{ entity: 'processDefinition', row: pdef('3', 'a', 2) }]), 'conflict');
      assert.equal(await store.projections.get('processDefinition', '3'), undefined, 'a refused write applies nothing');
      await store.projections.write([{ entity: 'processDefinition', row: pdef('4', 'a', 2, { tenantId: 't2' }) }]);
      assert.equal((await store.projections.latestVersion('processDefinition', 'a', '<default>')).processDefinitionKey, '2');
      assert.equal((await store.projections.latestVersion('processDefinition', 'a', 't2')).processDefinitionKey, '4');
      assert.equal(await store.projections.latestVersion('processDefinition', 'missing', '<default>'), undefined);
      await store.projections.write([{ entity: 'processDefinition', key: '2', delete: true }]);
      assert.equal((await store.projections.get('processDefinition', '1')).latest, true, 'deleting the latest promotes the next');
    });

    withStore('allocateKeys with an operation id hands the same block to every retry', async (store) => {
      const a = await store.projections.allocateKeys(10, 'op-1');
      const b = await store.projections.allocateKeys(10, 'op-1');
      const c = await store.projections.allocateKeys(10, 'op-2');
      assert.deepEqual(a, b);
      assert.notDeepEqual(a, c);
    });

    withStore('row writes cover definitions and decision instances only', async (store) => {
      await store.projections.write([{ entity: 'processDefinition', row: pdef('100', 'order', 1) }]);
      await store.projections.write([{ entity: 'processDefinition', row: pdef('100', 'order', 1, { name: 'Order' }) }]);
      assert.equal((await store.projections.get('processDefinition', '100')).name, 'Order');
      await store.projections.write([{ entity: 'processDefinition', key: '100', delete: true }]);
      assert.equal(await store.projections.get('processDefinition', '100'), undefined);
      await rejectsCode(store.projections.write([{ entity: 'processInstance', row: processInstance('1') }]), 'invalid-record');
      await rejectsCode(store.projections.write([{ entity: 'processDefinition', row: { processDefinitionKey: '1' } }]), 'invalid-record');
    });

    withStore('history deletion removes non-active process instances and decision evaluations, refusing active ones', async (store) => {
      const first = engineStart();
      await store.projections.apply(projectRecords(first.commands), CONTEXT);
      const jobKey = Object.keys(first.state.jobs)[0];
      const wKey = Object.values(first.state.instances).find((i) => i.elementId === 'w').key;
      await store.jobs.insert({
        jobKey,
        type: 'pay',
        processInstanceKey: ENGINE_PI,
        elementInstanceKey: wKey,
        elementId: 'w',
        processDefinitionId: 'order',
        processDefinitionKey: '100',
        tenantId: '<default>',
        customHeaders: {},
        variables: {},
        retries: 3,
      });
      await store.correlation.subscribe(sub('2400', { processInstanceKey: ENGINE_PI, elementInstanceKey: wKey }));
      await rejectsCode(store.projections.deleteProcessInstance(ENGINE_PI), 'invalid-state');
      const done = engineStep(first.state, { type: 'jobCompleted', jobKey, payload: { variables: { paid: true } } });
      await store.projections.apply(projectRecords(done.commands), { ...CONTEXT, at: '2026-01-01T00:01:00.000Z' });
      await store.jobs.resolve(jobKey, { kind: 'complete' });
      assert.equal(await store.projections.deleteProcessInstance(ENGINE_PI), true);
      assert.equal(await store.projections.get('processInstance', ENGINE_PI), undefined);
      assert.equal(await store.projections.get('elementInstance', wKey), undefined);
      assert.equal(await store.jobs.get(jobKey), undefined);
      assert.equal(await store.projections.get('messageSubscription', '2400'), undefined);
      assert.equal((await store.projections.search('variable', { filter: { processInstanceKey: ENGINE_PI } })).items.length, 0);
      assert.equal((await store.projections.search('sequenceFlow', { filter: { processInstanceKey: ENGINE_PI } })).items.length, 0);
      assert.equal(await store.projections.deleteProcessInstance(ENGINE_PI), false, 'repeat deletion is idempotent');

      await store.projections.write([decision('800-1')]);
      for (const processInstanceKey of [{ $exists: false }, { $neq: '10' }, { $notIn: ['10'] }]) {
        const page = await store.projections.search('decisionInstance', { filter: { processInstanceKey } });
        assert.deepEqual(keysOf(page, 'decisionEvaluationInstanceKey'), ['800-1']);
      }
      assert.equal(await store.projections.deleteDecisionInstance('800'), 1);
      assert.equal(await store.projections.get('decisionInstance', '800-1'), undefined);
      assert.equal(await store.projections.deleteDecisionInstance('800'), 0);
    });

    withStore('a deleted process instance stays deleted when its applied records are replayed', async (store) => {
      const pik = '91';
      const batch = [rec('processInstance', 'activated', pik, 0, { value: { bpmnProcessId: 'order' } }), rec('processInstance', 'terminated', pik, 1)];
      assert.equal((await store.projections.apply(batch, CONTEXT)).applied, 2);
      assert.equal((await store.projections.get('processInstance', pik)).state, 'TERMINATED');
      assert.equal(await store.projections.deleteProcessInstance(pik), true);
      assert.equal(await store.projections.get('processInstance', pik), undefined);
      assert.deepEqual(await store.projections.apply(batch, CONTEXT), { applied: 0, skipped: 2, ignored: 0, unknown: 0 });
      assert.equal(await store.projections.get('processInstance', pik), undefined, 'the replayed batch does not bring the history back');
    });

    withStore('deleteDecisionRequirements removes every decision definition that belongs to it', async (store) => {
      await store.projections.write([
        {
          entity: 'decisionRequirements',
          row: { decisionRequirementsId: 'drg', decisionRequirementsKey: '500', decisionRequirementsName: 'Drg', resourceName: 'drg.dmn', tenantId: '<default>', version: 1 },
        },
        ...['501', '502', '503'].map((key, i) => ({
          entity: 'decisionDefinition',
          row: {
            decisionDefinitionId: `d${i}`,
            decisionDefinitionKey: key,
            decisionRequirementsId: 'drg',
            decisionRequirementsKey: '500',
            decisionRequirementsName: 'Drg',
            decisionRequirementsVersion: 1,
            name: `Decision ${i}`,
            tenantId: '<default>',
            version: 1,
          },
        })),
      ]);
      assert.equal(await store.projections.deleteDecisionRequirements('500'), 3);
      assert.equal(await store.projections.get('decisionRequirements', '500'), undefined);
      for (const key of ['501', '502', '503']) assert.equal(await store.projections.get('decisionDefinition', key), undefined);
      assert.equal(await store.projections.deleteDecisionRequirements('500'), 0, 'repeat deletion is idempotent');
    });

    withStore('the first conditional plan stays with its evaluation key, even when empty', async (store) => {
      const p = store.projections;
      const id = 'op/conditional';
      const block = await p.allocateKeys(1, id);
      assert.equal(await p.conditionalPlan(id), undefined);
      const starts = [{ definitionKey: '42', startEvent: 'start', keyBlock: await p.allocateKeys(10), processDefinitionVersion: 1, irSha256: 'hash', bpmnProcessId: 'p' }];
      assert.deepEqual(await p.conditionalPlan(id, starts), starts);
      assert.deepEqual(await p.conditionalPlan(id, []), starts);
      assert.deepEqual(await p.conditionalPlan(id), starts);
      assert.deepEqual(await p.allocateKeys(1, id), block);
      await p.allocateKeys(1, 'empty');
      assert.deepEqual(await p.conditionalPlan('empty', []), []);
      assert.deepEqual(await p.conditionalPlan('empty', starts), []);
    });

    withStore('allocateKeys hands out contiguous, disjoint 64-bit decimal blocks', async (store) => {
      const blocks = await Promise.all(Array.from({ length: 20 }, (_, i) => store.projections.allocateKeys(i + 1)));
      const seen = new Set();
      for (const [i, block] of blocks.entries()) {
        assert.match(block.start, /^[0-9]+$/);
        assert.ok(BigInt(block.start) >= FIRST_KEY);
        assert.equal(BigInt(block.end) - BigInt(block.start), BigInt(i + 1));
        for (let k = BigInt(block.start); k < BigInt(block.end); k++) {
          const key = String(k);
          assert.ok(!seen.has(key), `key ${key} allocated twice`);
          seen.add(key);
        }
      }
      await rejectsCode(store.projections.allocateKeys(0), 'invalid-argument');
    });
  });

  describe(`${name}: Camunda search semantics`, () => {
    // Keys of different lengths catch lexical sorting; nullable fields catch null ordering.
    const instances = [
      processInstance('9', { processDefinitionName: 'Beta', processDefinitionVersion: 2, startDate: '2026-01-03T00:00:00.000Z', businessId: 'b-1', tags: ['x', 'y'] }),
      processInstance('10', {
        processDefinitionName: null,
        processDefinitionVersion: 1,
        startDate: '2026-01-01T00:00:00.000Z',
        state: 'COMPLETED',
        endDate: '2026-01-05T00:00:00.000Z',
      }),
      processInstance('2251799813685249', { processDefinitionName: 'alpha', processDefinitionVersion: 3, startDate: '2026-01-02T00:00:00.000Z', businessId: 'a*1', tags: ['x'] }),
      processInstance('100', { processDefinitionName: 'Zed', processDefinitionVersion: 2, startDate: '2026-01-04T00:00:00.000Z', hasIncident: true }),
      processInstance('11', { processDefinitionName: '�', processDefinitionVersion: 5, startDate: '2026-01-06T00:00:00.000Z', tenantId: 'other' }),
      processInstance('12', { processDefinitionName: '\u{1F600}', processDefinitionVersion: 4, startDate: '2026-01-07T00:00:00.000Z', businessId: 'a?1' }),
    ];
    const seed = async (store) => {
      await store.seed(instances.map((row, i) => up('processInstance', row, row.processInstanceKey, i + 1)));
    };
    const search = (store, body) => store.projections.search('processInstance', body);

    withStore('instance filters keep numeric key order across pages', async (store) => {
      await store.seed(['10', '2', '99', '9007199254740993'].map((key) => up('variable', variable(key, key === '99' ? '3' : '12', '12', key, '1'))));
      const find = (processInstanceKey, page) => store.projections.search('variable', { filter: { processInstanceKey }, page });
      const first = await find('12', { limit: 2 });
      assert.deepEqual(keysOf(first, 'variableKey'), ['2', '10']);
      const last = await find('12', { after: first.page.endCursor, limit: 2 });
      assert.deepEqual(keysOf(last, 'variableKey'), ['9007199254740993']);
      assert.deepEqual(keysOf(await find('12', { before: last.page.startCursor, limit: 2 }), 'variableKey'), ['2', '10']);
      assert.deepEqual(keysOf(await find({ $lt: '12' }), 'variableKey'), ['99']);
    });

    withStore('default sort is the key ascending, numerically', async (store) => {
      await seed(store);
      const page = await search(store, {});
      assert.deepEqual(keysOf(page, 'processInstanceKey'), ['9', '10', '11', '12', '100', '2251799813685249']);
      assert.equal(page.page.totalItems, 6);
      assert.equal(page.page.hasMoreTotalItems, false);
      assert.deepEqual(Object.keys(page.items[0]), Object.keys(instances[0]));
    });

    withStore('strings sort by code point and nulls sort last in both directions', async (store) => {
      await seed(store);
      const asc = await search(store, { sort: [{ field: 'processDefinitionName' }] });
      assert.deepEqual(keysOf(asc, 'processDefinitionName'), ['Beta', 'Zed', 'alpha', '�', '\u{1F600}', null]);
      const desc = await search(store, { sort: [{ field: 'processDefinitionName', order: 'DESC' }] });
      assert.deepEqual(keysOf(desc, 'processDefinitionName'), ['\u{1F600}', '�', 'alpha', 'Zed', 'Beta', null]);
      const ties = await search(store, { sort: [{ field: 'processDefinitionVersion', order: 'DESC' }] });
      assert.deepEqual(keysOf(ties, 'processInstanceKey'), ['11', '12', '2251799813685249', '9', '100', '10']);
    });

    withStore('exact, $eq, $neq, $exists, $in and $notIn treat missing values as Camunda does', async (store) => {
      await seed(store);
      assert.deepEqual(keysOf(await search(store, { filter: { state: 'COMPLETED' } }), 'processInstanceKey'), ['10']);
      assert.deepEqual(keysOf(await search(store, { filter: { processDefinitionName: { $eq: 'Zed' } } }), 'processInstanceKey'), ['100']);
      assert.deepEqual(keysOf(await search(store, { filter: { processDefinitionName: { $neq: 'Zed' } } }), 'processInstanceKey'), ['9', '10', '11', '12', '2251799813685249']);
      assert.deepEqual(keysOf(await search(store, { filter: { businessId: { $exists: true } } }), 'processInstanceKey'), ['9', '12', '2251799813685249']);
      assert.deepEqual(keysOf(await search(store, { filter: { businessId: { $exists: false } } }), 'processInstanceKey'), ['10', '11', '100']);
      assert.deepEqual(keysOf(await search(store, { filter: { processInstanceKey: { $in: ['10', '100', '404'] } } }), 'processInstanceKey'), ['10', '100']);
      assert.deepEqual(keysOf(await search(store, { filter: { businessId: { $notIn: ['b-1'] } } }), 'processInstanceKey'), ['10', '11', '12', '100', '2251799813685249']);
      assert.deepEqual(keysOf(await search(store, { filter: { hasIncident: true } }), 'processInstanceKey'), ['100']);
    });

    withStore('$like supports * and ? with backslash escapes, case sensitive', async (store) => {
      await seed(store);
      assert.deepEqual(keysOf(await search(store, { filter: { businessId: { $like: 'a*' } } }), 'processInstanceKey'), ['12', '2251799813685249']);
      assert.deepEqual(keysOf(await search(store, { filter: { businessId: { $like: 'a\\*1' } } }), 'processInstanceKey'), ['2251799813685249']);
      assert.deepEqual(keysOf(await search(store, { filter: { businessId: { $like: 'a\\?1' } } }), 'processInstanceKey'), ['12']);
      assert.deepEqual(keysOf(await search(store, { filter: { businessId: { $like: '?-1' } } }), 'processInstanceKey'), ['9']);
      assert.deepEqual(keysOf(await search(store, { filter: { processDefinitionName: { $like: 'z*' } } }), 'processInstanceKey'), []);
      assert.deepEqual(keysOf(await search(store, { filter: { processDefinitionName: { $like: '%' } } }), 'processInstanceKey'), []);
    });

    const invalidInstants = ['2026-02-30T00:00:00Z', '2026-02-28T12:00:00', '2026-02-28'];
    const byStart = [
      { field: 'startDate', order: 'ASC' },
      { field: 'processInstanceKey', order: 'ASC' },
    ];

    test('a row may hold the date its model gave, also without an offset', () => {
      for (const dueDate of ['2026-02-28T12:00:00', '2024-02-29T12:00:00+02:00']) {
        const row = userTask('9', '9', { dueDate });
        assert.equal(validateRow('userTask', row), row);
      }
    });

    withStore('date filters require calendar instants with an explicit offset', async (store) => {
      for (const value of invalidInstants) {
        for (const startDate of [value, { $gte: value }, { $in: [value] }]) {
          await rejectsCode(search(store, { filter: { startDate } }), 'invalid-query');
        }
      }
      for (const startDate of ['2024-02-29T12:00Z', '2024-02-29T12:00:00.123456+02:00', '2024-02-29T12:00:00.123456789Z']) {
        assert.deepEqual((await search(store, { filter: { startDate } })).items, [], startDate);
      }
    });

    test('date cursors reject invalid operands but can page over legacy rows', () => {
      for (const startDate of invalidInstants) {
        const cursor = Buffer.from(JSON.stringify([startDate, 9])).toString('base64');
        assert.throws(() => decodeCursor('processInstance', byStart, cursor), { code: 'invalid-cursor' }, startDate);
        if (startDate.includes('T')) {
          const saved = encodeCursor('processInstance', byStart, processInstance('9', { startDate }));
          assert.deepEqual(decodeCursor('processInstance', byStart, saved), [new Date(startDate).toISOString(), '9']);
        }
      }
    });

    const sameMillisecond = () => [
      up('processInstance', processInstance('9', { startDate: '2026-01-01T00:00:00.123999999Z' })),
      up('processInstance', processInstance('10', { startDate: '2026-01-01T01:00:00.123001+01:00' })),
    ];

    withStore('date pages and ranges cut fractions to milliseconds', async (store) => {
      await store.seed(sameMillisecond());
      const page = (after) => search(store, { sort: byStart, page: { limit: 1, after } });
      const first = await page(undefined);
      assert.deepEqual(keysOf(first, 'processInstanceKey'), ['9']);
      assert.deepEqual(decodeCursor('processInstance', byStart, first.page.endCursor), [iso(T0 + 123), '9']);
      const second = await page(first.page.endCursor);
      assert.deepEqual(keysOf(second, 'processInstanceKey'), ['10']);
      assert.deepEqual((await page(second.page.endCursor)).items, []);
      for (const startDate of [iso(T0 + 123), { $in: ['2026-01-01T00:00:00.123999999Z'] }, { $lte: iso(T0 + 123) }]) {
        assert.deepEqual(keysOf(await search(store, { filter: { startDate } }), 'processInstanceKey'), ['9', '10']);
      }
    });

    withStore('date groups and distinct counts use UTC milliseconds', async (store) => {
      await store.seed(sameMillisecond());
      const groups = await store.projections.aggregate('processInstance', { where: { kind: 'all' }, groupBy: ['startDate'], distinct: 'startDate', latest: 'startDate', limit: 5 });
      assert.deepEqual(groups, [{ values: [iso(T0 + 123)], count: 2, distinct: 1, latest: iso(T0 + 123) }]);
    });

    withStore('range operators compare ints, dates and keys by value', async (store) => {
      await seed(store);
      assert.deepEqual(keysOf(await search(store, { filter: { processDefinitionVersion: { $gte: 3, $lt: 5 } } }), 'processInstanceKey'), ['12', '2251799813685249']);
      assert.deepEqual(keysOf(await search(store, { filter: { startDate: { $gt: '2026-01-02T00:00:00.000Z', $lte: '2026-01-04T01:00:00+01:00' } } }), 'processInstanceKey'), [
        '9',
        '100',
      ]);
      assert.deepEqual(keysOf(await search(store, { filter: { endDate: { $lt: '2027-01-01T00:00:00Z' } } }), 'processInstanceKey'), ['10']);
      assert.deepEqual(keysOf(await search(store, { filter: { processDefinitionVersion: { $in: [1, 2] } } }), 'processInstanceKey'), ['9', '10', '100']);
    });

    withStore('an empty $or is no condition, as in Camunda', async (store) => {
      await seed(store);
      const keys = async (filter) => keysOf(await search(store, { filter }), 'processInstanceKey');
      for (const filter of [{}, { tenantId: '<default>' }]) assert.deepEqual(await keys({ ...filter, $or: [] }), await keys(filter));
    });

    withStore('empty membership lists and explicit $and', async (store) => {
      await seed(store);
      const keys = async (filter) => keysOf(await search(store, { filter }), 'processInstanceKey');
      assert.deepEqual(await keys({ businessId: { $in: [] } }), []);
      assert.deepEqual(await keys({ businessId: { $notIn: [] } }), await keys({}));
      await rejectsCode(search(store, { filter: { $and: [] } }), 'invalid-query');
    });

    withStore('$or branches combine with the other conditions by AND', async (store) => {
      await seed(store);
      const page = await search(store, { filter: { tenantId: '<default>', $or: [{ state: 'COMPLETED' }, { processDefinitionVersion: { $gte: 4 } }] } });
      assert.deepEqual(keysOf(page, 'processInstanceKey'), ['10', '12']);
    });

    withStore('list fields: exact tags match all, element operators match any', async (store) => {
      await seed(store);
      assert.deepEqual(keysOf(await search(store, { filter: { tags: ['x'] } }), 'processInstanceKey'), ['9', '2251799813685249']);
      assert.deepEqual(keysOf(await search(store, { filter: { tags: ['x', 'y'] } }), 'processInstanceKey'), ['9']);
      await store.seed([
        up('userTask', userTask('300', '9', { candidateGroups: ['ops', 'finance'], candidateUsers: ['ann'] }), '9', 100),
        up('userTask', userTask('302', '10', { candidateGroups: ['sales'] }), '10', 100),
        up('userTask', userTask('304', '100'), '100', 100),
      ]);
      const ut = (filter) => store.projections.search('userTask', { filter }).then((p) => keysOf(p, 'userTaskKey'));
      assert.deepEqual(await ut({ candidateGroup: 'ops' }), ['300']);
      assert.deepEqual(await ut({ candidateGroup: { $in: ['sales', 'finance'] } }), ['300', '302']);
      assert.deepEqual(await ut({ candidateGroup: { $like: 'fin*' } }), ['300']);
      assert.deepEqual(await ut({ candidateGroup: { $neq: 'ops' } }), ['302', '304']);
      assert.deepEqual(await ut({ candidateGroup: { $exists: false } }), ['304']);
      assert.deepEqual(await ut({ candidateUser: 'ann' }), ['300']);
    });

    withStore('offset paging and forward and backward cursors walk the same order', async (store) => {
      await seed(store);
      const sort = [{ field: 'processDefinitionName', order: 'ASC' }];
      const all = keysOf(await search(store, { sort }), 'processInstanceKey');
      const offset = await search(store, { sort, page: { from: 2, limit: 2 } });
      assert.deepEqual(keysOf(offset, 'processInstanceKey'), all.slice(2, 4));
      const walked = [];
      let page = await search(store, { sort, page: { limit: 2 } });
      const cursors = [];
      while (page.items.length > 0) {
        walked.push(...keysOf(page, 'processInstanceKey'));
        cursors.push(page.page);
        assert.match(page.page.endCursor, /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);
        page = await search(store, { sort, page: { limit: 2, after: page.page.endCursor } });
      }
      assert.deepEqual(walked, all);
      assert.equal(page.page.startCursor, null);
      assert.equal(page.page.endCursor, null);
      const back = await search(store, { sort, page: { limit: 2, before: cursors[2].startCursor } });
      assert.deepEqual(keysOf(back, 'processInstanceKey'), all.slice(2, 4));
      assert.equal(back.page.totalItems, 6);
    });

    withStore('cursors decode to the documented JSON sort values', async (store) => {
      await seed(store);
      const page = await search(store, { sort: [{ field: 'startDate' }, { field: 'hasIncident' }], filter: { processInstanceKey: '2251799813685249' } });
      const decoded = Buffer.from(page.page.endCursor, 'base64').toString('utf8');
      assert.equal(decoded, '["2026-01-02T00:00:00.000Z",0,2251799813685249]');
    });

    withStore('invalid cursors, mixed paging and unknown fields are refused', async (store) => {
      await seed(store);
      await rejectsCode(search(store, { page: { after: 'not base64!' } }), 'invalid-cursor');
      await rejectsCode(search(store, { page: { after: Buffer.from('["x"]').toString('base64') } }), 'invalid-cursor');
      await rejectsCode(search(store, { page: { from: 1, after: Buffer.from('[1]').toString('base64') } }), 'invalid-query');
      await rejectsCode(search(store, { filter: { nope: 1 } }), 'invalid-query');
      await rejectsCode(search(store, { filter: { batchOperationIds: 'x' } }), 'invalid-query');
      await rejectsCode(search(store, { sort: [{ field: 'tags' }] }), 'invalid-query');
      await rejectsCode(search(store, { filter: { processInstanceKey: 'abc' } }), 'invalid-query');
      await rejectsCode(search(store, { filter: { processDefinitionVersion: { $like: '1' } } }), 'invalid-query');
    });

    withStore('variable value ranges compare numbers numerically', async (store) => {
      await seed(store);
      await store.seed([
        up('variable', variable('510', '9', '9', 'price', '5'), '9', 100),
        up('variable', variable('511', '10', '10', 'price', '10'), '10', 100),
        up('variable', variable('512', '100', '100', 'price', '"cheap"'), '100', 100),
        up('variable', variable('513', '11', '11', 'price', '2.5e1'), '11', 100),
      ]);
      const pi = (value) => search(store, { filter: { variables: [{ name: 'price', value }] } }).then((p) => keysOf(p, 'processInstanceKey'));
      assert.deepEqual(await pi({ $lt: '6' }), ['9']);
      assert.deepEqual(await pi({ $gte: '10', $lte: '25' }), ['10', '11']);
      assert.deepEqual(await pi({ $gt: '9' }), ['10', '11']);
    });

    withStore('malformed cursors are refused, never thrown through', async (store) => {
      await seed(store);
      const b64 = (s) => Buffer.from(s).toString('base64');
      await rejectsCode(search(store, { sort: [{ field: 'startDate' }], page: { after: b64('[99999999999999999999,1]') } }), 'invalid-cursor');
      await rejectsCode(search(store, { page: { after: b64('[{"n":"0"}]') } }), 'invalid-cursor');
      await rejectsCode(search(store, { page: { after: b64('[null]') } }), 'invalid-cursor');
      await rejectsCode(search(store, { page: { after: b64('[1.5]') } }), 'invalid-cursor');
      const ok = await search(store, { sort: [{ field: 'businessId' }], page: { after: b64('[null,9]') } });
      assert.deepEqual(keysOf(ok, 'processInstanceKey'), ['10', '11', '100']);
    });

    withStore('negation is two-valued: a missing field never makes a row disappear from both sides', async (store) => {
      await seed(store);
      const all = keysOf(await search(store, {}), 'processInstanceKey');
      const page = await store.projections.query('processInstance', {
        where: { kind: 'not', item: { kind: 'field', field: 'businessId', cond: { eq: 'b-1' } } },
        sort: [{ field: 'processInstanceKey', order: 'ASC' }],
        page: { mode: 'offset', from: 0, limit: 100 },
        totalCap: 10_000,
      });
      assert.deepEqual(
        page.rows.map((r) => r.processInstanceKey),
        all.filter((k) => k !== '9'),
      );
    });

    withStore('a cursor after a null in the middle of the sort tuple pages correctly', async (store) => {
      await seed(store);
      const sort = [{ field: 'state' }, { field: 'businessId' }];
      const all = keysOf(await search(store, { sort }), 'processInstanceKey');
      const walked = [];
      let page = await search(store, { sort, page: { limit: 1 } });
      while (page.items.length > 0) {
        walked.push(...keysOf(page, 'processInstanceKey'));
        page = await search(store, { sort, page: { limit: 1, after: page.page.endCursor } });
      }
      assert.deepEqual(walked, all);
    });

    withStore('list operators that must hold together apply to one element', async (store) => {
      await store.seed([up('userTask', userTask('300', '9', { candidateGroups: ['ops', 'finance'] })), up('userTask', userTask('302', '10', { candidateGroups: ['finops'] }))]);
      const ut = (filter) => store.projections.search('userTask', { filter }).then((p) => keysOf(p, 'userTaskKey'));
      assert.deepEqual(await ut({ candidateGroup: { $in: ['ops', 'finops'], $like: 'fin*' } }), ['302'], 'no element of 300 is both in the set and like fin*');
      assert.deepEqual(await ut({ candidateGroup: { $eq: 'ops', $like: 'fin*' } }), []);
    });

    withStore('numeric variable ranges are exact beyond 2^53', async (store) => {
      await seed(store);
      await store.seed([
        up('variable', variable('520', '9', '9', 'big', '9007199254740993')),
        up('variable', variable('521', '10', '10', 'big', '9007199254740992')),
        up('variable', variable('522', '11', '11', 'big', '-12.5')),
        up('variable', variable('523', '12', '12', 'big', '-12.25')),
      ]);
      const pi = (value) => search(store, { filter: { variables: [{ name: 'big', value }] } }).then((p) => keysOf(p, 'processInstanceKey'));
      assert.deepEqual(await pi({ $gt: '9007199254740992' }), ['9']);
      assert.deepEqual(await pi({ $lt: '-12.3' }), ['11']);
      assert.deepEqual(await pi({ $gte: '-12.25', $lte: '0' }), ['12']);
    });

    withStore('aggregate groups, counts exactly, counts distinct values and buckets time', async (store) => {
      await seed(store);
      await store.seed([
        up('elementInstance', elementInstance('600', '9', 'pay', 'ACTIVE')),
        up('elementInstance', elementInstance('601', '10', 'pay', 'ACTIVE', { hasIncident: true })),
        up('elementInstance', elementInstance('602', '10', 'pay', 'COMPLETED', { startDate: '2026-01-01T01:30:00.000Z' })),
        up('elementInstance', elementInstance('603', '9', 'ship', 'TERMINATED', { startDate: '2026-01-01T02:10:00.000Z' })),
      ]);
      const groups = await store.projections.aggregate('elementInstance', {
        where: { kind: 'all' },
        groupBy: ['elementId', 'state'],
        distinct: 'processInstanceKey',
        latest: 'startDate',
        limit: 100,
      });
      assert.deepEqual(
        groups.map((g) => [g.values, g.count, g.distinct, g.latest]),
        [
          [['pay', 'ACTIVE'], 2, 2, '2026-01-01T00:00:00.000Z'],
          [['pay', 'COMPLETED'], 1, 1, '2026-01-01T01:30:00.000Z'],
          [['ship', 'TERMINATED'], 1, 1, '2026-01-01T02:10:00.000Z'],
        ],
      );
      const incidents = await store.projections.aggregate('elementInstance', { where: { kind: 'field', field: 'hasIncident', cond: { eq: true } }, groupBy: [], limit: 1 });
      assert.deepEqual(
        incidents.map((g) => g.count),
        [1],
      );
      const none = await store.projections.aggregate('elementInstance', { where: { kind: 'field', field: 'elementId', cond: { eq: 'nope' } }, groupBy: [], limit: 1 });
      assert.deepEqual(none, []);
      const hourly = await store.projections.aggregate('elementInstance', { where: { kind: 'all' }, groupBy: [], bucket: { field: 'startDate', ms: 3_600_000 }, limit: 100 });
      assert.deepEqual(
        hourly.map((g) => [g.values[0], g.count]),
        [
          ['2026-01-01T00:00:00.000Z', 2],
          ['2026-01-01T01:00:00.000Z', 1],
          ['2026-01-01T02:00:00.000Z', 1],
        ],
      );
      const byInstance = await store.projections.aggregate('processInstance', { where: { kind: 'all' }, groupBy: ['businessId'], limit: 100 });
      assert.deepEqual(
        byInstance.map((g) => [g.values[0], g.count]),
        [
          ['a*1', 1],
          ['a?1', 1],
          ['b-1', 1],
          [null, 3],
        ],
        'null groups sort last',
      );
      await rejectsCode(store.projections.aggregate('elementInstance', { where: { kind: 'all' }, groupBy: ['elementId'], limit: 1 }), 'invalid-query');
      await rejectsCode(store.projections.aggregate('processInstance', { where: { kind: 'all' }, groupBy: ['tags'], limit: 10 }), 'invalid-query');
    });

    withStore('totalItems caps with hasMoreTotalItems', async (store) => {
      await seed(store);
      const result = await store.projections.query('processInstance', {
        where: { kind: 'all' },
        sort: [{ field: 'processInstanceKey', order: 'ASC' }],
        page: { mode: 'offset', from: 0, limit: 2 },
        totalCap: 3,
      });
      assert.equal(result.total, 3);
      assert.equal(result.capped, true);
      assert.equal(result.rows.length, 2);
    });

    withStore('tenant restriction from the caller applies to every search', async (store) => {
      await seed(store);
      const page = await store.projections.search('processInstance', {}, { tenantIds: ['other'] });
      assert.deepEqual(keysOf(page, 'processInstanceKey'), ['11']);
    });

    withStore('isLatestVersion keeps the highest version per id and tenant', async (store) => {
      await store.seed([
        up('processDefinition', pdef('1', 'a', 1)),
        up('processDefinition', pdef('2', 'a', 2)),
        up('processDefinition', pdef('3', 'b', 1)),
        up('processDefinition', pdef('4', 'a', 1, { tenantId: 't2' })),
      ]);
      const page = await store.projections.search('processDefinition', { filter: { isLatestVersion: true } });
      assert.deepEqual(keysOf(page, 'processDefinitionKey'), ['2', '3', '4']);
      assert.ok(!('irSha256' in page.items[0]));
    });

    withStore('cross-entity filters: variables, local variables, element instances and incidents', async (store) => {
      await seed(store);
      await store.seed([
        up('variable', variable('500', '9', '9', 'amount', '5'), '9', 100),
        up('variable', variable('501', '10', '10', 'amount', '7'), '10', 100),
        up('variable', variable('502', '100', '305', 'note', '"hi"'), '100', 100),
        up('elementInstance', elementInstance('600', '9', 'pay', 'ACTIVE'), '9', 101),
        up('elementInstance', elementInstance('601', '10', 'pay', 'COMPLETED'), '10', 101),
        up('elementInstance', elementInstance('602', '10', 'ship', 'ACTIVE'), '10', 102),
        up(
          'incident',
          {
            processDefinitionId: 'order',
            errorType: 'JOB_NO_RETRIES',
            errorMessage: 'boom',
            elementId: 'pay',
            creationTime: iso(T0),
            state: 'ACTIVE',
            tenantId: '<default>',
            incidentKey: '700',
            processDefinitionKey: '100',
            processInstanceKey: '100',
            rootProcessInstanceKey: null,
            elementInstanceKey: '603',
            jobKey: null,
            errorHashCode: 42,
          },
          '100',
          101,
        ),
        up('userTask', userTask('304', '100'), '100', 102),
      ]);
      const pi = (filter) => search(store, { filter }).then((p) => keysOf(p, 'processInstanceKey'));
      assert.deepEqual(await pi({ variables: [{ name: 'amount', value: '7' }] }), ['10']);
      assert.deepEqual(await pi({ variables: [{ name: 'amount', value: { $in: ['5', '7'] } }] }), ['9', '10']);
      assert.deepEqual(await pi({ variables: [{ name: 'amount', value: { $exists: false } }] }), ['11', '12', '100', '2251799813685249']);
      assert.deepEqual(await pi({ elementId: 'pay', elementInstanceState: 'ACTIVE' }), ['9']);
      assert.deepEqual(await pi({ elementId: 'ship' }), ['10']);
      assert.deepEqual(await pi({ errorMessage: { $like: 'bo*' } }), ['100']);
      assert.deepEqual(await pi({ incidentErrorHashCode: 42 }), ['100']);
      const ut = await store.projections.search('userTask', { filter: { localVariables: [{ name: 'note', value: '"hi"' }] } });
      assert.deepEqual(keysOf(ut, 'userTaskKey'), ['304']);
      const scoped = await store.projections.search('elementInstance', { filter: { elementInstanceScopeKey: '10' } });
      assert.deepEqual(keysOf(scoped, 'elementInstanceKey'), ['601', '602']);
    });
  });

  describe(`${name}: text search`, () => {
    const defs = [
      pdef('1', 'invoice-receipt', 1, { name: 'Café order receipt' }),
      pdef('2', 'shipping', 1, { name: 'Robert shipping handover' }),
      pdef('3', 'refund', 1, { name: 'Refund approval' }),
      pdef('4', 'receive-goods', 1, { name: 'Receive goods receipt receipt' }),
    ];
    const seed = (store) => store.seed(defs.map((row) => up('processDefinition', row)));
    const text = (store, query, mode, extra = {}) => store.projections.search('processDefinition', extra, { text: { query, mode } }).then((p) => keysOf(p, 'processDefinitionKey'));

    withStore('match is word based, case and accent insensitive', async (store) => {
      await seed(store);
      assert.deepEqual(await text(store, 'CAFE', 'match'), ['1']);
      assert.deepEqual(await text(store, 'order cafe', 'match'), ['1']);
      assert.deepEqual(await text(store, 'receip', 'match'), []);
    });

    withStore('prefix, substring, fuzzy and phonetic modes', async (store) => {
      await seed(store);
      assert.deepEqual(await text(store, 'receip', 'prefix'), ['1', '4']);
      assert.deepEqual(await text(store, 'pping han', 'substring'), ['2']);
      assert.deepEqual(await text(store, 'aFe Or', 'substring'), ['1']);
      assert.deepEqual(await text(store, 'recieve', 'fuzzy'), ['4']);
      assert.deepEqual(await text(store, 'Rupert', 'phonetic'), ['2']);
    });

    withStore('a substring empty after normalization matches nothing', async (store) => {
      await seed(store);
      assert.deepEqual(await text(store, '\u0301', 'substring'), []);
      assert.deepEqual(await store.projections.rank('processDefinition', { query: '\u0301', mode: 'substring' }), []);
      assert.deepEqual(await text(store, '-', 'substring'), ['1', '4']);
    });

    withStore('substring matches inside one field, never across two', async (store) => {
      await seed(store);
      assert.deepEqual(await text(store, 'receipt invoice', 'substring'), [], 'name and id are separate fields');
    });

    withStore('text search combines with Camunda filters and paging', async (store) => {
      await seed(store);
      assert.deepEqual(await text(store, 'receipt', 'match', { filter: { processDefinitionKey: { $neq: '1' } } }), ['4']);
      assert.deepEqual(await text(store, 'receipt', 'match', { page: { limit: 1 } }), ['1']);
    });

    withStore('rank breaks decision ties by text key', async (store) => {
      await store.seed([decision('9-1'), decision('72-1')]);
      const hits = await store.projections.rank('decisionInstance', { query: 'tier' });
      assert.deepEqual(
        hits.map((h) => h.row.decisionEvaluationInstanceKey),
        ['72-1', '9-1'],
      );
    });

    withStore('rank pages split equal scores by numeric key', async (store) => {
      await store.seed(['100', '9', '10'].map((key, i) => up('processDefinition', pdef(key, 'receipt', i + 1))));
      for (const [from, key] of ['9', '10', '100'].entries()) {
        const hits = await store.projections.rank('processDefinition', { query: 'receipt', from, limit: 1 });
        assert.deepEqual(
          hits.map((h) => h.row.processDefinitionKey),
          [key],
        );
      }
    });

    withStore('rank rejects invalid limits and offsets', async (store) => {
      await seed(store);
      const rank = (page) => store.projections.rank('processDefinition', { query: 'receipt', fields: ['name'], ...page });
      for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
        await rejectsCode(rank({ limit: value }), 'invalid-query');
        await rejectsCode(rank({ from: value }), 'invalid-query');
      }
      assert.deepEqual(await rank({ limit: 0, from: 0 }), []);
      assert.deepEqual(
        (await rank({ from: 1, limit: 1 })).map((h) => h.row.processDefinitionKey),
        ['1'],
      );
    });

    withStore('rank orders the strongest match first', async (store) => {
      await seed(store);
      const hits = await store.projections.rank('processDefinition', { query: 'receipt', mode: 'match', fields: ['name'], limit: 5 });
      assert.deepEqual(hits.map((h) => h.row.processDefinitionKey).sort(), ['1', '4']);
      assert.equal(hits[0].row.processDefinitionKey, '4');
      assert.ok(hits[0].score >= hits[1].score);
    });
  });

  describe(`${name}: jobs`, () => {
    withStore('projected cancellation closes registered and late jobs', async (store) => {
      await store.jobs.insert(job('10'));
      const records = ['10', '20'].map((key, i) => rec('job', 'canceled', key, i + 1, {}, '1000'));
      await store.projections.apply(records, CONTEXT);
      assert.equal((await store.jobs.get('10')).state, 'CANCELED');
      assert.equal((await store.jobs.insert(job('20'))).state, 'CANCELED');
      await store.projections.apply(records, CONTEXT);
      await store.jobs.insert(job('20', { taskToken: 'next' }));
      assert.deepEqual(await store.jobs.claim('pay', 'worker', 2, 1000, 0), []);
      await rejectsCode(store.jobs.resolve('10', { kind: 'complete' }), 'not-found');
    });

    withStore('disconnect cleanup belongs to one activation even without leasing', async (store, clock) => {
      await store.jobs.insert(job('20'));
      const [first] = await store.jobs.claim('pay', 'worker', 1, 10, 0);
      clock.advance(10);
      const [second] = await store.jobs.claim('pay', 'worker', 1, 30000, 0);
      assert.notEqual(first.activationId, second.activationId);
      await rejectsCode(store.jobs.resolve('20', { kind: 'release', activationId: first.activationId }), 'invalid-state');
      assert.deepEqual(await store.jobs.get('20'), second);
      await store.jobs.resolve('20', { kind: 'release', activationId: second.activationId });
      assert.equal((await store.jobs.claim('pay', 'next', 1, 1000, 0)).length, 1);
    });

    withStore('a job changeset commits all fields or none', async (store, clock) => {
      await store.jobs.insert(job('10'));
      const failed = await store.jobs.resolve('10', { kind: 'fail', retries: 0 });
      const update = { kind: 'update', retries: 2, timeout: 100, priority: 25 };
      await rejectsCode(store.jobs.resolve('10', update), 'invalid-state');
      assert.deepEqual(await store.jobs.get('10'), failed);
      await store.jobs.resolve('10', { kind: 'updateRetries', retries: 1 });
      const [active] = await store.jobs.claim('pay', 'worker', 1, 30000, 0);
      await rejectsCode(store.jobs.resolve('10', { ...update, priority: 2147483648 }), 'invalid-argument');
      assert.deepEqual(await store.jobs.get('10'), active);
      const row = await store.jobs.resolve('10', update);
      assert.deepEqual([row.retries, row.deadline, row.priority], [2, iso(clock.now() + 100), 25]);
    });

    withStore('insert is idempotent, refreshes the task token and refuses a different job under the key', async (store) => {
      const first = await store.jobs.insert(job('10'));
      assert.equal(first.state, 'CREATED');
      assert.equal(first.worker, '');
      const again = await store.jobs.insert(job('10', { taskToken: 'token-new' }));
      assert.equal(again.taskToken, 'token-new');
      await rejectsCode(store.jobs.insert(job('10', { type: 'other' })), 'conflict');
      await rejectsCode(store.jobs.insert(job('11', { retries: 0 })), 'invalid-record');
      const page = await store.projections.search('job', { filter: { type: 'pay' } });
      assert.deepEqual(keysOf(page, 'jobKey'), ['10']);
      assert.ok(!('taskToken' in page.items[0]));
    });

    withStore('a batch lease starts after selection on the store clock', async (store, clock) => {
      for (const key of ['1', '2']) await store.jobs.insert(job(key));
      clock.tick(500);
      const rows = await store.jobs.claim('pay', 'worker', 2, 1000, 0, { withLease: true });
      assert.equal(rows.length, 2);
      for (const row of rows) {
        assert.equal(row.deadline, iso(T0 + 1500));
        assert.equal(row.lastUpdateTime, iso(T0 + 500));
        assert.deepEqual(await store.projections.get('job', row.jobKey), row);
      }
      assert.ok(rows[0].leaseToken && rows[0].leaseToken !== rows[1].leaseToken);
    });

    withStore('claim leases by priority then key and never hands a leased job out twice', async (store, clock) => {
      await store.jobs.insert(job('30'));
      await store.jobs.insert(job('20', { priority: 10 }));
      await store.jobs.insert(job('40', { priority: 90 }));
      await store.jobs.insert(job('50', { type: 'other' }));
      const claimed = await store.jobs.claim('pay', 'w1', 2, 1000, 0);
      assert.deepEqual(
        claimed.map((j) => j.jobKey),
        ['40', '20'],
      );
      assert.equal(claimed[0].worker, 'w1');
      assert.equal(claimed[0].deadline, iso(clock.now() + 1000));
      assert.deepEqual(
        (await store.jobs.claim('pay', 'w2', 5, 1000, 0)).map((j) => j.jobKey),
        ['30'],
      );
      assert.deepEqual(await store.jobs.claim('pay', 'w2', 5, 1000, 0), []);
      clock.advance(1000);
      assert.deepEqual(
        (await store.jobs.claim('pay', 'w3', 5, 1000, 0)).map((j) => j.jobKey),
        ['40', '20', '30'],
      );
    });

    withStore('concurrent claims never return the same job', async (store) => {
      for (let i = 0; i < 40; i++) await store.jobs.insert(job(String(1000 + i * 2)));
      const results = await Promise.all(Array.from({ length: 8 }, (_, i) => store.jobs.claim('pay', `w${i}`, 7, 60_000, 0)));
      const keys = results.flat().map((j) => j.jobKey);
      assert.equal(new Set(keys).size, keys.length);
      assert.equal(keys.length, 40);
    });

    withStore('a waiting claim wakes when a job arrives', async (store) => {
      const waiting = store.jobs.claim('pay', 'w', 1, 1000, 3000);
      await new Promise((r) => setTimeout(r, 50));
      await store.jobs.insert(job('60'));
      const got = await waiting;
      assert.deepEqual(
        got.map((j) => j.jobKey),
        ['60'],
      );
    });

    withStore('a waiting claim ends when its caller is gone and takes no job', async (store) => {
      const caller = new AbortController();
      const started = Date.now();
      const waiting = store.jobs.claim('pay', 'w', 1, 60_000, 3000, { signal: caller.signal });
      await new Promise((r) => setTimeout(r, 50));
      caller.abort();
      assert.deepEqual(await waiting, []);
      assert.ok(Date.now() - started < 1500, 'the claim waited on for a caller that was gone');
      await store.jobs.insert(job('61'));
      assert.deepEqual(await store.jobs.claim('pay', 'w', 1, 60_000, 0, { signal: caller.signal }), []);
      assert.deepEqual(
        (await store.jobs.claim('pay', 'w2', 1, 1000, 0)).map((j) => j.jobKey),
        ['61'],
      );
    });

    withStore('complete, then a second completion is not found', async (store) => {
      await store.jobs.insert(job('70'));
      await store.jobs.claim('pay', 'w', 1, 1000, 0);
      const done = await store.jobs.resolve('70', { kind: 'complete', variables: { paid: true } });
      assert.equal(done.state, 'COMPLETED');
      assert.ok(done.endTime);
      await rejectsCode(store.jobs.resolve('70', { kind: 'complete' }), 'not-found');
      await rejectsCode(store.jobs.resolve('404', { kind: 'complete' }), 'not-found');
      const pending = await store.jobs.pendingOutcomes(10);
      assert.equal(pending.length, 1);
      assert.equal(pending[0].taskToken, 'token-70');
      assert.deepEqual(pending[0].outcome, { kind: 'complete', variables: { paid: true } });
      await store.jobs.acknowledgeOutcome(pending[0].outcomeId, pending[0].taskToken);
      assert.deepEqual(await store.jobs.pendingOutcomes(10), []);
    });

    withStore('fail with back-off, fail to zero raises the incident, updateRetries reopens', async (store, clock) => {
      await store.jobs.insert(job('80'));
      await store.jobs.claim('pay', 'w', 1, 1000, 0);
      const failed = await store.jobs.resolve('80', { kind: 'fail', retries: 2, errorMessage: 'later', retryBackOffMs: 500 });
      assert.equal(failed.state, 'FAILED');
      assert.equal(failed.hasFailedWithRetriesLeft, true);
      assert.deepEqual(await store.jobs.claim('pay', 'w', 1, 1000, 0), []);
      clock.advance(500);
      assert.equal((await store.jobs.claim('pay', 'w', 1, 1000, 0)).length, 1);
      assert.deepEqual(await store.jobs.pendingOutcomes(10), []);
      const incident = await store.jobs.resolve('80', { kind: 'fail', retries: 0, errorMessage: 'dead' });
      assert.equal(incident.retries, 0);
      assert.equal(incident.hasFailedWithRetriesLeft, false);
      assert.equal((await store.jobs.pendingOutcomes(10))[0].outcome.kind, 'fail');
      await rejectsCode(store.jobs.resolve('80', { kind: 'complete' }), 'invalid-state');
      assert.deepEqual(await store.jobs.claim('pay', 'w', 1, 1000, 0), []);
      const reopened = await store.jobs.resolve('80', { kind: 'updateRetries', retries: 1 });
      assert.equal(reopened.state, 'RETRIES_UPDATED');
      assert.equal((await store.jobs.claim('pay', 'w', 1, 1000, 0)).length, 1);
    });

    withStore('blank job errors count each worker once across omitted and empty messages', async (store) => {
      await store.jobs.insert(job('82'));
      for (const [worker, retries, message] of [
        ['a', 2, {}],
        ['a', 1, { errorMessage: '' }],
        ['b', 0, {}],
      ]) {
        await store.jobs.claim('pay', worker, 1, 1000, 0);
        await store.jobs.resolve('82', { kind: 'fail', retries, ...message });
      }
      const groups = await store.projections.aggregate('jobEvent', {
        where: { kind: 'field', field: 'kind', cond: { eq: 'FAILED' } },
        groupBy: ['errorCode', 'errorMessage'],
        distinct: 'worker',
        limit: 10,
      });
      assert.deepEqual(groups, [{ values: ['', ''], count: 3, distinct: 2 }]);
    });

    withStore('BPMN error, cancel, timeout and priority updates', async (store, clock) => {
      await store.jobs.insert(job('90'));
      await store.jobs.insert(job('92'));
      await rejectsCode(store.jobs.resolve('90', { kind: 'updateTimeout', timeoutMs: 100 }), 'invalid-state');
      await store.jobs.claim('pay', 'w', 1, 1000, 0);
      const extended = await store.jobs.resolve('90', { kind: 'updateTimeout', timeoutMs: 5000 });
      assert.equal(extended.deadline, iso(clock.now() + 5000));
      const thrown = await store.jobs.resolve('90', { kind: 'error', errorCode: 'NO_FUNDS', errorMessage: 'none' });
      assert.equal(thrown.state, 'ERROR_THROWN');
      assert.equal(thrown.errorCode, 'NO_FUNDS');
      assert.equal((await store.jobs.resolve('92', { kind: 'updatePriority', priority: 70 })).priority, 70);
      assert.equal((await store.jobs.resolve('92', { kind: 'cancel' })).state, 'CANCELED');
      assert.deepEqual(
        (await store.jobs.pendingOutcomes(10)).map((p) => p.jobKey),
        ['90'],
      );
      await rejectsCode(store.jobs.resolve('92', { kind: 'updateRetries', retries: 2 }), 'not-found');
    });

    withStore('claims honor the tenant restriction', async (store) => {
      await store.jobs.insert(job('94', { tenantId: 't1' }));
      await store.jobs.insert(job('96', { tenantId: 't2' }));
      assert.deepEqual(
        (await store.jobs.claim('pay', 'w', 5, 1000, 0, { tenantIds: ['t2'] })).map((j) => j.jobKey),
        ['96'],
      );
    });
    withStore('leased activations fence stale commands and stay with leasing workers', async (store, clock) => {
      await store.jobs.insert(job('100'));
      const [first] = await store.jobs.claim('pay', 'w1', 1, 1000, 0, { withLease: true });
      assert.equal(typeof first.leaseToken, 'string');
      clock.advance(1000);
      assert.deepEqual(await store.jobs.claim('pay', 'plain', 1, 1000, 0), []);
      const [second] = await store.jobs.claim('pay', 'w2', 1, 1000, 0, { withLease: true });
      assert.notEqual(second.leaseToken, first.leaseToken);
      await rejectsCode(store.jobs.resolve('100', { kind: 'complete', leaseToken: first.leaseToken }), 'invalid-state');
      await rejectsCode(store.jobs.resolve('100', { kind: 'fail', retries: 1, leaseToken: first.leaseToken }), 'invalid-state');
      assert.equal((await store.jobs.resolve('100', { kind: 'complete', leaseToken: second.leaseToken })).state, 'COMPLETED');
    });

    withStore('fail variables reach the next activation and the workflow', async (store) => {
      await store.jobs.insert(job('102'));
      await store.jobs.claim('pay', 'w', 1, 1000, 0);
      await store.jobs.resolve('102', { kind: 'fail', retries: 2, variables: { attempt: 1 } });
      const [again] = await store.jobs.claim('pay', 'w', 1, 1000, 0);
      assert.deepEqual(again.variables, { amount: 5, attempt: 1 });
      const pending = await store.jobs.pendingOutcomes(10);
      assert.deepEqual(
        pending.map((p) => p.outcome.kind),
        ['fail'],
      );
    });

    withStore('a task token carries one outcome; later outcomes of the job wait for its next activity', async (store) => {
      await store.jobs.insert(job('104'));
      await store.jobs.resolve('104', { kind: 'fail', retries: 0, errorMessage: 'dead' });
      await store.jobs.resolve('104', { kind: 'updateRetries', retries: 1 });
      await store.jobs.resolve('104', { kind: 'complete' });
      let pending = await store.jobs.pendingOutcomes(10);
      assert.deepEqual(
        pending.map((p) => [p.outcome.kind, p.taskToken]),
        [['fail', 'token-104']],
        'one outcome per job: the oldest',
      );
      await store.jobs.acknowledgeOutcome(pending[0].outcomeId, 'token-104');
      assert.equal((await store.jobs.get('104')).taskToken, null, 'the handed token is consumed');
      assert.deepEqual(await store.jobs.pendingOutcomes(10), [], 'the completion waits for the next activity');
      await store.jobs.insert(job('104', { taskToken: 'token-104b' }));
      pending = await store.jobs.pendingOutcomes(10);
      assert.deepEqual(
        pending.map((p) => [p.outcome.kind, p.taskToken]),
        [['complete', 'token-104b']],
      );
      await store.jobs.releaseToken('104', 'token-other');
      assert.equal((await store.jobs.get('104')).taskToken, 'token-104b', 'a stale token releases nothing');
      await store.jobs.releaseToken('104', 'token-104b');
      assert.deepEqual(await store.jobs.pendingOutcomes(10), [], 'a gone activity leaves the outcome waiting');
      await store.jobs.insert(job('104', { taskToken: 'token-104c' }));
      pending = await store.jobs.pendingOutcomes(10);
      assert.deepEqual(
        pending.map((p) => p.taskToken),
        ['token-104c'],
      );
      await store.jobs.acknowledgeOutcome(pending[0].outcomeId, 'token-104c');
      assert.deepEqual(await store.jobs.pendingOutcomes(10), []);
    });

    withStore('priority is a signed 32-bit integer defaulting to 0', async (store) => {
      assert.equal((await store.jobs.insert(job('106'))).priority, 0);
      assert.equal((await store.jobs.insert(job('108', { priority: -5 }))).priority, -5);
      await rejectsCode(store.jobs.insert(job('110', { priority: 2 ** 31 })), 'invalid-record');
      assert.equal((await store.jobs.resolve('106', { kind: 'updatePriority', priority: 2 ** 31 - 1 })).priority, 2 ** 31 - 1);
      await rejectsCode(store.jobs.resolve('106', { kind: 'updatePriority', priority: -(2 ** 31) - 1 }), 'invalid-argument');
      assert.deepEqual(
        (await store.jobs.claim('pay', 'w', 5, 1000, 0)).map((j) => j.jobKey),
        ['106', '108'],
      );
    });

    withStore('migrating an open job updates its element and definition metadata, keeping state and token', async (store) => {
      await store.jobs.insert(
        job('120', { elementId: 'oldTask', elementInstanceKey: '21', processDefinitionId: 'order', processDefinitionKey: '100', processDefinitionVersion: 1 }),
      );
      await store.jobs.insert(job('122', { elementId: 'doneTask', elementInstanceKey: '22' }));
      await store.jobs.resolve('122', { kind: 'complete' });
      const migrated = await store.jobs.migrate({
        jobKey: '120',
        elementId: 'newTask',
        elementInstanceKey: '21',
        processDefinitionKey: '101',
        processDefinitionId: 'orderV2',
        processDefinitionVersion: 2,
      });
      assert.equal(migrated.elementId, 'newTask');
      assert.equal(migrated.processDefinitionKey, '101');
      assert.equal(migrated.processDefinitionId, 'orderV2');
      assert.equal(migrated.processDefinitionVersion, 2);
      assert.equal(migrated.state, 'CREATED');
      assert.equal(migrated.taskToken, 'token-120');
      assert.equal((await store.jobs.get('120')).elementId, 'newTask');
      assert.equal(
        await store.jobs.migrate({
          jobKey: '122',
          elementId: 'other',
          processDefinitionKey: '101',
          processDefinitionId: 'orderV2',
          processDefinitionVersion: 2,
        }),
        undefined,
        'terminal jobs are ignored',
      );
      assert.equal(
        await store.jobs.migrate({
          jobKey: '99999',
          elementId: 'other',
          processDefinitionKey: '101',
          processDefinitionId: 'orderV2',
          processDefinitionVersion: 2,
        }),
        undefined,
        'missing jobs are ignored',
      );
      const reinserted = await store.jobs.insert(
        job('120', {
          elementId: 'newTask',
          elementInstanceKey: '21',
          processDefinitionId: 'orderV2',
          processDefinitionKey: '101',
          processDefinitionVersion: 2,
          taskToken: 'token-120b',
        }),
      );
      assert.equal(reinserted.taskToken, 'token-120b');
    });
  });

  describe(`${name}: message correlation`, () => {
    withStore('an early message is buffered and drained by the subscription that opens later', async (store) => {
      const published = await store.correlation.publish(msg());
      assert.equal(published.buffered, true);
      assert.deepEqual(published.deliveries, []);
      const drained = await store.correlation.subscribe(sub('2000'));
      assert.equal(drained.messageKey, published.messageKey);
      assert.deepEqual(drained.variables, { ok: true });
      assert.equal((await store.correlation.subscribe(sub('2000'))).messageKey, published.messageKey);
      assert.equal(await store.correlation.subscribe(sub('2002', { processInstanceKey: '5002' })), undefined);
      assert.equal(await store.correlation.subscribe(sub('2004', { bpmnProcessId: 'billing' })).then((m) => m?.messageKey), published.messageKey);
      await rejectsCode(store.correlation.subscribe(sub('2000', { name: 'other' })), 'conflict');
      const rows = await store.projections.search('messageSubscription', { filter: { messageSubscriptionState: 'CORRELATED' } });
      assert.deepEqual(keysOf(rows, 'messageSubscriptionKey'), ['2000', '2004']);
    });

    withStore('a late message after its time to live is not delivered; time to live 0 is never buffered', async (store, clock) => {
      await store.correlation.publish(msg({ timeToLiveMs: 1000 }));
      clock.advance(1000);
      assert.equal(await store.correlation.subscribe(sub('2010')), undefined);
      await store.correlation.unsubscribe('2010');
      const zero = await store.correlation.publish(msg({ timeToLiveMs: 0 }));
      assert.equal(zero.buffered, false);
      assert.equal(await store.correlation.subscribe(sub('2012')), undefined);
      const swept = await store.correlation.sweep();
      assert.equal(swept.expiredMessages, 1);
    });

    withStore('a duplicate messageId is reported while the first is buffered', async (store, clock) => {
      const first = await store.correlation.publish(msg({ messageId: 'm-1', timeToLiveMs: 1000 }));
      const dup = await store.correlation.publish(msg({ messageId: 'm-1' }));
      assert.equal(dup.duplicate, true);
      assert.equal(dup.messageKey, first.messageKey);
      assert.equal((await store.correlation.publish(msg({ messageId: 'm-1', correlationKey: 'other' }))).duplicate, false);
      clock.advance(1000);
      assert.equal((await store.correlation.publish(msg({ messageId: 'm-1' }))).duplicate, false);
    });

    withStore('a duplicate publication keeps its outcome at expiry for the same operation', async (store, clock) => {
      const publish = (operationId) => store.correlation.publish(msg({ operationId, messageId: 'm', timeToLiveMs: 1000 }));
      const first = await publish('A');
      const duplicate = await publish('B');
      assert.equal(duplicate.duplicate, true);
      assert.equal(duplicate.messageKey, first.messageKey);
      clock.advance(1000);
      assert.deepEqual(await publish('B'), duplicate);
      assert.deepEqual(await publish('A'), first);
      const next = await publish('C');
      assert.equal(next.duplicate, false);
      assert.notEqual(next.messageKey, first.messageKey);
    });

    withStore('publish delivers once per process to the oldest open subscription', async (store) => {
      await store.correlation.subscribe(sub('2024'));
      await store.correlation.subscribe(sub('2020'));
      await store.correlation.subscribe(sub('2022', { bpmnProcessId: 'billing' }));
      await store.correlation.subscribe(sub('2026', { correlationKey: 'order-2' }));
      const result = await store.correlation.publish(msg());
      assert.deepEqual(result.deliveries.map((d) => d.target.subscription.id).sort(), ['2020', '2022']);
      for (const d of result.deliveries) await store.correlation.acknowledge(d.deliveryId);
      assert.equal(await store.correlation.subscribe(sub('2028', { processInstanceKey: '5004' })), undefined);
    });

    withStore('a rejected delivery re-routes within the process, else returns to the buffer', async (store) => {
      await store.correlation.subscribe(sub('2030'));
      await store.correlation.subscribe(sub('2032', { processInstanceKey: '5002' }));
      const { deliveries } = await store.correlation.publish(msg());
      assert.equal(deliveries.length, 1);
      assert.equal(deliveries[0].target.subscription.id, '2030');
      const rerouted = await store.correlation.reject(deliveries[0].deliveryId);
      assert.equal(rerouted.target.subscription.id, '2032');
      assert.equal(await store.correlation.reject(rerouted.deliveryId), undefined);
      const drained = await store.correlation.subscribe(sub('2034', { processInstanceKey: '5004' }));
      assert.equal(drained.messageKey, deliveries[0].message.messageKey);
      const states = await store.projections.search('messageSubscription', { sort: [{ field: 'messageSubscriptionKey' }] });
      assert.deepEqual(keysOf(states, 'messageSubscriptionState'), ['DELETED', 'DELETED', 'CORRELATED']);
    });

    withStore('message start: unique per correlation key while active, buffered start after release', async (store) => {
      const start = { kind: 'message', name: 'paid', tenantId: '<default>', bpmnProcessId: 'order', processDefinitionKey: '100', elementId: 'start', subscriptionKey: '3000' };
      await store.correlation.replaceStartSubscriptions('order', '<default>', [start]);
      const first = await store.correlation.publish(msg());
      assert.equal(first.deliveries.length, 1);
      const target = first.deliveries[0].target;
      assert.equal(target.kind, 'start');
      assert.match(target.keys.start, /^[0-9]+$/);
      assert.ok(BigInt(target.keys.end) > BigInt(target.keys.start));
      await store.correlation.acknowledge(first.deliveries[0].deliveryId);
      const second = await store.correlation.publish(msg({ variables: { n: 2 } }));
      assert.deepEqual(second.deliveries, []);
      const unkeyed = await store.correlation.publish(msg({ correlationKey: '' }));
      assert.equal(unkeyed.deliveries.length, 1);
      const next = await store.correlation.releaseStart(target.keys.start);
      assert.equal(next.target.kind, 'start');
      assert.equal(next.message.messageKey, second.messageKey);
      await store.correlation.reject(next.deliveryId);
      assert.equal((await store.correlation.publish(msg())).deliveries.length, 1);
      const rows = await store.projections.search('messageSubscription', { filter: { messageSubscriptionType: 'START_EVENT' } });
      assert.deepEqual(keysOf(rows, 'messageSubscriptionKey'), ['3000']);
    });

    withStore('a redeploy replaces start subscriptions', async (store) => {
      const v1 = { kind: 'message', name: 'paid', tenantId: '<default>', bpmnProcessId: 'order', processDefinitionKey: '100', elementId: 'start', subscriptionKey: '3010' };
      await store.correlation.replaceStartSubscriptions('order', '<default>', [v1]);
      await store.correlation.replaceStartSubscriptions('order', '<default>', [{ ...v1, name: 'shipped', processDefinitionKey: '101', subscriptionKey: '3012' }]);
      assert.deepEqual((await store.correlation.publish(msg({ correlationKey: '' }))).deliveries, []);
      const shipped = await store.correlation.publish(msg({ name: 'shipped', correlationKey: '' }));
      assert.equal(shipped.deliveries[0].target.start.processDefinitionKey, '101');
      const rows = await store.projections.search('messageSubscription', { sort: [{ field: 'messageSubscriptionKey' }] });
      assert.deepEqual(keysOf(rows, 'messageSubscriptionState'), ['DELETED', 'CREATED']);
    });

    withStore('a publish retried with its operation id returns the first message and routes nothing new', async (store) => {
      await store.correlation.subscribe(sub('2090'));
      const first = await store.correlation.publish(msg({ operationId: 'throw-1' }));
      assert.equal(first.deliveries.length, 1);
      const retry = await store.correlation.publish(msg({ operationId: 'throw-1' }));
      assert.equal(retry.messageKey, first.messageKey);
      assert.deepEqual(retry.deliveries, []);
      assert.equal(retry.duplicate, false);
    });

    withStore('correlate reaches every process once, never buffers, and reports a new instance first', async (store) => {
      const body = { name: 'paid', correlationKey: 'order-1', tenantId: '<default>', variables: {} };
      assert.equal(await store.correlation.correlate(body), undefined);
      assert.equal(await store.correlation.subscribe(sub('2040')), undefined);
      await store.correlation.subscribe(sub('2042', { bpmnProcessId: 'billing' }));
      const result = await store.correlation.correlate(body);
      assert.deepEqual(result.deliveries.map((d) => d.target.subscription.id).sort(), ['2040', '2042']);
      assert.equal(result.primary.target.subscription.id, '2040');
      for (const d of result.deliveries) await store.correlation.acknowledge(d.deliveryId);
      assert.equal(await store.correlation.subscribe(sub('2044', { processInstanceKey: '5006' })), undefined);
      await store.correlation.replaceStartSubscriptions('fresh', '<default>', [
        { kind: 'message', name: 'paid', tenantId: '<default>', bpmnProcessId: 'fresh', processDefinitionKey: '120', elementId: 's', subscriptionKey: '3030' },
      ]);
      const withStart = await store.correlation.correlate(body);
      assert.equal(withStart.primary.target.kind, 'start');
      assert.equal(withStart.deliveries.length, 2);
    });

    withStore('a subscription takes one delivery at a time and an interrupting one is consumed', async (store) => {
      await store.correlation.subscribe(sub('2070'));
      const first = await store.correlation.publish(msg());
      assert.equal(first.deliveries[0].target.subscription.id, '2070');
      const second = await store.correlation.publish(msg({ variables: { n: 2 } }));
      assert.deepEqual(second.deliveries, []);
      assert.equal(await store.correlation.acknowledge(first.deliveries[0].deliveryId), undefined);
      const third = await store.correlation.publish(msg({ variables: { n: 3 } }));
      assert.deepEqual(third.deliveries, []);
      const drained = await store.correlation.subscribe(sub('2072', { processInstanceKey: '5002' }));
      assert.equal(drained.messageKey, second.messageKey);
      assert.deepEqual((await store.correlation.publish(msg({ variables: { n: 4 } }))).deliveries, []);
    });

    withStore('a non-interrupting subscription reopens on acknowledge and takes the next buffered message', async (store) => {
      await store.correlation.subscribe(sub('2080', { interrupting: false }));
      const first = await store.correlation.publish(msg());
      const second = await store.correlation.publish(msg({ variables: { n: 2 } }));
      assert.deepEqual(second.deliveries, []);
      const next = await store.correlation.acknowledge(first.deliveries[0].deliveryId);
      assert.equal(next.message.messageKey, second.messageKey);
      assert.equal(next.target.subscription.id, '2080');
      assert.equal(await store.correlation.acknowledge(next.deliveryId), undefined);
      const third = await store.correlation.publish(msg({ variables: { n: 3 } }));
      assert.equal(third.deliveries[0].target.subscription.id, '2080');
    });

    withStore('unacknowledged deliveries come back from sweep after their lease', async (store, clock) => {
      await store.correlation.subscribe(sub('2050'));
      const { deliveries } = await store.correlation.publish(msg());
      assert.deepEqual((await store.correlation.sweep()).redeliveries, []);
      clock.advance(30_000);
      const swept = await store.correlation.sweep();
      assert.deepEqual(
        swept.redeliveries.map((d) => d.deliveryId),
        [deliveries[0].deliveryId],
      );
      await store.correlation.acknowledge(deliveries[0].deliveryId);
      await rejectsCode(store.correlation.acknowledge('999999'), 'not-found');
    });

    withStore('every correlation is recorded: acknowledged deliveries and drained buffered messages', async (store) => {
      await store.correlation.subscribe(sub('2200'));
      const { deliveries } = await store.correlation.publish(msg());
      await store.correlation.acknowledge(deliveries[0].deliveryId);
      const buffered = await store.correlation.publish(msg({ correlationKey: 'order-2' }));
      await store.correlation.subscribe(sub('2202', { correlationKey: 'order-2', processInstanceKey: '5002' }));
      const rows = await store.projections.search('correlatedMessageSubscription', { sort: [{ field: 'subscriptionKey' }] });
      assert.deepEqual(
        rows.items.map((r) => [r.subscriptionKey, r.messageKey, r.processInstanceKey, r.messageName, r.correlationKey, r.partitionId]),
        [
          ['2200', deliveries[0].message.messageKey, '5000', 'paid', 'order-1', 1],
          ['2202', buffered.messageKey, '5002', 'paid', 'order-2', 1],
        ],
      );
      assert.ok(!('correlationId' in rows.items[0]), 'the internal id is not part of the item');
      const rejectedOnly = await store.correlation.publish(msg({ correlationKey: 'order-3' }));
      assert.equal(rejectedOnly.deliveries.length, 0);
      assert.equal((await store.projections.search('correlatedMessageSubscription', {})).page.totalItems, 2, 'only correlated messages are recorded');
    });

    withStore('signal targets list open signal subscriptions and signal starts', async (store) => {
      await store.correlation.subscribe(sub('2060', { kind: 'signal', name: 'alarm', correlationKey: undefined }));
      await store.correlation.subscribe(sub('2062', { kind: 'signal', name: 'alarm', correlationKey: undefined, tenantId: 'x' }));
      await store.correlation.replaceStartSubscriptions('fire', '<default>', [
        { kind: 'signal', name: 'alarm', tenantId: '<default>', bpmnProcessId: 'fire', processDefinitionKey: '110', elementId: 's', subscriptionKey: '3020' },
      ]);
      const targets = await store.correlation.signalTargets('alarm', '<default>');
      assert.deepEqual(
        targets.subscriptions.map((s) => s.id),
        ['2060'],
      );
      assert.deepEqual(
        targets.starts.map((s) => s.bpmnProcessId),
        ['fire'],
      );
      await store.correlation.unsubscribe('2060');
      assert.deepEqual((await store.correlation.signalTargets('alarm', '<default>')).subscriptions, []);
      const rows = await store.projections.search('messageSubscription', {});
      assert.equal(rows.items.length, 0);
    });

    withStore('racing publish and subscribe deliver each message exactly once', async (store) => {
      for (let i = 0; i < 25; i++) {
        const key = `race-${i}`;
        const [published, drained] = await Promise.all([
          store.correlation.publish(msg({ correlationKey: key })),
          store.correlation.subscribe(sub(String(4000 + i * 2), { correlationKey: key, processInstanceKey: String(6000 + i * 2) })),
        ]);
        const viaPublish = published.deliveries.length;
        const viaSubscribe = drained ? 1 : 0;
        assert.equal(viaPublish + viaSubscribe, 1, `iteration ${i}: ${viaPublish} by publish, ${viaSubscribe} by subscribe`);
      }
    });

    withStore('migrating an open subscription updates its elementId and definition metadata', async (store) => {
      await store.correlation.subscribe(sub('2300', { elementId: 'oldCatch', processDefinitionKey: '100', bpmnProcessId: 'order' }));
      await store.correlation.subscribe(
        sub('2302', { kind: 'signal', name: 'alarm', correlationKey: undefined, elementId: 'oldSig', processDefinitionKey: '100', bpmnProcessId: 'order' }),
      );
      await store.correlation.subscribe(sub('2304', { elementId: 'closedCatch' }));
      await store.correlation.unsubscribe('2304');
      const movedMsg = await store.correlation.migrate({
        id: '2300',
        elementId: 'newCatch',
        processDefinitionKey: '101',
        bpmnProcessId: 'orderV2',
        processDefinitionVersion: 2,
        processDefinitionName: 'Order v2',
      });
      assert.equal(movedMsg.elementId, 'newCatch');
      assert.equal(movedMsg.processDefinitionKey, '101');
      assert.equal(movedMsg.bpmnProcessId, 'orderV2');
      const searchRow = await store.projections.get('messageSubscription', '2300');
      assert.equal(searchRow.elementId, 'newCatch');
      assert.equal(searchRow.processDefinitionKey, '101');
      assert.equal(searchRow.processDefinitionId, 'orderV2');
      assert.equal(searchRow.processDefinitionVersion, 2);
      assert.equal(searchRow.processDefinitionName, 'Order v2');
      assert.equal(searchRow.messageSubscriptionState, 'CREATED');
      const movedSig = await store.correlation.migrate({
        id: '2302',
        elementId: 'newSig',
        processDefinitionKey: '101',
        bpmnProcessId: 'orderV2',
      });
      assert.equal(movedSig.elementId, 'newSig');
      const targets = await store.correlation.signalTargets('alarm', '<default>');
      assert.equal(targets.subscriptions.find((s) => s.id === '2302').elementId, 'newSig');
      assert.equal(
        await store.correlation.migrate({ id: '2304', elementId: 'other', processDefinitionKey: '101', bpmnProcessId: 'orderV2' }),
        undefined,
        'closed subscriptions are ignored',
      );
      assert.equal(
        await store.correlation.migrate({ id: '99999', elementId: 'other', processDefinitionKey: '101', bpmnProcessId: 'orderV2' }),
        undefined,
        'missing subscriptions are ignored',
      );
    });

    withStore('user task lifecycle records project auditLog entries cleaned up with the process instance', async (store) => {
      await store.projections.write([{ entity: 'processDefinition', row: pdef('100', 'order', 1) }]);
      const pik = '6000';
      const ut = '6010';
      await store.projections.apply(
        [
          { processInstanceKey: pik, sequence: 1, valueType: 'processInstance', intent: 'activated', key: pik },
          { processInstanceKey: pik, sequence: 2, valueType: 'userTask', intent: 'created', key: ut, elementId: 'approve', elementInstanceKey: '6011' },
          { processInstanceKey: pik, sequence: 3, valueType: 'userTask', intent: 'assigned', key: ut, value: { assignee: 'alice' } },
          { processInstanceKey: pik, sequence: 4, valueType: 'userTask', intent: 'updated', key: ut, value: { priority: 90 } },
          { processInstanceKey: pik, sequence: 5, valueType: 'userTask', intent: 'unassigned', key: ut },
          { processInstanceKey: pik, sequence: 6, valueType: 'userTask', intent: 'completed', key: ut },
        ],
        { at: iso(T0), tenantId: '<default>', processDefinitionKey: '100', processDefinitionId: 'order', processDefinitionVersion: 1 },
      );
      const logs = await store.projections.search('auditLog', { filter: { userTaskKey: ut }, sort: [{ field: 'auditLogKey', order: 'ASC' }] });
      assert.deepEqual(
        logs.items.map((l) => [l.operationType, l.entityType, l.category, l.relatedEntityKey]),
        [
          ['CREATE', 'USER_TASK', 'USER_TASKS', null],
          ['ASSIGN', 'USER_TASK', 'USER_TASKS', 'alice'],
          ['UPDATE', 'USER_TASK', 'USER_TASKS', null],
          ['UNASSIGN', 'USER_TASK', 'USER_TASKS', null],
          ['COMPLETE', 'USER_TASK', 'USER_TASKS', null],
        ],
      );
      const assigned = await store.projections.search('auditLog', { filter: { userTaskKey: ut, operationType: 'ASSIGN' } });
      assert.equal(assigned.items.length, 1);
      await store.projections.apply([{ processInstanceKey: pik, sequence: 7, valueType: 'processInstance', intent: 'completed', key: pik }], {
        at: iso(T0 + 1000),
        tenantId: '<default>',
        processDefinitionKey: '100',
        processDefinitionId: 'order',
        processDefinitionVersion: 1,
      });
      assert.equal(await store.projections.deleteProcessInstance(pik), true);
      assert.equal((await store.projections.search('auditLog', { filter: { userTaskKey: ut } })).items.length, 0);
    });
  });

  describe(`${name}: batch operations`, () => {
    withStore('writes and searches batchOperation and batchOperationItem rows and preserves items after instance deletion', async (store) => {
      await store.projections.apply(
        [{ valueType: 'processInstance', intent: 'activated', key: '9001', processInstanceKey: '9001', sequence: 1, elementId: 'p', bpmnProcessId: 'p' }],
        {
          processDefinitionKey: '100',
          processDefinitionId: 'p',
          processDefinitionVersion: 1,
          tenantId: '<default>',
          at: iso(T0),
        },
      );
      await store.projections.apply(
        [{ valueType: 'processInstance', intent: 'completed', key: '9001', processInstanceKey: '9001', sequence: 2, elementId: 'p', bpmnProcessId: 'p' }],
        { processDefinitionKey: '100', processDefinitionId: 'p', processDefinitionVersion: 1, tenantId: '<default>', at: iso(T0 + 1000) },
      );
      await store.projections.write([
        {
          entity: 'batchOperation',
          row: {
            batchOperationKey: '8000',
            state: 'COMPLETED',
            batchOperationType: 'DELETE_PROCESS_INSTANCE',
            startDate: iso(T0 + 2000),
            endDate: iso(T0 + 3000),
            actorType: 'CLIENT',
            actorId: 'test',
            operationsTotalCount: 1,
            operationsFailedCount: 0,
            operationsCompletedCount: 1,
            errors: [],
            tenantId: '<default>',
          },
        },
        {
          entity: 'batchOperationItem',
          row: {
            batchOperationItemKey: '8001',
            operationType: 'DELETE_PROCESS_INSTANCE',
            batchOperationKey: '8000',
            itemKey: '9001',
            processInstanceKey: '9001',
            rootProcessInstanceKey: '9001',
            state: 'COMPLETED',
            processedDate: iso(T0 + 3000),
            errorMessage: null,
            tenantId: '<default>',
          },
        },
      ]);
      assert.equal(await store.projections.deleteProcessInstance('9001'), true);
      const op = await store.projections.get('batchOperation', '8000');
      assert.equal(op?.state, 'COMPLETED');
      const items = await store.projections.search('batchOperationItem', { filter: { batchOperationKey: '8000' } });
      assert.equal(items.items.length, 1);
      assert.equal(items.items[0]?.itemKey, '9001');
      const byInstance = await store.projections.search('batchOperationItem', { filter: { processInstanceKey: '9001' } });
      assert.equal(byInstance.items[0]?.itemKey, '9001');
      assert.equal(items.items[0]?.state, 'COMPLETED');
    });
  });
}
