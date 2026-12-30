// Job broker acceptance: lease expiry, retry to incident, BPMN error, async completion hand-over.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createJobBroker } from '../src/jobs.ts';
import { flush, makeHarness } from './support.mjs';

const request = (jobKey, extra = {}) => ({
  processInstanceKey: '1000',
  tenantId: '<default>',
  definitionKey: '100',
  processDefinitionVersion: 2,
  job: {
    jobKey,
    processInstanceKey: '1000',
    elementInstanceKey: String(BigInt(jobKey) + 1n),
    elementId: 'pay',
    bpmnProcessId: 'order',
    type: 'pay',
    mode: 'job',
    retries: 3,
    headers: { method: 'card' },
    variables: { amount: 5, note: 'x' },
    ...extra,
  },
});

/** What the workflow was told, without the id that marks a repeated delivery. */
const completions = (h) => h.calls.completions.map(({ taskToken, result: { outcomeId, ...result } }) => ({ taskToken, result }));

test('activation returns Camunda activated jobs with fetchVariable filtering', async () => {
  const h = makeHarness();
  await h.jobs.register(request('10'), 'token-10');
  const [job] = await h.jobs.activate({ type: 'pay', worker: 'w1', timeout: 30_000, maxJobsToActivate: 5, fetchVariable: ['amount'] });
  assert.deepEqual(Object.keys(job), [
    'type',
    'processDefinitionId',
    'processDefinitionVersion',
    'elementId',
    'customHeaders',
    'worker',
    'retries',
    'deadline',
    'variables',
    'tenantId',
    'jobKey',
    'processInstanceKey',
    'processDefinitionKey',
    'elementInstanceKey',
    'kind',
    'listenerEventType',
    'userTask',
    'tags',
    'rootProcessInstanceKey',
    'businessId',
    'priority',
    'jobLeaseToken',
  ]);
  assert.deepEqual(job.variables, { amount: 5 });
  assert.equal(job.deadline, h.clock.now() + 30_000);
  assert.equal(job.processDefinitionVersion, 2);
  assert.deepEqual(job.customHeaders, { method: 'card' });
});

test('an expired lease makes the job activatable again; the late worker loses with a lease token', async () => {
  const h = makeHarness();
  await h.jobs.register(request('20'), 'token-20');
  const [first] = await h.jobs.activate({ type: 'pay', worker: 'w1', timeout: 1000, maxJobsToActivate: 1, withLease: true });
  assert.deepEqual(await h.jobs.activate({ type: 'pay', worker: 'w2', timeout: 1000, maxJobsToActivate: 1, requestTimeout: -1 }), []);
  h.clock.advance(1000);
  const [second] = await h.jobs.activate({ type: 'pay', worker: 'w2', timeout: 1000, maxJobsToActivate: 1, withLease: true });
  assert.equal(second.jobKey, '20');
  await assert.rejects(h.jobs.complete('20', { jobLeaseToken: first.jobLeaseToken }), (e) => e.code === 'invalid-state');
  await h.jobs.complete('20', { variables: { paid: true }, jobLeaseToken: second.jobLeaseToken });
  await h.jobs.pumpOutcomes();
  assert.deepEqual(completions(h), [{ taskToken: 'token-20', result: { outcome: 'completed', variables: { paid: true } } }]);
});

test('failures with retries stay with the broker; the last failure reaches the workflow as the incident trigger', async () => {
  const h = makeHarness();
  await h.jobs.register(request('30'), 'token-30');
  await h.jobs.activate({ type: 'pay', timeout: 1000, maxJobsToActivate: 1 });
  await h.jobs.fail('30', { retries: 1, errorMessage: 'later', retryBackOff: 500 });
  await h.jobs.pumpOutcomes();
  assert.deepEqual(h.calls.completions, []);
  assert.deepEqual(await h.jobs.activate({ type: 'pay', timeout: 1000, maxJobsToActivate: 1, requestTimeout: -1 }), []);
  h.clock.advance(500);
  assert.equal((await h.jobs.activate({ type: 'pay', timeout: 1000, maxJobsToActivate: 1 })).length, 1);
  await h.jobs.fail('30', { retries: 0, errorMessage: 'dead' });
  await h.jobs.pumpOutcomes();
  assert.deepEqual(completions(h), [{ taskToken: 'token-30', result: { outcome: 'failed', retries: 0, errorMessage: 'dead' } }]);
  assert.deepEqual(await h.jobs.activate({ type: 'pay', timeout: 1000, maxJobsToActivate: 1, requestTimeout: -1 }), []);
});

test('the incident resolves: retries updated, the workflow reschedules the job and the new task token completes it', async () => {
  const h = makeHarness();
  await h.jobs.register(request('40'), 'token-40');
  await h.jobs.fail('40', { retries: 0, errorMessage: 'dead' });
  await h.jobs.pumpOutcomes();
  await h.store.jobs.resolve('40', { kind: 'updateRetries', retries: 2 });
  await h.jobs.register(request('40'), 'token-40b');
  const [job] = await h.jobs.activate({ type: 'pay', timeout: 1000, maxJobsToActivate: 1 });
  assert.equal(job.retries, 2);
  await h.jobs.complete('40');
  await h.jobs.pumpOutcomes();
  assert.deepEqual(
    h.calls.completions.map((c) => c.taskToken),
    ['token-40', 'token-40b'],
  );
});

test('a BPMN error reaches the workflow with its code, message and variables', async () => {
  const h = makeHarness();
  await h.jobs.register(request('50'), 'token-50');
  await h.jobs.throwError('50', { errorCode: 'NO_FUNDS', errorMessage: 'card declined', variables: { reason: 'limit' } });
  await flush();
  await h.jobs.pumpOutcomes();
  assert.deepEqual(completions(h), [{ taskToken: 'token-50', result: { outcome: 'error', errorCode: 'NO_FUNDS', errorMessage: 'card declined', variables: { reason: 'limit' } } }]);
  await assert.rejects(h.jobs.complete('50'), (e) => e.code === 'not-found');
});

test('a re-registered job (retry or continue-as-new) keeps its row and only rebinds the token', async () => {
  const h = makeHarness();
  await h.jobs.register(request('60'), 'token-60');
  const [leased] = await h.jobs.activate({ type: 'pay', worker: 'w', timeout: 5000, maxJobsToActivate: 1 });
  await h.jobs.register(request('60'), 'token-60b');
  assert.deepEqual(await h.jobs.activate({ type: 'pay', timeout: 1000, maxJobsToActivate: 1, requestTimeout: -1 }), []);
  assert.equal((await h.store.jobs.get('60')).deadline, new Date(leased.deadline).toISOString());
  await h.jobs.complete('60');
  await h.jobs.pumpOutcomes();
  assert.deepEqual(
    h.calls.completions.map((c) => c.taskToken),
    ['token-60b'],
  );
});

test('a completion while the token is spent waits for the rescheduled activity instead of being lost', async () => {
  const h = makeHarness();
  await h.jobs.register(request('80'), 'token-80');
  await h.jobs.activate({ type: 'pay', timeout: 1000, maxJobsToActivate: 1 });
  // A failure with variables reaches the workflow (it completes the activity of token-80) and leaves retries.
  await h.jobs.fail('80', { retries: 1, variables: { attempt: 1 } });
  await h.jobs.pumpOutcomes();
  assert.deepEqual(
    h.calls.completions.map((c) => [c.taskToken, c.result.outcome]),
    [['token-80', 'failed']],
  );
  // A worker completes before the workflow schedules the job again: nothing may go to the spent token.
  await h.jobs.activate({ type: 'pay', timeout: 1000, maxJobsToActivate: 1 });
  await h.jobs.complete('80');
  await h.jobs.pumpOutcomes();
  assert.equal(h.calls.completions.length, 1);
  // The rescheduled activity binds its token, and the waiting completion reaches it.
  await h.jobs.register(request('80'), 'token-80b');
  await h.jobs.pumpOutcomes();
  assert.deepEqual(
    h.calls.completions.map((c) => [c.taskToken, c.result.outcome]),
    [
      ['token-80', 'failed'],
      ['token-80b', 'completed'],
    ],
  );
});

test('an outcome that could not be noted as delivered keeps its id when it is delivered again', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const h = makeHarness();
  await h.jobs.register(request('83'), 'token-83');
  const table = h.store.jobs;
  const acknowledge = table.acknowledgeOutcome;
  table.acknowledgeOutcome = async () => {
    table.acknowledgeOutcome = acknowledge;
    throw new Error('the store is away');
  };
  await h.jobs.fail('83', { retries: 0 });
  await h.jobs.pumpOutcomes();
  assert.equal(h.calls.completions.length, 1);
  t.mock.timers.tick(500);
  await h.jobs.register(request('83'), 'token-83b');
  await h.jobs.pumpOutcomes();
  const ids = h.calls.completions.map((c) => c.result.outcomeId);
  assert.ok(ids.length >= 2 && ids[0] !== undefined);
  assert.equal(new Set(ids).size, 1);
});

test('a gone activity keeps the outcome for the next one', async () => {
  const h = makeHarness();
  await h.jobs.register(request('82'), 'token-82');
  h.gone.add('token-82');
  await h.jobs.complete('82');
  await h.jobs.pumpOutcomes();
  assert.deepEqual(h.calls.completions, []);
  assert.equal((await h.store.jobs.get('82')).taskToken, null);
  await h.jobs.register(request('82'), 'token-82b');
  await h.jobs.pumpOutcomes();
  assert.deepEqual(
    h.calls.completions.map((c) => c.taskToken),
    ['token-82b'],
  );
});

test('a failed hand-over never blocks the pump: the next eligible pass retries it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const h = makeHarness();
  await h.jobs.register(request('84'), 'token-84');
  await h.jobs.register(request('86'), 'token-86');
  h.failOnce.add('token-84');
  await h.jobs.complete('84');
  await h.jobs.complete('86');
  await h.jobs.pumpOutcomes();
  assert.ok(h.calls.errors.length >= 1, 'the failed hand-over is reported');
  assert.deepEqual(
    h.calls.completions.map((c) => c.taskToken),
    ['token-86'],
  );
  t.mock.timers.tick(500);
  await h.jobs.pumpOutcomes();
  assert.deepEqual(h.calls.completions.map((c) => c.taskToken).sort(), ['token-84', 'token-86']);
});

test('projecting a migrated job record updates its elementId and definition metadata in the job table', async () => {
  const h = makeHarness();
  const { initialState, step } = await import('../../bpmn-runtime/src/index.ts');
  const { testEvaluator } = await import('../../bpmn-runtime/test/support/feel.mjs');
  const { chain, end, process, serviceTask, start } = await import('../../bpmn-runtime/test/support/ir.mjs');
  const v1 = process({ id: 'order', elements: [start('s'), serviceTask('oldPay', 'pay'), end('e')], flows: chain('s', 'oldPay', 'e') });
  const v2 = { ...process({ id: 'order', elements: [start('s'), serviceTask('newPay', 'pay'), end('e')], flows: chain('s', 'newPay', 'e') }), sha256: 'v2' };
  const keys = { start: '2251799813690000', end: '2251799813691000' };
  const env = { now: '2026-01-01T00:00:00.000Z', feel: testEvaluator };
  const first = step(v1, initialState(), { type: 'start', variables: {}, key: keys }, env);
  const jobCmd = first.commands.find((c) => c.type === 'scheduleJob').job;
  await h.jobs.register({ processInstanceKey: keys.start, tenantId: '<default>', definitionKey: '100', processDefinitionVersion: 1, job: jobCmd }, 'token-mig-1');
  await h.project({
    records: first.commands.filter((c) => c.type === 'project').flatMap((c) => c.records),
    context: { at: env.now, tenantId: '<default>', processDefinitionKey: '100', processDefinitionId: 'order', processDefinitionVersion: 1 },
  });
  const migrated = step(
    v1,
    first.state,
    { type: 'migrate', plan: { targetIrSha256: 'v2', mappings: [{ sourceElementId: 'oldPay', targetElementId: 'newPay' }] }, target: v2 },
    env,
  );
  await h.project({
    records: migrated.commands.filter((c) => c.type === 'project').flatMap((c) => c.records),
    context: { at: env.now, tenantId: '<default>', processDefinitionKey: '101', processDefinitionId: 'order', processDefinitionVersion: 2 },
  });
  const row = await h.store.jobs.get(jobCmd.jobKey);
  assert.equal(row.elementId, 'newPay');
  assert.equal(row.processDefinitionKey, '101');
  assert.equal(row.processDefinitionVersion, 2);
  await h.jobs.register(
    {
      processInstanceKey: keys.start,
      tenantId: '<default>',
      definitionKey: '101',
      processDefinitionVersion: 2,
      job: { ...jobCmd, elementId: row.elementId, elementInstanceKey: row.elementInstanceKey },
    },
    'token-mig-2',
  );
  await h.jobs.complete(jobCmd.jobKey);
  await h.jobs.pumpOutcomes();
  assert.equal(h.calls.completions[0].taskToken, 'token-mig-2');
});

test('a job claimed for a worker that hung up is given back at once', async () => {
  const h = makeHarness();
  await h.jobs.register(request('90'), 'token-90');
  const caller = new AbortController();
  const claim = h.store.jobs.claim;
  // The worker hangs up while the claim is already on its way.
  h.store.jobs.claim = async (...args) => {
    const rows = await claim(...args);
    caller.abort();
    return rows;
  };
  assert.deepEqual(await h.jobs.activate({ type: 'pay', worker: 'w1', timeout: 600_000, maxJobsToActivate: 1, signal: caller.signal }), []);
  h.store.jobs.claim = claim;
  h.clock.advance(1);
  const [job] = await h.jobs.activate({ type: 'pay', worker: 'w2', timeout: 1000, maxJobsToActivate: 1, requestTimeout: -1 });
  assert.equal(job?.jobKey, '90');
  assert.equal(job.retries, 3);
});

test('a page of failed outcomes does not block the next job or retry in the same pass', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const h = makeHarness();
  for (let i = 1; i <= 101; i++) await h.jobs.register(request(String(i)), `token-${i}`);
  await flush();
  for (let i = 1; i <= 101; i++) {
    await h.store.jobs.resolve(String(i), { kind: 'complete' });
    if (i <= 100) h.failOnce.add(`token-${i}`);
  }
  assert.equal(await h.jobs.pumpOutcomes(), 1);
  assert.equal(h.calls.completions[0].taskToken, 'token-101');
  assert.equal(await h.jobs.pumpOutcomes(), 0);
  t.mock.timers.tick(500);
  assert.equal(await h.jobs.pumpOutcomes(), 100);
});

test('a pass with many failed outcomes makes one report, and a periodic round fails', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const h = makeHarness();
  for (let i = 1; i <= 5; i++) await h.jobs.register(request(String(i)), `token-${i}`);
  await flush();
  const failAll = () => {
    for (let i = 1; i <= 4; i++) h.failOnce.add(`token-${i}`);
  };
  failAll();
  for (let i = 1; i <= 5; i++) await h.store.jobs.resolve(String(i), { kind: 'complete' });
  h.calls.errors.length = 0;
  assert.equal(await h.jobs.pumpOutcomes(), 1, 'a caller that stored its outcome gets no error');
  assert.equal(h.calls.errors.length, 1);
  assert.equal(h.calls.errors[0].message, '4 job outcomes could not be handed to Temporal');
  assert.equal(h.calls.errors[0].cause.message, 'temporal unreachable');

  failAll();
  t.mock.timers.tick(500);
  await assert.rejects(h.jobs.retryOutcomes(), /^Error: 4 job outcomes could not be handed to Temporal$/);
  assert.equal(h.calls.errors.length, 1, 'the periodic caller reports it');
  t.mock.timers.tick(1000);
  assert.equal(await h.jobs.retryOutcomes(), 4);
});

test('a delayed disconnect preserves the next activation', async () => {
  const h = makeHarness();
  await h.jobs.register(request('20'), 'token-20');
  const caller = new AbortController();
  const claim = h.store.jobs.claim;
  h.store.jobs.claim = async (...args) => {
    const rows = await claim(...args);
    h.clock.advance(10);
    await claim('pay', 'second', 1, 30000, 0);
    caller.abort();
    return rows;
  };
  await h.jobs.activate({ type: 'pay', worker: 'first', timeout: 10, maxJobsToActivate: 1, signal: caller.signal });
  assert.equal(Date.parse((await h.store.jobs.get('20')).deadline) - h.clock.now(), 30000);
});

test('a burst requests one follow-up and cannot rush a failed handover', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { store } = makeHarness();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let attempts = 0;
  const jobs = createJobBroker({
    store,
    completion: {
      async complete(token) {
        if (token === 'bad' && ++attempts <= 2) {
          entered.resolve();
          await release.promise;
          throw new Error('unavailable');
        }
        return 'completed';
      },
    },
  });
  await jobs.register(request('1'), 'bad');
  await jobs.pumpOutcomes();
  await store.jobs.resolve('1', { kind: 'complete' });
  const scans = t.mock.method(store.jobs, 'pendingOutcomes');
  const first = jobs.pumpOutcomes(1);
  await entered.promise;
  for (let i = 2; i <= 101; i++) await jobs.register(request(String(i)), String(i));
  await jobs.complete('2');
  const next = jobs.pumpOutcomes(1);
  const same = jobs.retryOutcomes(1);
  release.resolve();
  assert.equal(await first, 1);
  assert.equal(await next, 0);
  assert.equal(await same, 0);
  assert.equal(attempts, 1);
  assert.ok(scans.mock.callCount() <= 5, 'more than two passes');
  t.mock.timers.tick(499);
  assert.equal(await jobs.pumpOutcomes(), 0);
  assert.equal(attempts, 1);
  t.mock.timers.tick(1);
  await assert.rejects(jobs.retryOutcomes(), /1 job outcome/);
  t.mock.timers.tick(999);
  assert.equal(await jobs.pumpOutcomes(), 0);
  assert.equal(attempts, 2);
  t.mock.timers.tick(1);
  assert.equal(await jobs.pumpOutcomes(), 1);
});

test('callers during a follow-up wait for a fresh pass even after a scan error', async () => {
  const { store, jobs } = makeHarness();
  const scans = [Promise.withResolvers(), Promise.withResolvers()];
  const started = scans.map(() => Promise.withResolvers());
  let index = 0;
  store.jobs.pendingOutcomes = async () => {
    const i = index++;
    started[i]?.resolve();
    return scans[i]?.promise ?? [];
  };
  const first = jobs.pumpOutcomes();
  await started[0].promise;
  const second = jobs.retryOutcomes();
  scans[0].resolve([]);
  await started[1].promise;
  const third = jobs.pumpOutcomes();
  scans[1].reject(new Error('scan failed'));
  assert.equal(await first, 0);
  await assert.rejects(second, /scan failed/);
  assert.equal(await third, 0);
  assert.equal(index, 3);
});

test('a newly rebound earlier token cannot erase a later retry delay', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { store, jobs, failOnce, calls } = makeHarness();
  for (const id of ['1', '2', '3']) {
    await jobs.register(request(id), id);
  }
  await jobs.pumpOutcomes();
  for (const id of ['1', '2', '3']) await store.jobs.resolve(id, { kind: 'complete' });
  await store.jobs.releaseToken('1', '1');
  await store.jobs.releaseToken('2', '2');
  failOnce.add('3');
  assert.equal(await jobs.pumpOutcomes(1), 0);
  const acknowledge = store.jobs.acknowledgeOutcome;
  store.jobs.acknowledgeOutcome = async (...args) => {
    store.jobs.acknowledgeOutcome = acknowledge;
    await acknowledge(...args);
    await jobs.register(request('1'), 'rebound-1');
  };
  await store.jobs.insert({ ...(await store.jobs.get('2')), taskToken: 'rebound-2' });
  await jobs.pumpOutcomes(1);
  await jobs.pumpOutcomes(1);
  assert.deepEqual(
    calls.completions.map((c) => c.taskToken),
    ['rebound-2', 'rebound-1'],
  );
});

test('a shared pass gives each caller its count or periodic failure', async () => {
  const { jobs, store, calls, failOnce } = makeHarness();
  await jobs.register(request('1'), 'bad');
  await jobs.register(request('2'), 'good');
  await jobs.pumpOutcomes();
  failOnce.add('bad');
  await store.jobs.resolve('1', { kind: 'complete' });
  await store.jobs.resolve('2', { kind: 'complete' });
  const results = await Promise.all([jobs.pumpOutcomes(), jobs.pumpOutcomes(1), assert.rejects(jobs.retryOutcomes(), /1 job outcome/)]);
  assert.deepEqual(results.slice(0, 2), [1, 1]);
  assert.equal(calls.errors.length, 1);
});
