import assert from 'node:assert/strict';
import test from 'node:test';
import { createFeelEvaluator, fromJson } from '@moabualruz/rice-flow-feel';
import { validateWorkflowModel } from '@moabualruz/rice-flow-model';
import { workflowModel as fixtureWorkflowModel } from '../../model/test/fixtures/models.mjs';
import { BOUNDED_EXPORT_CODES, BPMN_IR_SCHEMA, computeIrHash, exportBoundedModelToIr, validateIr } from '../src/index.ts';

const feel = createFeelEvaluator();
const sha = 'a'.repeat(64);
const profile = { id: 'rice-flow-bounded-v1', configurationVersion: 1 };
const ref = (id, version = '1.0.0') => ({ id, version });

function feelEval(program, variables) {
  return feel.evaluate(program, {
    variables: fromJson(variables),
    now: { kind: 'dateTime', text: '2026-11-01T12:00:00Z' },
    limits: { maxSteps: 10000, maxListLength: 1000, maxDepth: 64 },
  });
}

function makeFullModel() {
  const inputs = [
    { name: 'caseKey', type: 'string', factPath: 'case.key', required: true, nullable: false, unknown: 'error' },
    { name: 'amount', type: 'money-exact-decimal', factPath: 'order.amount', required: true, nullable: false, unknown: 'hold' },
    { name: 'serviceDate', type: 'local-date', factPath: 'trip.serviceDate', required: true, nullable: false, unknown: 'hold' },
    { name: 'cutoffAt', type: 'instant', factPath: 'trip.cutoffAt', required: true, nullable: false, unknown: 'hold' },
    { name: 'tier', type: 'enum', values: ['gold', 'silver'], factPath: 'customer.tier', required: true, nullable: false, unknown: 'deny' },
    { name: 'count', type: 'integer', factPath: 'order.count', required: true, nullable: false, unknown: 'hold' },
    { name: 'flag', type: 'boolean', factPath: 'order.flag', required: true, nullable: false, unknown: 'hold' },
    { name: 'zone', type: 'time-zone', factPath: 'trip.zone', required: true, nullable: false, unknown: 'hold' },
    { name: 'done', type: 'boolean', factPath: 'loop.done', required: false, nullable: true },
  ];
  const decisionRef = { modelId: 'eligibility.model', release: '1.0.0', semanticHash: sha, decisionId: 'allow-order' };
  const nodes = [
    { id: 'start', kind: 'start' },
    { id: 'seq', kind: 'sequence', steps: ['act', 'dec', 'choice'] },
    {
      id: 'act',
      kind: 'action',
      operation: ref('op.reserve'),
      inputs: [
        { name: 'caseKey', type: 'string', source: { kind: 'input', input: 'caseKey' } },
        { name: 'fixedInt', type: 'integer', source: { kind: 'literal', value: { type: 'integer', value: 42 } } },
        { name: 'fixedBool', type: 'boolean', source: { kind: 'literal', value: { type: 'boolean', value: true } } },
        { name: 'fixedStr', type: 'string', source: { kind: 'literal', value: { type: 'string', value: 'ok' } } },
        { name: 'fixedMoney', type: 'money-exact-decimal', source: { kind: 'literal', value: { type: 'money-exact-decimal', value: { currency: 'CAD', minorUnits: 500 } } } },
        { name: 'fixedDate', type: 'local-date', source: { kind: 'literal', value: { type: 'local-date', value: '2026-11-01' } } },
        { name: 'fixedInstant', type: 'instant', source: { kind: 'literal', value: { type: 'instant', value: '2026-11-01T12:00:00Z' } } },
        { name: 'fixedZone', type: 'time-zone', source: { kind: 'literal', value: { type: 'time-zone', value: 'America/Toronto' } } },
        { name: 'fixedEnum', type: 'enum', source: { kind: 'literal', value: { type: 'enum', value: 'gold' } } },
        { name: 'cleared', type: 'string', source: { kind: 'literal', value: { type: 'null' } } },
      ],
      idempotencyBinding: 'caseKey',
    },
    {
      id: 'dec',
      kind: 'decision',
      decision: decisionRef,
      facts: [
        { name: 'amount', type: 'money-exact-decimal', source: { kind: 'input', input: 'amount' } },
        { name: 'reserved', type: 'string', source: { kind: 'node-output', nodeId: 'act', output: 'reservationId' } },
      ],
    },
    {
      id: 'choice',
      kind: 'exclusive-choice',
      branches: [
        { id: 'by-money', when: { binding: 'amount', op: 'le', value: { type: 'money-exact-decimal', value: { currency: 'CAD', minorUnits: 125000 } } } },
        { id: 'by-date', when: { binding: 'serviceDate', op: 'ge', value: { type: 'local-date', value: '2026-11-01' } } },
        { id: 'by-instant', when: { binding: 'cutoffAt', op: 'lt', value: { type: 'instant', value: '2026-11-01T17:00:00-05:00' } } },
        { id: 'by-count', when: { binding: 'count', op: 'gt', value: { type: 'integer', value: 0 } } },
        { id: 'by-tier', when: { binding: 'tier', op: 'eq', value: { type: 'enum', value: 'gold' } } },
        { id: 'by-flag', when: { binding: 'flag', op: 'ne', value: { type: 'null' } } },
        { id: 'by-zone', when: { binding: 'zone', op: 'ne', value: { type: 'time-zone', value: 'UTC' } } },
      ],
    },
    { id: 'parallel', kind: 'parallel', branches: ['branch-a', 'branch-b'], maxConcurrency: 2 },
    { id: 'branch-a', kind: 'action', operation: ref('op.a'), inputs: [], idempotencyBinding: 'caseKey' },
    { id: 'branch-b', kind: 'action', operation: ref('op.b'), inputs: [], idempotencyBinding: 'caseKey' },
    { id: 'join', kind: 'join', parallel: 'parallel' },
    { id: 'wait', kind: 'event-wait', event: ref('event.ack'), correlationBinding: 'caseKey', deadline: { kind: 'duration', duration: 'PT30S' } },
    { id: 'timer', kind: 'timer', deadline: { kind: 'fact-instant', binding: 'cutoffAt', sourceZone: 'America/Toronto' } },
    {
      id: 'repeat',
      kind: 'repeat',
      body: 'progress',
      maxIterations: 3,
      exitWhen: { binding: 'done', op: 'eq', value: { type: 'boolean', value: true } },
      deadline: { kind: 'duration', duration: 'PT1M' },
    },
    {
      id: 'progress',
      kind: 'action',
      operation: ref('op.poll'),
      inputs: [{ name: 'reason', type: 'string', source: { kind: 'node-output', nodeId: 'dec', output: 'reason' } }],
      idempotencyBinding: 'caseKey',
    },
    {
      id: 'subflow',
      kind: 'subflow',
      model: { modelId: 'child.flow', release: '1.0.0', semanticHash: sha },
      inputs: [{ name: 'caseKey', type: 'string', source: { kind: 'input', input: 'caseKey' } }],
      ownership: 'child-workflow',
    },
    { id: 'scope', kind: 'error-scope', contains: ['vulnerable'], handles: ['unknown-effect', 'cancelled', 'denied'] },
    { id: 'vulnerable', kind: 'action', operation: ref('op.commit'), inputs: [], idempotencyBinding: 'caseKey' },
    { id: 'comp', kind: 'compensation-scope', operation: ref('op.undo'), compensates: 'vulnerable', inputs: [] },
    { id: 'done', kind: 'end', disposition: 'successful' },
    { id: 'held', kind: 'end', disposition: 'held' },
    { id: 'escalated', kind: 'end', disposition: 'escalated' },
    { id: 'cancelled', kind: 'end', disposition: 'cancelled' },
    { id: 'failed', kind: 'end', disposition: 'failed' },
  ];
  const edges = [
    { id: 'e_start', from: 'start', to: 'seq', kind: 'next' },
    { id: 'e_seq_next', from: 'seq', to: 'parallel', kind: 'next' },
    { id: 'e_act_ok', from: 'act', to: 'dec', kind: 'result' },
    { id: 'e_act_err', from: 'act', to: 'failed', kind: 'error' },
    { id: 'e_act_unk', from: 'act', to: 'held', kind: 'unknown' },
    { id: 'e_dec_permit', from: 'dec', to: 'choice', kind: 'outcome', outcome: 'permit' },
    { id: 'e_dec_deny', from: 'dec', to: 'held', kind: 'outcome', outcome: 'deny' },
    { id: 'e_dec_unknown', from: 'dec', to: 'held', kind: 'outcome', outcome: 'unknown' },
    { id: 'e_dec_conflict', from: 'dec', to: 'held', kind: 'outcome', outcome: 'conflict' },
    { id: 'e_dec_error', from: 'dec', to: 'failed', kind: 'outcome', outcome: 'error' },
    { id: 'e_dec_req', from: 'dec', to: 'escalated', kind: 'outcome', outcome: 'require-evidence' },
    { id: 'e_dec_hold', from: 'dec', to: 'held', kind: 'outcome', outcome: 'hold' },
    { id: 'e_c_money', from: 'choice', to: 'parallel', kind: 'branch', branch: 'by-money' },
    { id: 'e_c_date', from: 'choice', to: 'parallel', kind: 'branch', branch: 'by-date' },
    { id: 'e_c_inst', from: 'choice', to: 'parallel', kind: 'branch', branch: 'by-instant' },
    { id: 'e_c_count', from: 'choice', to: 'parallel', kind: 'branch', branch: 'by-count' },
    { id: 'e_c_tier', from: 'choice', to: 'parallel', kind: 'branch', branch: 'by-tier' },
    { id: 'e_c_flag', from: 'choice', to: 'parallel', kind: 'branch', branch: 'by-flag' },
    { id: 'e_c_zone', from: 'choice', to: 'parallel', kind: 'branch', branch: 'by-zone' },
    { id: 'e_c_def', from: 'choice', to: 'held', kind: 'default' },
    { id: 'e_p_a', from: 'parallel', to: 'branch-a', kind: 'parallel-branch' },
    { id: 'e_p_b', from: 'parallel', to: 'branch-b', kind: 'parallel-branch' },
    { id: 'e_a_join', from: 'branch-a', to: 'join', kind: 'result' },
    { id: 'e_a_err', from: 'branch-a', to: 'failed', kind: 'error' },
    { id: 'e_b_join', from: 'branch-b', to: 'join', kind: 'result' },
    { id: 'e_b_err', from: 'branch-b', to: 'failed', kind: 'error' },
    { id: 'e_join_next', from: 'join', to: 'wait', kind: 'next' },
    { id: 'e_wait_ok', from: 'wait', to: 'timer', kind: 'event' },
    { id: 'e_wait_to', from: 'wait', to: 'held', kind: 'timeout' },
    { id: 'e_wait_late', from: 'wait', to: 'held', kind: 'late' },
    { id: 'e_timer_exp', from: 'timer', to: 'repeat', kind: 'expiry' },
    { id: 'e_rep_next', from: 'repeat', to: 'subflow', kind: 'next' },
    { id: 'e_rep_ex', from: 'repeat', to: 'held', kind: 'exhausted' },
    { id: 'e_prog_res', from: 'progress', to: 'subflow', kind: 'result' },
    { id: 'e_prog_err', from: 'progress', to: 'failed', kind: 'error' },
    { id: 'e_sub_res', from: 'subflow', to: 'scope', kind: 'result' },
    { id: 'e_sub_err', from: 'subflow', to: 'failed', kind: 'error' },
    { id: 'e_scope_next', from: 'scope', to: 'done', kind: 'next' },
    { id: 'e_scope_err', from: 'scope', to: 'comp', kind: 'error' },
    { id: 'e_scope_can', from: 'scope', to: 'cancelled', kind: 'cancel' },
    { id: 'e_vuln_res', from: 'vulnerable', to: 'done', kind: 'result' },
    { id: 'e_vuln_err', from: 'vulnerable', to: 'comp', kind: 'error' },
    { id: 'e_comp_ok', from: 'comp', to: 'held', kind: 'compensate' },
    { id: 'e_comp_err', from: 'comp', to: 'failed', kind: 'error' },
    { id: 'e_comp_unk', from: 'comp', to: 'held', kind: 'unknown' },
  ];
  return {
    schema: 'rice-flow.workflow-model/1',
    modelId: 'full.bounded-coverage',
    revision: 1,
    baseRevision: null,
    profile,
    dependencies: {
      operationCatalog: ref('ops.catalog'),
      inputSchema: ref('inputs.schema'),
      decisionReleases: [decisionRef],
    },
    inputs,
    start: 'start',
    nodes,
    edges,
  };
}

test('the canonical workflowModel fixture exports to a valid, hash-stable BpmnIr', () => {
  const first = exportBoundedModelToIr(fixtureWorkflowModel, { feel });
  const second = exportBoundedModelToIr(structuredClone(fixtureWorkflowModel), { feel });
  assert.deepEqual(first.diagnostics, []);
  assert.ok(first.ir);
  assert.equal(first.ir.schema, BPMN_IR_SCHEMA);
  assert.equal(first.ir.bpmnProcessId, fixtureWorkflowModel.modelId);
  assert.equal(first.ir.versionTag, String(fixtureWorkflowModel.revision));
  assert.deepEqual(validateIr(first.ir), []);
  assert.equal(first.ir.sha256, second.ir.sha256);
  assert.equal(first.ir.sha256, computeIrHash(first.ir));

  const element = (id) => first.ir.elements.find((entry) => entry.id === id);
  assert.equal(element('start').kind, 'startEvent');
  assert.equal(element('eligibility').kind, 'task');
  assert.equal(element('eligibility').taskType, 'businessRule');
  assert.equal(element('reroute').kind, 'task');
  assert.equal(element('reroute').taskType, 'service');
  assert.equal(element('await-handover').kind, 'intermediateCatch');
  assert.equal(element('await-handover').event.type, 'timer');
  assert.equal(element('await-handover').event.timer.kind, 'date');
  assert.equal(element('done').kind, 'endEvent');
  assert.deepEqual(element('held').extensions, { 'riceFlow:disposition': 'held' });
});

test('all 14 bounded node kinds, edge kinds, bindings and predicate types export to a valid BpmnIr', () => {
  const model = makeFullModel();
  assert.equal(validateWorkflowModel(model).status, 'valid');
  const result = exportBoundedModelToIr(model, { feel });
  assert.deepEqual(result.diagnostics, []);
  assert.ok(result.ir);
  assert.deepEqual(validateIr(result.ir), []);

  const ir = result.ir;
  const element = (id) => ir.elements.find((entry) => entry.id === id);
  const flow = (id) => ir.flows.find((entry) => entry.id === id);

  assert.equal(element('seq').taskType, 'none');
  assert.equal(element('vulnerable').compensation, 'comp');
  assert.equal(element('comp').isForCompensation, true);
  assert.equal(element('wait').taskType, 'receive');
  assert.equal(ir.messages.length, 1);
  assert.equal(element('repeat').kind, 'subProcess');
  assert.equal(element('repeat').loop.kind, 'standard');
  assert.equal(element('repeat').loop.maximum, 3);
  assert.equal(element('repeat').loop.testBefore, true);
  assert.equal(element('scope').kind, 'subProcess');
  assert.equal(element('subflow').kind, 'callActivity');
  assert.equal(element('cancelled').event.type, 'terminate');
  assert.equal(element('escalated').event.type, 'escalation');
  assert.equal(element('choice').default, 'e_c_def');
  assert.equal(flow('e_c_def').isDefault, true);

  // Predicate FEEL expressions evaluate cleanly with rice-flow-feel.
  assert.equal(feelEval(flow('e_c_money').condition, { amount: { currency: 'CAD', minorUnits: 50000 } }).value, true);
  assert.equal(feelEval(flow('e_c_money').condition, { amount: { currency: 'CAD', minorUnits: 200000 } }).value, false);
  assert.equal(feelEval(flow('e_c_date').condition, { serviceDate: '2026-11-02' }).value, true);
  assert.equal(feelEval(flow('e_c_inst').condition, { cutoffAt: '2026-11-01T21:00:00Z' }).value, true);
  assert.equal(feelEval(flow('e_c_tier').condition, { tier: 'gold' }).value, true);
  assert.equal(feelEval(flow('e_c_flag').condition, { flag: false }).value, true);
  assert.equal(feelEval(flow('e_c_flag').condition, { flag: null }).value, false);
  assert.equal(feelEval(flow('e_c_zone').condition, { zone: 'America/Toronto' }).value, true);
  assert.equal(feelEval(flow('e_dec_permit').condition, { [element('dec').binding.resultVariable]: { outcome: 'permit' } }).value, true);
});

test('nested error-scope inside repeat and node/edge id collisions export cleanly', () => {
  const model = {
    schema: 'rice-flow.workflow-model/1',
    modelId: 'nested.scopes',
    revision: 1,
    baseRevision: null,
    profile,
    dependencies: { operationCatalog: ref('ops'), inputSchema: ref('inputs'), decisionReleases: [] },
    inputs: [{ name: 'done', type: 'boolean', factPath: 'loop.done', required: true, nullable: false, unknown: 'hold' }],
    start: 'start',
    nodes: [
      { id: 'start', kind: 'start' },
      {
        id: 'rep',
        kind: 'repeat',
        body: 'inner-scope',
        maxIterations: 2,
        exitWhen: { binding: 'done', op: 'eq', value: { type: 'boolean', value: true } },
        deadline: { kind: 'duration', duration: 'PT10S' },
      },
      { id: 'inner-scope', kind: 'error-scope', contains: ['step'], handles: ['transient'] },
      { id: 'step', kind: 'action', operation: ref('op.step'), inputs: [], idempotencyBinding: 'done' },
      { id: 'done', kind: 'end', disposition: 'successful' },
      { id: 'held', kind: 'end', disposition: 'held' },
    ],
    edges: [
      { id: 'start', from: 'start', to: 'rep', kind: 'next' },
      { id: 'e_rep_ok', from: 'rep', to: 'done', kind: 'next' },
      { id: 'e_rep_ex', from: 'rep', to: 'held', kind: 'exhausted' },
      { id: 'e_sc_ok', from: 'inner-scope', to: 'done', kind: 'next' },
      { id: 'e_sc_err', from: 'inner-scope', to: 'held', kind: 'error' },
      { id: 'e_st_ok', from: 'step', to: 'done', kind: 'result' },
      { id: 'e_st_err', from: 'step', to: 'held', kind: 'error' },
    ],
  };
  const result = exportBoundedModelToIr(model, { feel });
  assert.deepEqual(result.diagnostics, []);
  assert.ok(result.ir);
  assert.deepEqual(validateIr(result.ir), []);
  const innerScope = result.ir.scopes.find((s) => s.id === 'inner-scope');
  assert.equal(innerScope.parent, 'rep');
});

test('lossy routes (join error, distinct event-wait late) report warnings beside a valid IR', () => {
  const model = {
    schema: 'rice-flow.workflow-model/1',
    modelId: 'lossy.routes',
    revision: 1,
    baseRevision: null,
    profile,
    dependencies: { operationCatalog: ref('ops'), inputSchema: ref('inputs'), decisionReleases: [] },
    inputs: [{ name: 'k', type: 'string', factPath: 'case.k', required: true, nullable: false, unknown: 'hold' }],
    start: 'start',
    nodes: [
      { id: 'start', kind: 'start' },
      { id: 'p', kind: 'parallel', branches: ['a', 'b'], maxConcurrency: 2 },
      { id: 'a', kind: 'action', operation: ref('op.a'), inputs: [], idempotencyBinding: 'k' },
      { id: 'b', kind: 'action', operation: ref('op.b'), inputs: [], idempotencyBinding: 'k' },
      { id: 'j', kind: 'join', parallel: 'p' },
      { id: 'w', kind: 'event-wait', event: ref('ev.x'), correlationBinding: 'k', deadline: { kind: 'duration', duration: 'PT5S' } },
      { id: 'done', kind: 'end', disposition: 'successful' },
      { id: 'held', kind: 'end', disposition: 'held' },
      { id: 'late-end', kind: 'end', disposition: 'failed' },
    ],
    edges: [
      { id: 'e1', from: 'start', to: 'p', kind: 'next' },
      { id: 'e2', from: 'p', to: 'a', kind: 'parallel-branch' },
      { id: 'e3', from: 'p', to: 'b', kind: 'parallel-branch' },
      { id: 'e4', from: 'a', to: 'j', kind: 'result' },
      { id: 'e5', from: 'b', to: 'j', kind: 'result' },
      { id: 'e6', from: 'j', to: 'w', kind: 'next' },
      { id: 'e7', from: 'j', to: 'held', kind: 'error' },
      { id: 'e8', from: 'w', to: 'done', kind: 'event' },
      { id: 'e9', from: 'w', to: 'held', kind: 'timeout' },
      { id: 'e10', from: 'w', to: 'late-end', kind: 'late' },
    ],
  };
  const result = exportBoundedModelToIr(model, { feel });
  assert.ok(result.ir);
  assert.deepEqual(validateIr(result.ir), []);
  assert.equal(result.diagnostics.length, 2);
  assert.ok(result.diagnostics.every((d) => d.severity === 'warning' && d.code === BOUNDED_EXPORT_CODES.lossyRoute));
});

test('invalid models, invalid hashes, overlapping scopes, cross-scope entries and duplicate compensations fail with diagnostics', () => {
  const invalidModel = exportBoundedModelToIr({ bad: true }, { feel });
  assert.equal(invalidModel.ir, undefined);
  assert.equal(invalidModel.diagnostics[0].code, BOUNDED_EXPORT_CODES.modelInvalid);

  const badHash = exportBoundedModelToIr(fixtureWorkflowModel, { feel, resourceSha256: 'not-a-sha' });
  assert.equal(badHash.ir, undefined);
  assert.equal(badHash.diagnostics[0].code, BOUNDED_EXPORT_CODES.resourceHash);

  const overlapping = {
    schema: 'rice-flow.workflow-model/1',
    modelId: 'overlap.model',
    revision: 1,
    baseRevision: null,
    profile,
    dependencies: { operationCatalog: ref('ops'), inputSchema: ref('inputs'), decisionReleases: [] },
    inputs: [{ name: 'k', type: 'string', factPath: 'case.k', required: true, nullable: false, unknown: 'hold' }],
    start: 'start',
    nodes: [
      { id: 'start', kind: 'start' },
      { id: 's1', kind: 'error-scope', contains: ['shared'], handles: ['transient'] },
      { id: 's2', kind: 'error-scope', contains: ['shared'], handles: ['denied'] },
      { id: 'shared', kind: 'action', operation: ref('op.x'), inputs: [], idempotencyBinding: 'k' },
      { id: 'done', kind: 'end', disposition: 'successful' },
    ],
    edges: [
      { id: 'e1', from: 'start', to: 's1', kind: 'next' },
      { id: 'e2', from: 's1', to: 's2', kind: 'next' },
      { id: 'e3', from: 's2', to: 'done', kind: 'next' },
    ],
  };
  const overlapRes = exportBoundedModelToIr(overlapping, { feel });
  assert.equal(overlapRes.ir, undefined);
  assert.ok(overlapRes.diagnostics.some((d) => d.code === BOUNDED_EXPORT_CODES.overlappingScope));

  const crossEntry = {
    schema: 'rice-flow.workflow-model/1',
    modelId: 'cross.entry',
    revision: 1,
    baseRevision: null,
    profile,
    dependencies: { operationCatalog: ref('ops'), inputSchema: ref('inputs'), decisionReleases: [] },
    inputs: [{ name: 'k', type: 'string', factPath: 'case.k', required: true, nullable: false, unknown: 'hold' }],
    start: 'start',
    nodes: [
      { id: 'start', kind: 'start' },
      { id: 's1', kind: 'error-scope', contains: ['a'], handles: ['transient'] },
      { id: 'a', kind: 'action', operation: ref('op.a'), inputs: [], idempotencyBinding: 'k' },
      { id: 'done', kind: 'end', disposition: 'successful' },
    ],
    edges: [
      { id: 'e1', from: 'start', to: 'a', kind: 'next' },
      { id: 'e2', from: 's1', to: 'done', kind: 'next' },
      { id: 'e3', from: 'a', to: 'done', kind: 'result' },
    ],
  };
  const crossRes = exportBoundedModelToIr(crossEntry, { feel });
  assert.equal(crossRes.ir, undefined);
  assert.ok(crossRes.diagnostics.some((d) => d.code === BOUNDED_EXPORT_CODES.crossScopeEntry));

  const dupComp = {
    schema: 'rice-flow.workflow-model/1',
    modelId: 'dup.comp',
    revision: 1,
    baseRevision: null,
    profile,
    dependencies: { operationCatalog: ref('ops'), inputSchema: ref('inputs'), decisionReleases: [] },
    inputs: [{ name: 'k', type: 'string', factPath: 'case.k', required: true, nullable: false, unknown: 'hold' }],
    start: 'start',
    nodes: [
      { id: 'start', kind: 'start' },
      { id: 'a', kind: 'action', operation: ref('op.a'), inputs: [], idempotencyBinding: 'k' },
      { id: 'c1', kind: 'compensation-scope', operation: ref('op.u1'), compensates: 'a', inputs: [] },
      { id: 'c2', kind: 'compensation-scope', operation: ref('op.u2'), compensates: 'a', inputs: [] },
      { id: 'done', kind: 'end', disposition: 'successful' },
    ],
    edges: [
      { id: 'e1', from: 'start', to: 'a', kind: 'next' },
      { id: 'e2', from: 'a', to: 'done', kind: 'result' },
    ],
  };
  const dupRes = exportBoundedModelToIr(dupComp, { feel });
  assert.equal(dupRes.ir, undefined);
  assert.ok(dupRes.diagnostics.some((d) => d.code === BOUNDED_EXPORT_CODES.duplicateCompensation));
});
