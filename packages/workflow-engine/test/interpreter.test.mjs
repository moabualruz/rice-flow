import assert from 'node:assert/strict';
import test from 'node:test';
import { MODEL_PROFILE, validateWorkflowModel } from '@moabualruz/rice-flow-model';
import { InterpreterFault, unavailableInterpreterActivities } from '../src/interpreter/contracts.ts';
import { createInterpreter, validateCheckpoint } from '../src/interpreter/engine.ts';
import { compileExecution, digest, semanticExecutionKey, workflowSemanticHash } from '../src/model/plan.ts';

// Pure deterministic fixture ports. They are not installed current authority, Temporal replay or live provider evidence.
const identity = { caseId: 'case-fixture', environment: 'test', tenantId: 'tenant-fixture', generation: 4, bindingRef: 'binding-fixture' };
const retry = {
  startToCloseMs: 1000,
  scheduleToCloseMs: 2000,
  heartbeatMs: 100,
  maximumAttempts: 1,
  initialIntervalMs: 10,
  maximumIntervalMs: 100,
  nonRetryableErrorTypes: ['CurrentAuthorityDenied', 'ExternalEffectUnknown'],
};
const ref = (id) => ({ id, version: '1.0.0' }),
  decision = { modelId: 'decision-fixture', release: '1.0.0', semanticHash: 'a'.repeat(64), decisionId: 'permit-option' };
const catalogRef = ref('catalog-fixture'),
  inputRef = ref('input-fixture');
const evaluatorPin = { id: '@moabualruz/rice-flow-decision-engine', kind: 'bounded-table', version: '1.0.0', implementationDigest: 'b'.repeat(64) },
  profilePin = { id: 'rice-flow-bounded-v1', configurationVersion: 1 };
const declaration = (name, type) => ({ name, type, factPath: name, required: true, nullable: false, unknown: 'hold' });
const literal = (name, type, value) => ({ name, type, source: { kind: 'literal', value: { type, value } } });
const action = (id, operation = 'demo.effect') => ({ id, kind: 'action', operation: ref(operation), inputs: [], idempotencyBinding: 'caseKey' });
const edge = (from, to, kind, extra = {}) => ({ id: `e-${from}-${kind}-${to}${extra.outcome ?? extra.branch ?? ''}`, from, to, kind, ...extra });
function model(id, nodes, edges) {
  return {
    schema: 'rice-flow.workflow-model/1',
    modelId: id,
    revision: 1,
    baseRevision: null,
    profile: { id: 'rice-flow-bounded-v1', configurationVersion: 1 },
    dependencies: { operationCatalog: catalogRef, inputSchema: inputRef, decisionReleases: nodes.some((n) => n.kind === 'decision') ? [decision] : [] },
    inputs: [declaration('caseKey', 'string'), declaration('done', 'boolean'), declaration('allowed', 'boolean')],
    start: 'start',
    nodes: [{ id: 'start', kind: 'start' }, ...nodes, { id: 'done', kind: 'end', disposition: 'successful' }, { id: 'held', kind: 'end', disposition: 'held' }],
    edges,
  };
}
function bundle(models) {
  for (const m of models) {
    const v = validateWorkflowModel(m);
    assert.equal(v.status, 'valid', JSON.stringify(v.diagnostics));
  }
  const operations = ['demo.effect', 'demo.progress', 'demo.compensate'].map((id) => ({
    ref: ref(id),
    requestSchema: ref(`${id}-request`),
    resultSchema: ref(`${id}-result`),
    outputs: id === 'demo.progress' ? [{ name: 'done', type: 'boolean', nullable: false }] : [],
    contexts: ['action', 'compensation'],
    effect: 'commitment',
    retry,
    authorityContractRef: 'actual-domain-contract-required',
  }));
  const releases = models.map((m) => ({
    ref: { modelId: m.modelId, release: '1.0.0', semanticHash: workflowSemanticHash(m) },
    model: m,
    lineageRef: 'fixture-lineage-ref',
    reviewRef: 'fixture-exact-review-ref',
  }));
  return {
    identity,
    root: releases[0].ref,
    releases,
    catalog: { ref: catalogRef, sha256: digest(operations), operations },
    inputSchema: inputRef,
    inputSchemas: [inputRef],
    profileSha256: MODEL_PROFILE.inputsSha256,
    interpreterVersion: 'rice-flow-temporal-interpreter-v1',
    initial: { caseKey: 'accepted-business-fixture', done: false, allowed: false },
    inputEvidenceRef: 'facts-fixture',
    activationRef: 'fixture-activation',
    controlRetry: retry,
    decisions: [{ ref: decision, evaluator: evaluatorPin, profile: profilePin, conformanceRef: 'fixture-only-conformance-ref' }],
  };
}
const simple = () =>
  model(
    'simple',
    [action('act')],
    [edge('start', 'act', 'next'), edge('act', 'done', 'result'), edge('act', 'held', 'error'), edge('act', 'held', 'unknown'), edge('act', 'held', 'cancel')],
  );
function harness(b, custom = {}) {
  let clock = Date.parse('2026-10-14T12:00:00Z'),
    trace = [],
    calls = [],
    registrations = [],
    started = new Map(),
    lastFinal = null;
  const activities = {
    ...unavailableInterpreterActivities,
    loadWorkflowExecution: async () => b,
    deriveWorkflowDeadline: async ({ policy }) => ({
      instant: new Date(clock + (policy.kind === 'duration' ? 1000 : 500)).toISOString(),
      sourceRef: 'fixture-clock-source',
      policyRef: 'fixture-deadline-policy',
      sourceZone: 'UTC',
      uncertaintyMs: 0,
      derivationSha256: digest(policy),
    }),
    openWorkflowWait: async ({ deadline }) => ({ taskRef: 'task-fixture', generation: 7, deadline }),
    loadWorkflowInboxPage: async (q) => ({ receiptRefs: [], cursorRef: q.afterRef, evidenceRef: 'fixture-empty-durable-inbox-page' }),
    applyWorkflowEvent: async ({ receiptRef, wait }) => ({
      disposition: receiptRef === 'wrong' ? 'unmatched' : receiptRef === 'late' ? 'late' : 'accepted',
      receiptRef,
      taskRef: wait.taskRef,
      generation: wait.generation,
      evidenceRef: `event-evidence:${receiptRef}`,
      outputs: {},
      reasonCodes: [],
    }),
    prepareWorkflowSubflow: async ({ context }) => ({ identity, initialFactsRef: context.executionKey, evidenceRef: 'subflow-evidence' }),
    registerWorkflowCompensation: async (request) => {
      registrations.push(request);
      calls.push(`register:${request.logicalActionId}`);
      return { obligationRef: `obligation:${request.compensationLogicalId}`, evidenceRef: 'registration-evidence' };
    },
    evaluateWorkflowDecision: async ({ decision: pin, facts }) => ({
      disposition: 'permit',
      decisionRef: pin,
      decisionId: 'recorded-decision',
      factsSha256: digest(facts),
      evaluatedAt: new Date(clock).toISOString(),
      evaluator: evaluatorPin,
      profile: profilePin,
      evidenceRef: 'decision-evidence',
      outputs: { allowed: true },
      reasonCodes: ['fixture-permit'],
      ruleTraceRefs: ['rule-evidence'],
    }),
    recordWorkflowNode: async ({ context, record }) => {
      trace.push({ context, record });
      return { evidenceRef: `trace:${context.executionKey}` };
    },
    reconcileWorkflowAction: async ({ logicalActionId }) => {
      calls.push(`reconcile:${logicalActionId}`);
      const saved = started.get(logicalActionId);
      return {
        logicalActionId,
        disposition: saved?.effect === 'confirmed' ? 'confirmed' : saved?.effect === 'none' ? 'no-effect' : 'unknown',
        effectRef: saved?.effectRef ?? null,
        evidenceRef: 'reconciliation-evidence',
        operationRef: 'reconciliation-operation',
        outputs: saved?.outputs ?? {},
      };
    },
    finalizeWorkflow: async (request) => {
      lastFinal = request;
      const unresolved = [...started].filter(([, a]) => a.effect === 'unknown').map(([id]) => id);
      return {
        disposition: unresolved.length ? 'held' : request.requested,
        operationRef: 'completion-operation',
        evidenceRef: 'completion-evidence',
        unresolvedRefs: unresolved,
        reasonCodes: [],
      };
    },
    ...custom.activities,
  };
  const io = {
    activities,
    operation: async (registration, request) => {
      calls.push(`invoke:${request.logicalActionId}`);
      const outcome = custom.operation
        ? await custom.operation(registration, request)
        : {
            disposition: 'completed',
            logicalActionId: request.logicalActionId,
            operationRef: `operation:${request.logicalActionId}`,
            evidenceRef: 'effect-evidence',
            authorizationRef: 'fixture-current-authorization',
            effect: 'confirmed',
            effectRef: `effect:${request.logicalActionId}`,
            outputs: registration.ref.id === 'demo.progress' ? { done: true } : {},
            reasonCodes: [],
          };
      started.set(request.logicalActionId, outcome);
      return outcome;
    },
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    condition: async (fn, ms) => {
      if (fn()) return true;
      clock += ms;
      return false;
    },
    withDeadline: async (_ms, body) => body(),
    scope: (body) => ({ run: body, cancel: () => calls.push('cancel-scope') }),
    nonCancellable: (body) => body(),
    child: async () => ({ disposition: 'successful', operationRef: 'child-operation', evidenceRef: 'child-evidence', unresolvedRefs: [], reasonCodes: [] }),
    shouldContinue: () => false,
    continue: async () => {
      throw new Error('fixture continuation not configured');
    },
    cancelled: (error) => error?.name === 'FixtureCancelled',
    continuing: (error) => error?.name === 'FixtureContinue',
    ...custom.io,
  };
  const input = { identity, release: b.root, initialFactsRef: b.inputEvidenceRef };
  return {
    input,
    io,
    calls,
    registrations,
    trace,
    started,
    get final() {
      return lastFinal;
    },
    controller: () => createInterpreter(input, compileExecution(b), io),
  };
}

test('all twelve canonical constructs execute through pinned deterministic registered ports', async () => {
  const child = model('child', [action('child-act')], [edge('start', 'child-act', 'next'), edge('child-act', 'done', 'result'), edge('child-act', 'held', 'error')]);
  const childRef = { modelId: child.modelId, release: '1.0.0', semanticHash: workflowSemanticHash(child) };
  const nodes = [
    { id: 'seq', kind: 'sequence', steps: ['act', 'decision', 'choice'] },
    action('act'),
    { id: 'decision', kind: 'decision', decision, facts: [] },
    { id: 'choice', kind: 'exclusive-choice', branches: [{ id: 'allowed', when: { binding: 'allowed', op: 'eq', value: { type: 'boolean', value: true } } }] },
    { id: 'parallel', kind: 'parallel', branches: ['branch-a', 'branch-b'], maxConcurrency: 2 },
    action('branch-a'),
    action('branch-b'),
    { id: 'join', kind: 'join', parallel: 'parallel' },
    { id: 'wait', kind: 'event-wait', event: ref('domain.accepted'), correlationBinding: 'caseKey', deadline: { kind: 'duration', duration: 'PT1S' } },
    { id: 'timer', kind: 'timer', deadline: { kind: 'duration', duration: 'PT1S' } },
    {
      id: 'repeat',
      kind: 'repeat',
      body: 'progress',
      maxIterations: 3,
      exitWhen: { binding: 'done', op: 'eq', value: { type: 'boolean', value: true } },
      deadline: { kind: 'duration', duration: 'PT1S' },
    },
    action('progress', 'demo.progress'),
    {
      id: 'subflow',
      kind: 'subflow',
      model: childRef,
      inputs: [{ name: 'caseKey', type: 'string', source: { kind: 'input', input: 'caseKey' } }, literal('done', 'boolean', false), literal('allowed', 'boolean', false)],
      ownership: 'inline',
    },
    { id: 'scope', kind: 'error-scope', contains: ['vulnerable'], handles: ['unknown-effect', 'cancelled', 'denied'] },
    action('vulnerable'),
    { id: 'compensation', kind: 'compensation-scope', operation: ref('demo.compensate'), compensates: 'vulnerable', inputs: [] },
  ];
  const edges = [
    edge('start', 'seq', 'next'),
    edge('seq', 'parallel', 'next'),
    edge('act', 'decision', 'result'),
    edge('act', 'held', 'error'),
    ...['permit', 'deny', 'unknown', 'conflict', 'error', 'require-evidence', 'hold'].map((outcome) =>
      edge('decision', outcome === 'permit' ? 'choice' : 'held', 'outcome', { outcome }),
    ),
    edge('choice', 'parallel', 'branch', { branch: 'allowed' }),
    edge('choice', 'held', 'default'),
    edge('parallel', 'branch-a', 'parallel-branch'),
    edge('parallel', 'branch-b', 'parallel-branch'),
    edge('branch-a', 'join', 'result'),
    edge('branch-a', 'held', 'error'),
    edge('branch-b', 'join', 'result'),
    edge('branch-b', 'held', 'error'),
    edge('join', 'wait', 'next'),
    edge('join', 'held', 'error'),
    edge('wait', 'timer', 'event'),
    edge('wait', 'held', 'timeout'),
    edge('wait', 'held', 'late'),
    edge('timer', 'repeat', 'expiry'),
    edge('repeat', 'subflow', 'next'),
    edge('repeat', 'held', 'exhausted'),
    edge('progress', 'subflow', 'result'),
    edge('progress', 'held', 'error'),
    edge('subflow', 'scope', 'result'),
    edge('subflow', 'held', 'error'),
    edge('scope', 'done', 'next'),
    edge('scope', 'compensation', 'error'),
    edge('scope', 'compensation', 'cancel'),
    edge('vulnerable', 'done', 'result'),
    edge('vulnerable', 'compensation', 'error'),
    edge('compensation', 'held', 'compensate'),
    edge('compensation', 'held', 'error'),
    edge('compensation', 'held', 'unknown'),
  ];
  const b = bundle([model('full-profile', nodes, edges), child]),
    h = harness(b),
    controller = h.controller();
  assert.equal(controller.receive('receipt-early'), 'queued');
  assert.equal(controller.receive('receipt-early'), 'duplicate');
  assert.equal((await controller.run()).disposition, 'successful');
  for (const kind of ['start', 'end', 'sequence', 'action', 'decision', 'exclusive-choice', 'parallel', 'join', 'event-wait', 'timer', 'repeat', 'subflow', 'error-scope'])
    assert.ok(
      h.trace.some((t) => b.releases.some((r) => r.model.nodes.some((n) => n.id === t.record.nodeId && n.kind === kind))),
      kind,
    );
  assert.equal(h.registrations.length, 1, 'compensation is registered before vulnerable effect');
  const join = h.trace.find((t) => t.record.nodeId === 'join');
  assert.deepEqual(
    join.record.outputs.branches.map((b) => b.branch),
    ['branch-a', 'branch-b'],
  );
  const progress = h.trace.filter((t) => t.record.nodeId === 'progress');
  assert.equal(progress.length, 1);
  assert.match(progress[0].context.path[0], /repeat:repeat:0/);
  assert.ok(h.calls.indexOf(`register:${h.registrations[0].logicalActionId}`) < h.calls.indexOf(`invoke:${h.registrations[0].logicalActionId}`));
});

test('semantic identity rejects changed content, catalog drift, recursive routes, arbitrary scripts and live fixture activation', () => {
  const b = bundle([simple()]);
  assert.equal(workflowSemanticHash({ ...b.releases[0].model, semanticHash: 'b'.repeat(64) }), b.root.semanticHash);
  assert.equal(semanticExecutionKey(identity, b.root, 'act', []), semanticExecutionKey(identity, b.root, 'act', []));
  for (const mutate of [
    (b) => {
      b.releases[0].model.nodes[1].operation.version = '2.0.0';
    },
    (b) => {
      b.catalog.operations[0].retry.maximumAttempts = 2;
    },
    (b) => {
      b.releases[0].model.nodes[1].script = 'fetch()';
    },
    (b) => {
      b.identity.environment = 'live';
    },
  ]) {
    const copy = structuredClone(b);
    mutate(copy);
    assert.throws(() => compileExecution(copy), InterpreterFault);
  }
  const cycle = structuredClone(b);
  cycle.releases[0].model.edges[1].to = 'act';
  cycle.releases[0].ref.semanticHash = workflowSemanticHash(cycle.releases[0].model);
  assert.throws(() => compileExecution(cycle), /unbounded-route-cycle/);
});

test('unknown effects stay reconciled and held despite reaching a successful-looking terminal', async () => {
  const b = bundle([simple()]),
    h = harness(b, {
      operation: async (_r, q) => ({
        disposition: 'unknown-effect',
        logicalActionId: q.logicalActionId,
        operationRef: 'unknown-op',
        evidenceRef: 'unknown-proof',
        authorizationRef: 'current-ref',
        effect: 'unknown',
        effectRef: null,
        outputs: {},
        reasonCodes: ['transport-ambiguous'],
      }),
    });
  const result = await h.controller().run();
  assert.equal(result.disposition, 'held');
  assert.equal(result.unresolvedRefs.length, 1);
  assert.equal(h.calls.filter((c) => c.startsWith('invoke:')).length, 1);
  assert.ok(h.calls.some((c) => c.startsWith('reconcile:')));
});

test('named compensation binds actual confirmed effect and keeps denied/unknown obligations', async () => {
  const m = model(
    'compensated',
    [action('act'), { id: 'comp', kind: 'compensation-scope', operation: ref('demo.compensate'), compensates: 'act', inputs: [] }],
    [
      edge('start', 'act', 'next'),
      edge('act', 'comp', 'result'),
      edge('act', 'comp', 'error'),
      edge('comp', 'done', 'compensate'),
      edge('comp', 'held', 'error'),
      edge('comp', 'held', 'unknown'),
    ],
  );
  const b = bundle([m]),
    h = harness(b);
  assert.equal((await h.controller().run()).disposition, 'successful');
  assert.ok(h.trace.some((t) => t.record.nodeId === 'comp' && t.record.route === 'compensate'));
  assert.equal(h.calls.filter((c) => c.startsWith('invoke:')).length, 2);
  assert.ok(h.calls[0].startsWith('register:'));
  const unknown = harness(b, {
    operation: async (r, q) => ({
      disposition: r.ref.id === 'demo.compensate' ? 'unknown-effect' : 'completed',
      logicalActionId: q.logicalActionId,
      operationRef: 'fixture-op',
      evidenceRef: 'fixture-evidence',
      authorizationRef: 'fixture-authority',
      effect: r.ref.id === 'demo.compensate' ? 'unknown' : 'confirmed',
      effectRef: r.ref.id === 'demo.compensate' ? null : 'original-effect',
      outputs: {},
      reasonCodes: [],
    }),
  });
  assert.equal((await unknown.controller().run()).disposition, 'held');
  assert.ok(unknown.trace.some((t) => t.record.nodeId === 'comp' && t.record.route === 'unknown'));
});

test('bounded all join cancels unstarted work and never drops a failed branch to success', async () => {
  const m = model(
    'parallel-failure',
    [{ id: 'parallel', kind: 'parallel', branches: ['a', 'b', 'c'], maxConcurrency: 1 }, action('a'), action('b'), action('c'), { id: 'join', kind: 'join', parallel: 'parallel' }],
    [
      edge('start', 'parallel', 'next'),
      ...['a', 'b', 'c'].flatMap((id) => [edge('parallel', id, 'parallel-branch'), edge(id, 'join', 'result'), edge(id, 'held', 'error')]),
      edge('join', 'done', 'next'),
      edge('join', 'held', 'error'),
    ],
  );
  const h = harness(bundle([m]), {
    operation: async (_r, q) => ({
      disposition: 'denied',
      logicalActionId: q.logicalActionId,
      operationRef: 'denied-operation',
      evidenceRef: 'denied-proof',
      authorizationRef: 'current-denial',
      effect: 'none',
      effectRef: null,
      outputs: {},
      reasonCodes: ['revoked'],
    }),
  });
  assert.equal((await h.controller().run()).disposition, 'held');
  assert.equal(h.calls.filter((c) => c.startsWith('invoke:')).length, 1);
  assert.ok(h.calls.includes('cancel-scope'));
});

test('early correlated receipts persist, duplicates do not consume twice, and late/timeout have explicit routes', async () => {
  const m = model(
    'waiting',
    [{ id: 'wait', kind: 'event-wait', event: ref('domain.accepted'), correlationBinding: 'caseKey', deadline: { kind: 'duration', duration: 'PT1S' } }],
    [edge('start', 'wait', 'next'), edge('wait', 'done', 'event'), edge('wait', 'held', 'timeout'), edge('wait', 'held', 'late')],
  );
  const b = bundle([m]),
    h = harness(b),
    controller = h.controller();
  controller.receive('wrong');
  controller.receive('receipt');
  assert.equal((await controller.run()).disposition, 'successful');
  assert.equal(controller.snapshot().pending, 1);
  const late = harness(b),
    lc = late.controller();
  lc.receive('late');
  assert.equal((await lc.run()).disposition, 'held');
  assert.ok(late.trace.some((t) => t.record.route === 'late'));
  const timeout = harness(b);
  assert.equal((await timeout.controller().run()).disposition, 'held');
  assert.ok(timeout.trace.some((t) => t.record.route === 'timeout'));
});

test('durable inbox pagination keeps the page cursor separate from event evidence', async () => {
  const m = model(
    'cursor-wait',
    [{ id: 'wait', kind: 'event-wait', event: ref('domain.accepted'), correlationBinding: 'caseKey', deadline: { kind: 'duration', duration: 'PT1S' } }],
    [edge('start', 'wait', 'next'), edge('wait', 'done', 'event'), edge('wait', 'held', 'timeout'), edge('wait', 'held', 'late')],
  );
  const b = bundle([m]),
    afterRefs = [],
    pages = [
      { receiptRefs: ['rejected-receipt'], cursorRef: 'inbox-cursor-1', evidenceRef: 'page-evidence-1' },
      { receiptRefs: ['accepted-receipt'], cursorRef: 'inbox-cursor-2', evidenceRef: 'page-evidence-2' },
    ];
  const h = harness(b, {
    activities: {
      loadWorkflowInboxPage: async (q) => {
        afterRefs.push(q.afterRef);
        return pages.shift() ?? { receiptRefs: [], cursorRef: 'inbox-cursor-2', evidenceRef: 'page-evidence-empty' };
      },
      applyWorkflowEvent: async ({ receiptRef, wait }) => ({
        disposition: receiptRef === 'accepted-receipt' ? 'accepted' : 'rejected',
        receiptRef,
        taskRef: wait.taskRef,
        generation: wait.generation,
        evidenceRef: `event-evidence:${receiptRef}`,
        outputs: {},
        reasonCodes: [],
      }),
    },
  });
  h.io.condition = async () => true;
  assert.equal((await h.controller().run()).disposition, 'successful');
  assert.deepEqual(afterRefs.slice(0, 2), ['binding-fixture', 'inbox-cursor-1']);
  const record = h.trace.find((t) => t.record.nodeId === 'wait').record;
  assert.ok(record.evidenceRefs.includes('event-evidence:accepted-receipt'));
});

test('safe continuation keeps original logical action and inbox references, with changed checkpoint rejected', async () => {
  const b = bundle([simple()]),
    h = harness(b);
  let next;
  h.io.shouldContinue = () => h.calls.some((c) => c.startsWith('invoke:'));
  h.io.continue = async (input) => {
    next = input;
    const e = new Error('fixture rollover');
    e.name = 'FixtureContinue';
    throw e;
  };
  const first = h.controller();
  first.receive('receipt-pending');
  await assert.rejects(first.run(), (e) => e.name === 'FixtureContinue');
  assert.ok(next.checkpoint.pendingReceiptRefs.includes('receipt-pending'));
  const changed = structuredClone(next);
  changed.checkpoint.cursor = 'act';
  assert.throws(() => validateCheckpoint(changed.checkpoint, changed), /checkpoint-binding/);
  h.io.shouldContinue = () => false;
  assert.equal((await createInterpreter(next, compileExecution(b), h.io).run()).disposition, 'successful');
  assert.equal(h.calls.filter((c) => c.startsWith('invoke:')).length, 1);
});

test('missing actual activity installation refuses rather than inventing authority', async () => {
  await assert.rejects(unavailableInterpreterActivities.loadWorkflowExecution({}), /actual-domain-installation-unavailable/);
});

test('bounded repeat exhausts exact iteration identities and contained denial follows its named scope route', async () => {
  const repeat = model(
    'bounded-repeat',
    [
      {
        id: 'repeat',
        kind: 'repeat',
        body: 'progress',
        maxIterations: 2,
        exitWhen: { binding: 'done', op: 'eq', value: { type: 'boolean', value: true } },
        deadline: { kind: 'duration', duration: 'PT1S' },
      },
      action('progress', 'demo.progress'),
    ],
    [edge('start', 'repeat', 'next'), edge('repeat', 'done', 'next'), edge('repeat', 'held', 'exhausted'), edge('progress', 'done', 'result'), edge('progress', 'held', 'error')],
  );
  const h = harness(bundle([repeat]), {
    operation: async (_r, q) => ({
      disposition: 'completed',
      logicalActionId: q.logicalActionId,
      operationRef: 'progress-operation',
      evidenceRef: 'progress-evidence',
      authorizationRef: 'fixture-authority',
      effect: 'none',
      effectRef: null,
      outputs: { done: false },
      reasonCodes: [],
    }),
  });
  assert.equal((await h.controller().run()).disposition, 'held');
  const ids = h.calls.filter((c) => c.startsWith('invoke:'));
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
  assert.ok(h.trace.some((t) => t.record.route === 'exhausted'));
  const scoped = model(
    'scoped',
    [{ id: 'scope', kind: 'error-scope', contains: ['act'], handles: ['denied'] }, action('act')],
    [
      edge('start', 'scope', 'next'),
      edge('scope', 'done', 'next'),
      edge('scope', 'held', 'error'),
      edge('scope', 'held', 'cancel'),
      edge('act', 'done', 'result'),
      edge('act', 'held', 'error'),
    ],
  );
  const denied = harness(bundle([scoped]), {
    operation: async (_r, q) => ({
      disposition: 'denied',
      logicalActionId: q.logicalActionId,
      operationRef: 'denied-operation',
      evidenceRef: 'denied-evidence',
      authorizationRef: 'current-denial',
      effect: 'none',
      effectRef: null,
      outputs: {},
      reasonCodes: ['revoked'],
    }),
  });
  assert.equal((await denied.controller().run()).disposition, 'held');
  assert.ok(denied.trace.some((t) => t.record.nodeId === 'scope' && t.record.failure === 'denied'));
});
test('the activity bound hands a released slot to the waiter, so a caller arriving before the waiter resumes cannot exceed it', async () => {
  const { activityLimiter } = await import('../src/interpreter/engine.ts');
  const limited = activityLimiter(1),
    gate = () => {
      let open;
      const p = new Promise((resolve) => {
        open = resolve;
      });
      return { p, open };
    };
  let running = 0,
    peak = 0;
  // Each body returns its gate promise directly; the running count drops in a reaction registered before the limiter awaits it.
  const body = (g) => () => {
    running++;
    peak = Math.max(peak, running);
    g.p.then(() => {
      running--;
    });
    return g.p;
  };
  const [a, b, c] = [gate(), gate(), gate()];
  const first = limited(body(a)),
    second = limited(body(b));
  let third;
  // Releasing A queues its continuation; this microtask is queued right after it and runs before the woken waiter B resumes.
  a.open();
  Promise.resolve().then(() => {
    third = limited(body(c));
  });
  await first;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(peak, 1, 'never more than the bound');
  assert.equal(limited.active(), 1, 'the slot passed to one waiter, not freed');
  b.open();
  await second;
  await new Promise((resolve) => setImmediate(resolve));
  c.open();
  await third;
  assert.equal(peak, 1);
  assert.equal(limited.active(), 0);
});
