// Job broker acceptance: lease expiry, retry to incident, BPMN error, async completion hand-over.
import assert from 'node:assert/strict';
import { test } from 'node:test';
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
  assert.deepEqual(h.calls.completions, [{ taskToken: 'token-20', result: { outcome: 'completed', variables: { paid: true } } }]);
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
  assert.deepEqual(h.calls.completions, [{ taskToken: 'token-30', result: { outcome: 'failed', retries: 0, errorMessage: 'dead' } }]);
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
  assert.deepEqual(h.calls.completions, [
    { taskToken: 'token-50', result: { outcome: 'error', errorCode: 'NO_FUNDS', errorMessage: 'card declined', variables: { reason: 'limit' } } },
  ]);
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

test('an outcome whose activity is gone is acknowledged, not retried forever', async () => {
  const h = makeHarness();
  await h.jobs.register(request('70'), 'token-70');
  h.gone.add('token-70');
  await h.jobs.complete('70');
  await h.jobs.pumpOutcomes();
  assert.deepEqual(h.calls.completions, []);
  assert.deepEqual(await h.store.jobs.pendingOutcomes(10), []);
});
