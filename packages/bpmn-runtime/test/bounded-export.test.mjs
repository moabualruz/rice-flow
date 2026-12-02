import assert from 'node:assert/strict';
import test from 'node:test';
import { exportBoundedModelToIr } from '@moabualruz/rice-flow-bpmn';
import { createFeelEvaluator, fromJson, parseDateTime, toJson } from '@moabualruz/rice-flow-feel';
import { workflowModel as fixtureWorkflowModel } from '../../model/test/fixtures/models.mjs';
import { fromFeelEvaluator, initialState, step } from '../src/index.ts';
import { DEFAULT_KEY, DEFAULT_NOW } from './corpus/runner.mjs';

const feel = createFeelEvaluator();
const env = {
  now: DEFAULT_NOW,
  feel: fromFeelEvaluator(feel, {
    toJson,
    context: (variables) => fromJson(variables),
    dateTime: (iso) => parseDateTime(iso),
  }),
};
const profile = { id: 'rice-flow-bounded-v1', configurationVersion: 1 };
const ref = (id, version = '1.0.0') => ({ id, version });

test('the exported canonical workflowModel executes through bpmn-runtime on permit and deny outcomes', () => {
  const { ir, diagnostics } = exportBoundedModelToIr(fixtureWorkflowModel, { feel });
  assert.deepEqual(diagnostics, []);
  assert.ok(ir);

  // Permit path: decision -> action -> timer -> done
  const s1 = step(
    ir,
    initialState(),
    {
      type: 'start',
      variables: {
        caseId: 'c-1',
        declaredValue: { currency: 'CAD', minorUnits: 50000 },
        insuredValue: null,
        handoverDeadline: '2026-11-01T13:00:00Z',
      },
      key: DEFAULT_KEY,
    },
    env,
  );
  const evalCmd = s1.commands.find((c) => c.type === 'evaluateDecision');
  assert.ok(evalCmd);
  assert.equal(evalCmd.request.decisionId, 'reroute-allowed');

  const s2 = step(ir, s1.state, { type: 'decisionEvaluated', requestId: evalCmd.request.requestId, result: { value: { outcome: 'permit' } } }, env);
  const jobCmd = s2.commands.find((c) => c.type === 'scheduleJob');
  assert.ok(jobCmd);
  assert.equal(jobCmd.job.type, 'matching.reroute@1.0.0');
  assert.equal(jobCmd.job.variables.caseId, 'c-1');

  const s3 = step(ir, s2.state, { type: 'jobCompleted', jobKey: jobCmd.job.jobKey, payload: {} }, env);
  const timerCmd = s3.commands.find((c) => c.type === 'startTimer');
  assert.ok(timerCmd);
  assert.equal(timerCmd.at, '2026-11-01T13:00:00.000Z');

  const s4 = step(ir, s3.state, { type: 'timerFired', timerId: timerCmd.timerId }, env);
  assert.equal(s4.state.status, 'completed');

  // Deny path: decision -> held
  const d1 = step(
    ir,
    initialState(),
    {
      type: 'start',
      variables: {
        caseId: 'c-2',
        declaredValue: { currency: 'CAD', minorUnits: 200000 },
        insuredValue: null,
        handoverDeadline: '2026-11-01T13:00:00Z',
      },
      key: DEFAULT_KEY,
    },
    env,
  );
  const dEval = d1.commands.find((c) => c.type === 'evaluateDecision');
  const d2 = step(ir, d1.state, { type: 'decisionEvaluated', requestId: dEval.request.requestId, result: { value: { outcome: 'deny' } } }, env);
  assert.equal(d2.state.status, 'completed');
  assert.equal(
    d2.commands.some((c) => c.type === 'scheduleJob'),
    false,
  );
});

test('exported repeat, parallel+join, event-wait and error-scope execute with matching bounded semantics', () => {
  const model = {
    schema: 'rice-flow.workflow-model/1',
    modelId: 'runtime.bounded-semantics',
    revision: 1,
    baseRevision: null,
    profile,
    dependencies: { operationCatalog: ref('ops'), inputSchema: ref('inputs'), decisionReleases: [] },
    inputs: [
      { name: 'caseKey', type: 'string', factPath: 'case.key', required: true, nullable: false, unknown: 'error' },
      { name: 'done', type: 'boolean', factPath: 'loop.done', required: true, nullable: false, unknown: 'hold' },
    ],
    start: 'start',
    nodes: [
      { id: 'start', kind: 'start' },
      { id: 'p', kind: 'parallel', branches: ['ba', 'bb'], maxConcurrency: 2 },
      { id: 'ba', kind: 'action', operation: ref('op.a'), inputs: [], idempotencyBinding: 'caseKey' },
      { id: 'bb', kind: 'action', operation: ref('op.b'), inputs: [], idempotencyBinding: 'caseKey' },
      { id: 'j', kind: 'join', parallel: 'p' },
      { id: 'wait', kind: 'event-wait', event: ref('ev.ready'), correlationBinding: 'caseKey', deadline: { kind: 'duration', duration: 'PT30S' } },
      {
        id: 'rep',
        kind: 'repeat',
        body: 'poll',
        maxIterations: 2,
        exitWhen: { binding: 'done', op: 'eq', value: { type: 'boolean', value: true } },
        deadline: { kind: 'duration', duration: 'PT1M' },
      },
      { id: 'poll', kind: 'action', operation: ref('op.poll'), inputs: [], idempotencyBinding: 'caseKey' },
      { id: 'scope', kind: 'error-scope', contains: ['vuln'], handles: ['transient'] },
      { id: 'vuln', kind: 'action', operation: ref('op.commit'), inputs: [], idempotencyBinding: 'caseKey' },
      { id: 'end-ok', kind: 'end', disposition: 'successful' },
      { id: 'end-held', kind: 'end', disposition: 'held' },
    ],
    edges: [
      { id: 'e1', from: 'start', to: 'p', kind: 'next' },
      { id: 'e2', from: 'p', to: 'ba', kind: 'parallel-branch' },
      { id: 'e3', from: 'p', to: 'bb', kind: 'parallel-branch' },
      { id: 'e4', from: 'ba', to: 'j', kind: 'result' },
      { id: 'e5', from: 'bb', to: 'j', kind: 'result' },
      { id: 'e6', from: 'j', to: 'wait', kind: 'next' },
      { id: 'e7', from: 'wait', to: 'rep', kind: 'event' },
      { id: 'e8', from: 'wait', to: 'end-held', kind: 'timeout' },
      { id: 'e9', from: 'rep', to: 'scope', kind: 'next' },
      { id: 'e10', from: 'rep', to: 'end-held', kind: 'exhausted' },
      { id: 'e11', from: 'poll', to: 'scope', kind: 'result' },
      { id: 'e12', from: 'scope', to: 'end-ok', kind: 'next' },
      { id: 'e13', from: 'scope', to: 'end-held', kind: 'error' },
      { id: 'e14', from: 'vuln', to: 'end-ok', kind: 'result' },
      { id: 'e15', from: 'vuln', to: 'end-held', kind: 'error' },
    ],
  };

  const { ir, diagnostics } = exportBoundedModelToIr(model, { feel });
  assert.deepEqual(diagnostics, []);
  assert.ok(ir);

  // Happy path: parallel -> join -> event-wait (message) -> repeat (1 iteration sets done=true) -> error-scope (vuln errors -> caught -> end-held)
  let res = step(ir, initialState(), { type: 'start', variables: { caseKey: 'k-1', done: false }, key: DEFAULT_KEY }, env);
  const jobKeys = Object.keys(res.state.jobs);
  assert.equal(jobKeys.length, 2);
  res = step(ir, res.state, { type: 'jobCompleted', jobKey: jobKeys[0], payload: {} }, env);
  res = step(ir, res.state, { type: 'jobCompleted', jobKey: jobKeys[1], payload: {} }, env);

  const subCmd = res.commands.find((c) => c.type === 'openSubscription');
  assert.ok(subCmd);
  assert.equal(subCmd.subscription.correlationKey, 'k-1');
  res = step(ir, res.state, { type: 'message', subscriptionId: subCmd.subscription.id, messageKey: 'm-1', variables: {} }, env);

  // Repeat body runs poll job, which sets done=true.
  const pollKey = Object.keys(res.state.jobs)[0];
  res = step(ir, res.state, { type: 'jobCompleted', jobKey: pollKey, payload: { variables: { done: true } } }, env);

  // Enters error-scope -> vuln job; throw BPMN error -> caught by scope -> end-held.
  const vulnKey = Object.keys(res.state.jobs)[0];
  const vulnInst = res.state.instances[res.state.jobs[vulnKey]];
  assert.equal(vulnInst.elementId, 'vuln');
  res = step(ir, res.state, { type: 'jobError', jobKey: vulnKey, payload: { errorCode: 'E_TRANSIENT' } }, env);
  assert.equal(res.state.status, 'completed');
});
