import type { WorkflowModel, WorkflowNode } from '@moabualruz/rice-flow-model';
import { isoDurationSeconds, MODEL_BOUNDS } from '@moabualruz/rice-flow-model';
import { archiveLimit, readArchivedJson } from '../history/archive.js';
import { hydrateExecutionBundle } from '../history/load.js';
import type { CompiledExecution, Plan } from '../model/plan.js';
import { compileExecution, digest, fail, refKey, releaseKey, route, sameRelease, semanticExecutionKey } from '../model/plan.js';
import { bind, mergeFacts, predicate, utf8Bytes, validateValue } from '../model/values.js';
import type {
  ActivityContext,
  Checkpoint,
  CompensationRegistration,
  Completion,
  ContinuationFrames,
  DeadlineEvidence,
  Disposition,
  FailureClass,
  InterpreterActivities,
  InterpreterIO,
  Json,
  NodeRecord,
  OperationOutcome,
  OperationRegistration,
  ParallelContinuation,
  ReleaseRef,
  RepeatContinuation,
  StartedAction,
  SubflowContinuation,
  Values,
  WaitBinding,
  WalkContinuation,
  WorkflowExecutionInput,
} from './contracts.js';
import { InterpreterFault } from './contracts.js';

interface Frame {
  readonly plan: Plan;
  readonly path: readonly string[];
  readonly initial: Values;
  readonly inputEvidenceRef: string;
  outputs: Record<string, Values>;
  readonly depth: number;
}
interface WalkResult {
  readonly terminal: Disposition | null;
  readonly boundary: string | null;
}
interface State {
  cursor: string;
  records: Record<string, NodeRecord>;
  outputs: Record<string, Values>;
  started: StartedAction[];
  compensations: CompensationRegistration[];
  pending: string[];
  applied: string[];
  traceRefs: string[];
  durableInboxCursorRef: string;
  waits: Record<string, WaitBinding>;
  walks: Record<string, WalkContinuation>;
  parallels: Record<string, ParallelContinuation>;
  repeats: Record<string, RepeatContinuation>;
  subflows: Record<string, SubflowContinuation>;
  deadlines: Record<string, DeadlineEvidence>;
}
class RolloverRequested extends Error {
  constructor() {
    super('workflow.continuation-frames-ready');
  }
}
export interface InterpreterController {
  receive(receiptRef: string): 'queued' | 'duplicate' | 'durable-inbox-required';
  snapshot(): Readonly<{ cursor: string; pending: number; started: readonly string[]; compensationRefs: readonly string[] }>;
  run(): Promise<Completion>;
}

/** Bounded concurrent activities. A finishing activity hands its slot straight to the oldest waiter (the count is not decremented),
 * so a caller that runs before the woken waiter resumes still sees the bound as full. active() is the number of held slots. */
export function activityLimiter(max: number) {
  let active = 0;
  const waiters: Array<() => void> = [];
  async function limited<T>(body: () => Promise<T>): Promise<T> {
    if (active >= max) await new Promise<void>((resolve) => waiters.push(resolve));
    else active++;
    try {
      return await body();
    } finally {
      const next = waiters.shift();
      if (next) next();
      else active--;
    }
  }
  return Object.assign(limited, { active: () => active });
}
function assertPayload(value: unknown): void {
  if (utf8Bytes(JSON.stringify(value)) > MODEL_BOUNDS['workflow.payload.maxActivityPayloadBytes']) fail('payload-bound');
}
function failure(error: unknown, io: InterpreterIO): FailureClass {
  return io.cancelled(error) ? 'cancelled' : error instanceof InterpreterFault ? error.failureClass : 'transient';
}
function deadlineMs(d: DeadlineEvidence, now: number, maxSeconds: number): number {
  const ms = Date.parse(d.instant);
  if (
    !Number.isFinite(ms) ||
    !d.sourceRef ||
    !d.policyRef ||
    !d.sourceZone ||
    !Number.isSafeInteger(d.uncertaintyMs) ||
    d.uncertaintyMs < 0 ||
    !/^[a-f0-9]{64}$/.test(d.derivationSha256) ||
    ms - now > maxSeconds * 1000
  )
    fail('current-deadline-evidence');
  return ms;
}
function checkpointDigest(c: Omit<Checkpoint, 'digest'>): string {
  return digest(c);
}
export function validateCheckpoint(checkpoint: Checkpoint, input: WorkflowExecutionInput): void {
  const { digest: claimed, ...body } = checkpoint;
  if (
    checkpoint.version !== 'rice-flow-workflow-checkpoint-v1' ||
    claimed !== checkpointDigest(body) ||
    digest(checkpoint.identity) !== digest(input.identity) ||
    !sameRelease(checkpoint.release, input.release) ||
    !checkpoint.durableInboxCursorRef
  )
    fail('checkpoint-binding');
  if (utf8Bytes(JSON.stringify(checkpoint)) > archiveLimit('checkpoint')) fail('checkpoint-archive-bound');
  if (checkpoint.frames) {
    const f = checkpoint.frames;
    if (
      f.version !== 'rice-flow-workflow-continuation-frames-v1' ||
      [f.walks, f.parallels, f.repeats, f.subflows, f.deadlines].some((v) => !v || Array.isArray(v) || typeof v !== 'object')
    )
      fail('checkpoint-frames-version');
    // Every frame also remains subject to the accepted hard checkpoint byte bound. No lossy compaction.
    const max =
      MODEL_BOUNDS['workflow.model.maxNodes'] *
      MODEL_BOUNDS['workflow.repeat.maxIterations'] *
      MODEL_BOUNDS['workflow.parallel.maxBranches'] ** MODEL_BOUNDS['workflow.subflow.maxDepth'];
    if ([f.walks, f.parallels, f.repeats, f.subflows, f.deadlines].some((v) => Object.keys(v).length > max)) fail('checkpoint-frame-count');
  }
}

/** An internal deterministic interpreter. Production supplies only the direct official SDK primitives. */
export function createInterpreter(input: WorkflowExecutionInput, compiled: CompiledExecution, io: InterpreterIO): InterpreterController {
  const bundle = compiled.bundle;
  if (digest(input.identity) !== digest(bundle.identity) || !sameRelease(input.release, bundle.root) || input.initialFactsRef !== bundle.inputEvidenceRef)
    fail('loaded-execution-binding');
  if ((input.depth ?? 0) > MODEL_BOUNDS['workflow.subflow.maxDepth']) fail('subflow-depth');
  if (input.checkpoint) validateCheckpoint(input.checkpoint, input);
  const root = compiled.plans.get(releaseKey(bundle.root))!;
  const plans = new Map(compiled.plans);
  const prior = input.checkpoint;
  const frames = prior?.frames ? (JSON.parse(JSON.stringify(prior.frames)) as ContinuationFrames) : undefined;
  const dependencyDigest = digest({
    interpreterVersion: bundle.interpreterVersion,
    profileSha256: bundle.profileSha256,
    catalog: { ref: bundle.catalog.ref, sha256: bundle.catalog.sha256 },
    inputSchemas: bundle.inputSchemas,
    decisions: bundle.decisions,
    releases: [...bundle.releases.map((r) => r.ref), ...(bundle.releaseArchives ?? []).map((r) => r.ref)],
    workerContract: bundle.workerContract ?? null,
  });
  if (prior && prior.dependencyDigest !== dependencyDigest) fail('checkpoint-dependency-pin');
  const state: State = {
    cursor: prior?.cursor ?? root.release.model.start,
    records: { ...prior?.records },
    outputs: { ...prior?.outputs },
    started: [...(prior?.started ?? [])],
    compensations: [...(prior?.compensations ?? [])],
    pending: [...(prior?.pendingReceiptRefs ?? [])],
    applied: [...(prior?.appliedReceiptRefs ?? [])],
    traceRefs: [...(prior?.traceRefs ?? [])],
    durableInboxCursorRef: prior?.durableInboxCursorRef ?? bundle.identity.bindingRef,
    waits: { ...prior?.waits },
    walks: { ...frames?.walks },
    parallels: { ...frames?.parallels },
    repeats: { ...frames?.repeats },
    subflows: { ...frames?.subflows },
    deadlines: { ...frames?.deadlines },
  };
  if (!root.nodes.has(state.cursor)) fail('checkpoint-cursor');
  let queueVersion = 0,
    rolloverRequested = false;
  function safePoint(): void {
    if (io.shouldContinue()) rolloverRequested = true;
    if (rolloverRequested) throw new RolloverRequested();
  }
  const frameKey = (frame: Frame, nodeId: string) => semanticExecutionKey(bundle.identity, frame.plan.release.ref, nodeId, frame.path);
  function checkFrame(frame: Frame, saved: { readonly release: ReleaseRef; readonly path: readonly string[]; readonly nodeId: string }, nodeId: string): void {
    if (!sameRelease(saved.release, frame.plan.release.ref) || digest(saved.path) !== digest(frame.path) || saved.nodeId !== nodeId) fail('continuation-frame-pin');
  }
  const limited = activityLimiter(MODEL_BOUNDS['workflow.execution.maxConcurrentActivities']);
  const context = (frame: Frame, nodeId: string): ActivityContext => ({
    execution: bundle.identity,
    release: frame.plan.release.ref,
    nodeId,
    path: frame.path,
    executionKey: semanticExecutionKey(bundle.identity, frame.plan.release.ref, nodeId, frame.path),
    inputEvidenceRef: frame.inputEvidenceRef,
    catalog: bundle.catalog.ref,
    catalogSha256: bundle.catalog.sha256,
    interpreterVersion: bundle.interpreterVersion,
  });
  const activities: InterpreterActivities = {
    loadWorkflowExecution: (p) => limited(() => io.activities.loadWorkflowExecution(p)),
    invokeWorkflowOperation: (p) => limited(() => io.activities.invokeWorkflowOperation(p)),
    evaluateWorkflowDecision: (p) => limited(() => io.activities.evaluateWorkflowDecision(p)),
    deriveWorkflowDeadline: (p) => limited(() => io.activities.deriveWorkflowDeadline(p)),
    openWorkflowWait: (p) => limited(() => io.activities.openWorkflowWait(p)),
    applyWorkflowEvent: (p) => limited(() => io.activities.applyWorkflowEvent(p)),
    registerWorkflowCompensation: (p) => limited(() => io.activities.registerWorkflowCompensation(p)),
    prepareWorkflowSubflow: (p) => limited(() => io.activities.prepareWorkflowSubflow(p)),
    readWorkflowSubflowCompletion: (p) => limited(() => io.activities.readWorkflowSubflowCompletion(p)),
    reconcileWorkflowAction: (p) => limited(() => io.activities.reconcileWorkflowAction(p)),
    recordWorkflowNode: (p) => limited(() => io.activities.recordWorkflowNode(p)),
    finalizeWorkflow: (p) => limited(() => io.activities.finalizeWorkflow(p)),
    readWorkflowArchiveChunk: (p) => limited(() => io.activities.readWorkflowArchiveChunk(p)),
    beginWorkflowArchive: (p) => limited(() => io.activities.beginWorkflowArchive(p)),
    stageWorkflowArchiveChunk: (p) => limited(() => io.activities.stageWorkflowArchiveChunk(p)),
    sealWorkflowArchive: (p) => limited(() => io.activities.sealWorkflowArchive(p)),
    workflowMessageStatus: (p) => limited(() => io.activities.workflowMessageStatus(p)),
    loadWorkflowInboxPage: (p) => limited(() => io.activities.loadWorkflowInboxPage(p)),
  };
  async function resolvePlan(ref: ReleaseRef): Promise<Plan> {
    const existing = plans.get(releaseKey(ref));
    if (existing) return existing;
    const archived = bundle.releaseArchives?.find((a) => sameRelease(a.ref, ref));
    if (!archived) fail('subflow-archive-unavailable');
    const model = await readArchivedJson<WorkflowModel>(archived.descriptor, bundle.identity, 'workflow-model', (descriptor, index) =>
      activities.readWorkflowArchiveChunk({ descriptor, index }),
    );
    const release = { ref, model, lineageRef: archived.lineageRef, reviewRef: archived.reviewRef };
    const next = compileExecution({ ...bundle, releases: [...plans.values()].map((p) => p.release).concat(release) }).plans.get(releaseKey(ref));
    if (!next) fail('subflow-archive-validation');
    plans.set(releaseKey(ref), next);
    return next;
  }
  function registration(node: Extract<WorkflowNode, { kind: 'action' | 'compensation-scope' }>): OperationRegistration {
    const op = compiled.operations.get(refKey(node.operation));
    if (!op) fail('registered-operation-required');
    return op;
  }
  function checkOutputs(op: OperationRegistration, outcome: OperationOutcome): void {
    if (
      !outcome.operationRef ||
      !outcome.evidenceRef ||
      !outcome.authorizationRef ||
      (outcome.effect === 'confirmed' && !outcome.effectRef) ||
      (outcome.effect === 'none' && outcome.effectRef)
    )
      fail('operation-evidence');
    assertPayload(outcome);
    if (outcome.disposition === 'completed') {
      if (Object.keys(outcome.outputs).some((name) => !op.outputs.some((o) => o.name === name))) fail('undeclared-result-binding');
      for (const out of op.outputs) {
        const value = outcome.outputs[out.name];
        if (value === undefined) fail('result-binding-missing');
        validateValue(out.type, value, out.nullable, out.values);
      }
    }
  }
  async function reconcile(started: StartedAction, reason: FailureClass): Promise<void> {
    const observed = await io.nonCancellable(() => activities.reconcileWorkflowAction({ context: started.context, logicalActionId: started.logicalActionId, reason }));
    if (observed.logicalActionId !== started.logicalActionId || !observed.evidenceRef || !observed.operationRef || (observed.disposition === 'confirmed' && !observed.effectRef))
      fail('reconciliation-evidence');
    const index = state.started.indexOf(started);
    if (index >= 0)
      state.started[index] = {
        ...started,
        effect: observed.disposition === 'no-effect' ? 'none' : observed.disposition,
        effectRef: observed.effectRef,
        evidenceRef: observed.evidenceRef,
      };
    if (observed.disposition === 'confirmed') {
      const target = plans.get(releaseKey(started.context.release))?.nodes.get(started.context.nodeId);
      if (target?.kind === 'action') {
        const registered = registration(target);
        for (const out of registered.outputs) {
          const v = observed.outputs[out.name];
          if (v === undefined) fail('reconciled-output-unavailable');
          validateValue(out.type, v, out.nullable, out.values);
        }
        const saved = state.records[started.context.executionKey];
        if (saved) state.records[started.context.executionKey] = { ...saved, outputs: observed.outputs };
      }
    }
  }
  async function action(frame: Frame, node: Extract<WorkflowNode, { kind: 'action' }>): Promise<{ route: string; outputs: Values; refs: string[]; failure: FailureClass | null }> {
    const ctx = context(frame, node.id),
      op = registration(node),
      values = bind(node.inputs, frame.initial, frame.outputs);
    const businessBinding = mergeFacts(frame.initial, frame.outputs)[node.idempotencyBinding];
    if (businessBinding === undefined || businessBinding === null) fail('business-idempotency-binding');
    const logicalActionId = `wf-action:${digest([ctx.executionKey, businessBinding, node.operation])}`;
    const compRefs: string[] = [];
    // Every possible named compensation is registered before the vulnerable effect, even on an error-only route.
    for (const comp of frame.plan.compensations.get(node.id) ?? []) {
      const compCtx = context(frame, comp.id),
        existing = state.compensations.find((c) => c.compensationLogicalId === `wf-compensation:${digest([logicalActionId, comp.operation, comp.id])}`);
      if (existing) {
        compRefs.push(existing.obligationRef);
        continue;
      }
      const deferredInputs = comp.inputs.filter((b) => b.source.kind === 'node-output' && b.source.nodeId === node.id);
      const inputs = bind(
          comp.inputs.filter((b) => !deferredInputs.includes(b)),
          frame.initial,
          frame.outputs,
        ),
        compensationLogicalId = `wf-compensation:${digest([logicalActionId, comp.operation, comp.id])}`;
      const result = await activities.registerWorkflowCompensation({ context: compCtx, operation: comp.operation, logicalActionId, compensationLogicalId, inputs, deferredInputs });
      if (!result.obligationRef || !result.evidenceRef) fail('compensation-registration-evidence');
      state.compensations.push({
        context: compCtx,
        targetNodeId: node.id,
        targetPath: frame.path,
        logicalActionId,
        compensationLogicalId,
        obligationRef: result.obligationRef,
        operation: comp.operation,
        inputs,
        deferredInputs,
        completed: false,
      });
      compRefs.push(result.obligationRef);
    }
    const started: StartedAction = { context: ctx, logicalActionId, effect: 'unknown', effectRef: null, evidenceRef: bundle.inputEvidenceRef, compensationRefs: compRefs };
    state.started.push(started);
    try {
      const request = { context: ctx, operation: node.operation, logicalActionId, inputs: values, potentialCompensationRefs: compRefs };
      assertPayload(request);
      const outcome = await limited(() => io.operation(op, request));
      if (outcome.logicalActionId !== logicalActionId) fail('logical-action-result-mismatch');
      checkOutputs(op, outcome);
      state.started[state.started.indexOf(started)] = { ...started, effect: outcome.effect, effectRef: outcome.effectRef, evidenceRef: outcome.evidenceRef };
      const classified: FailureClass | null = outcome.disposition === 'completed' ? null : outcome.disposition;
      return {
        route: outcome.effect === 'unknown' ? 'unknown' : classified === null ? 'result' : classified === 'cancelled' ? 'cancel' : 'error',
        outputs: outcome.outputs,
        refs: [outcome.operationRef, outcome.evidenceRef, outcome.authorizationRef],
        failure: outcome.effect === 'unknown' ? 'unknown-effect' : classified,
      };
    } catch (error) {
      const type = failure(error, io);
      await reconcile(started, type);
      return {
        route: type === 'cancelled' ? 'cancel' : state.started.find((a) => a.logicalActionId === logicalActionId)?.effect === 'unknown' ? 'unknown' : 'error',
        outputs: {},
        refs: [],
        failure: type,
      };
    }
  }
  async function compensate(
    frame: Frame,
    node: Extract<WorkflowNode, { kind: 'compensation-scope' }>,
  ): Promise<{ route: string; outputs: Values; refs: string[]; failure: FailureClass | null }> {
    const matches = state.compensations.filter(
      (c) => c.targetNodeId === node.compensates && digest(c.targetPath) === digest(frame.path) && sameRelease(c.context.release, frame.plan.release.ref),
    );
    if (matches.length !== 1) fail('compensation-exact-target');
    const saved = matches[0]!;
    const started = state.started.find((a) => a.logicalActionId === saved.logicalActionId);
    if (!started) fail('compensation-effect-unavailable');
    if (saved.completed) return { route: 'compensate', outputs: {}, refs: [saved.obligationRef], failure: null };
    await reconcile(started, 'cancelled');
    const current = state.started.find((a) => a.logicalActionId === saved.logicalActionId)!;
    if (current.effect === 'unknown') return { route: 'unknown', outputs: {}, refs: [saved.obligationRef, current.evidenceRef], failure: 'unknown-effect' };
    if (current.effect === 'none') return { route: 'compensate', outputs: {}, refs: [saved.obligationRef, current.evidenceRef], failure: null };
    try {
      const reconciled = state.records[started.context.executionKey];
      if (reconciled) frame.outputs[started.context.nodeId] = reconciled.outputs;
      const inputs = { ...saved.inputs, ...bind(saved.deferredInputs, frame.initial, frame.outputs) };
      const op = registration(node),
        outcome = await limited(() =>
          io.operation(op, {
            context: context(frame, node.id),
            operation: node.operation,
            logicalActionId: saved.compensationLogicalId,
            inputs,
            potentialCompensationRefs: [saved.obligationRef],
            effectRef: current.effectRef!,
          }),
        );
      if (outcome.logicalActionId !== saved.compensationLogicalId) fail('compensation-logical-result');
      checkOutputs(op, outcome);
      if (outcome.disposition === 'completed' && outcome.effect !== 'unknown') state.compensations[state.compensations.indexOf(saved)] = { ...saved, completed: true };
      return {
        route: outcome.effect === 'unknown' ? 'unknown' : outcome.disposition === 'completed' ? 'compensate' : 'error',
        outputs: outcome.outputs,
        refs: [saved.obligationRef, outcome.operationRef, outcome.evidenceRef],
        failure: outcome.effect === 'unknown' ? 'unknown-effect' : outcome.disposition === 'completed' ? null : outcome.disposition,
      };
    } catch (error) {
      return { route: 'unknown', outputs: {}, refs: [saved.obligationRef], failure: failure(error, io) };
    }
  }
  async function deadline(frame: Frame, node: Extract<WorkflowNode, { kind: 'timer' | 'event-wait' | 'repeat' }>): Promise<DeadlineEvidence> {
    const key = frameKey(frame, node.id),
      saved = state.deadlines[key];
    if (saved) {
      deadlineMs(saved, io.now(), node.kind === 'event-wait' ? MODEL_BOUNDS['workflow.wait.maxDeadlineSeconds'] : MODEL_BOUNDS['workflow.timer.maxHorizonSeconds']);
      return saved;
    }
    const result = await activities.deriveWorkflowDeadline({ context: context(frame, node.id), policy: node.deadline, facts: frame.initial });
    const max = node.kind === 'event-wait' ? MODEL_BOUNDS['workflow.wait.maxDeadlineSeconds'] : MODEL_BOUNDS['workflow.timer.maxHorizonSeconds'];
    deadlineMs(result, io.now(), max);
    if (node.deadline.kind === 'duration' && Date.parse(result.instant) - io.now() > isoDurationSeconds(node.deadline.duration) * 1000 + result.uncertaintyMs)
      fail('duration-derivation-mismatch');
    state.deadlines[key] = result;
    return result;
  }
  async function sequence(frame: Frame, ids: readonly string[], after: string, capture?: ReadonlySet<FailureClass>): Promise<WalkResult> {
    for (let i = 0; i < ids.length; i++) {
      const next = ids[i + 1] ?? after,
        result = await walk(frame, ids[i]!, new Set([...ids.slice(i + 1), after]), capture);
      if (result.terminal !== null) return result;
      if (result.boundary !== next) fail('structured-sequence-route');
    }
    return { terminal: null, boundary: after };
  }
  async function parallel(
    frame: Frame,
    node: Extract<WorkflowNode, { kind: 'parallel' }>,
  ): Promise<{ route: string; outputs: Values; refs: string[]; failure: FailureClass | null }> {
    const join = [...frame.plan.nodes.values()].find((n) => n.kind === 'join' && n.parallel === node.id);
    if (!join) fail('parallel-join');
    const key = frameKey(frame, node.id);
    let saved = state.parallels[key];
    if (saved) {
      checkFrame(frame, saved, node.id);
      if (digest(saved.branchOrder) !== digest(node.branches) || saved.branches.length !== node.branches.length) fail('parallel-frame-order');
    } else
      saved = state.parallels[key] = {
        release: frame.plan.release.ref,
        path: frame.path,
        nodeId: node.id,
        branchOrder: [...node.branches],
        branches: Array(node.branches.length).fill(null),
        failure: null,
      };
    const parallelState = saved;
    let next = 0,
      failed: FailureClass | null = parallelState.failure,
      paused = false;
    const group = io.scope(async () => {
      async function worker(): Promise<void> {
        while (next < node.branches.length && !failed) {
          const index = next++,
            branch = node.branches[index]!;
          if (parallelState.branches[index]) continue;
          const child: Frame = { ...frame, path: [...frame.path, `branch:${node.id}:${branch}`], outputs: { ...frame.outputs } };
          try {
            const result = await walk(child, branch, new Set([join!.id]));
            if (result.terminal && result.terminal !== 'successful') throw new InterpreterFault('permanent', 'workflow.parallel-terminal');
            if (!result.terminal && result.boundary !== join!.id) fail('parallel-branch-join');
            parallelState.branches[index] = { branch, outputs: child.outputs, terminal: result.terminal, boundary: result.boundary };
          } catch (error) {
            if (error instanceof RolloverRequested) {
              paused = true;
              return;
            }
            failed = failure(error, io);
            parallelState.failure = failed;
            group.cancel();
          }
        }
      }
      await Promise.allSettled(Array.from({ length: Math.min(node.maxConcurrency, node.branches.length) }, () => worker()));
    });
    await group.run();
    if (paused && !failed) throw new RolloverRequested();
    if (failed) {
      for (const a of [...state.started].filter((a) => a.context.path.some((p) => p.startsWith(`branch:${node.id}:`)))) await reconcile(a, failed);
    }
    const results: Json[] = parallelState.branches.map((r) => (r ? { branch: r.branch, outputs: r.outputs } : null));
    frame.outputs[join.id] = { branches: results, failureClass: failed };
    return { route: join.id, outputs: { branches: results, failureClass: failed }, refs: [], failure: failed };
  }
  async function eventWait(
    frame: Frame,
    node: Extract<WorkflowNode, { kind: 'event-wait' }>,
  ): Promise<{ route: string; outputs: Values; refs: string[]; failure: FailureClass | null }> {
    const ctx = context(frame, node.id),
      correlation = mergeFacts(frame.initial, frame.outputs)[node.correlationBinding];
    if (correlation === undefined) fail('wait-correlation');
    const savedWait = state.waits[ctx.executionKey],
      d = savedWait?.deadline ?? (await deadline(frame, node)),
      wait = savedWait ?? (await activities.openWorkflowWait({ context: ctx, event: node.event, correlation, deadline: d }));
    if (!wait.taskRef || !Number.isSafeInteger(wait.generation) || wait.generation < 1 || digest(wait.deadline) !== digest(d)) fail('wait-binding');
    const end = deadlineMs(d, io.now(), MODEL_BOUNDS['workflow.wait.maxDeadlineSeconds']);
    state.waits[ctx.executionKey] = wait;
    while (true) {
      safePoint();
      const observedVersion = queueVersion;
      const page = await activities.loadWorkflowInboxPage({
        identity: bundle.identity,
        taskRef: wait.taskRef,
        taskGeneration: wait.generation,
        afterRef: state.durableInboxCursorRef,
        max: MODEL_BOUNDS['workflow.inbox.maxBufferedEvents'],
      });
      if (page.receiptRefs.length > MODEL_BOUNDS['workflow.inbox.maxBufferedEvents'] || !page.cursorRef || !page.evidenceRef) fail('durable-inbox-page');
      let retained = true;
      for (const ref of page.receiptRefs)
        if (!state.pending.includes(ref) && !state.applied.includes(ref)) {
          if (state.pending.length < MODEL_BOUNDS['workflow.inbox.maxBufferedEvents']) state.pending.push(ref);
          else retained = false;
        }
      if (retained) state.durableInboxCursorRef = page.cursorRef;
      for (const receiptRef of [...new Set([...state.pending, ...page.receiptRefs])]) {
        const result = await activities.applyWorkflowEvent({ context: ctx, event: node.event, correlation, wait, receiptRef });
        if (result.receiptRef !== receiptRef || !result.evidenceRef) fail('event-application-evidence');
        if (result.disposition === 'unmatched') continue;
        state.pending = state.pending.filter((r) => r !== receiptRef);
        state.applied.push(receiptRef);
        if (state.applied.length > MODEL_BOUNDS['workflow.inbox.maxBufferedEvents']) state.applied.shift();
        if (result.taskRef !== wait.taskRef || result.generation !== wait.generation) fail('event-task-generation');
        if (result.disposition === 'late') return { route: 'late', outputs: {}, refs: [result.evidenceRef], failure: 'denied' };
        if (result.disposition === 'accepted') {
          // Domain consumption rechecks authority and deadline atomically. Equality is expired here too.
          if (io.now() >= end) return { route: 'late', outputs: {}, refs: [result.evidenceRef], failure: 'denied' };
          assertPayload(result.outputs);
          return { route: 'event', outputs: result.outputs, refs: [result.evidenceRef], failure: null };
        }
      }
      const remaining = end - io.now();
      if (remaining <= 0) return { route: 'timeout', outputs: {}, refs: [wait.taskRef, d.sourceRef, d.policyRef], failure: 'denied' };
      safePoint();
      if (!(await io.condition(() => rolloverRequested || io.shouldContinue() || queueVersion !== observedVersion, remaining)))
        return { route: 'timeout', outputs: {}, refs: [wait.taskRef, d.sourceRef, d.policyRef], failure: 'denied' };
    }
  }
  async function node(frame: Frame, n: WorkflowNode): Promise<NodeRecord> {
    const ctx = context(frame, n.id),
      saved = state.records[ctx.executionKey];
    if (saved) {
      frame.outputs[n.id] = saved.outputs;
      return saved;
    }
    let outcome: { route: string; outputs: Values; refs: string[]; failure: FailureClass | null } = { route: 'next', outputs: {}, refs: [], failure: null };
    let terminal: Disposition | null = null;
    let direct: string | null = null;
    switch (n.kind) {
      case 'start':
        break;
      case 'end':
        terminal = n.disposition;
        break;
      case 'sequence': {
        const after = route(frame.plan, n.id, 'next'),
          result = await sequence(frame, n.steps, after);
        terminal = result.terminal;
        break;
      }
      case 'action':
        outcome = await action(frame, n);
        break;
      case 'decision': {
        const facts = bind(n.facts, frame.initial, frame.outputs),
          result = await activities.evaluateWorkflowDecision({ context: ctx, decision: n.decision, facts });
        const pin = bundle.decisions.find((d) => digest(d.ref) === digest(n.decision));
        if (
          !pin ||
          digest(result.decisionRef) !== digest(n.decision) ||
          result.factsSha256 !== digest(facts) ||
          digest(result.evaluator) !== digest(pin.evaluator) ||
          digest(result.profile) !== digest(pin.profile) ||
          !result.decisionId ||
          !result.evidenceRef ||
          !Number.isFinite(Date.parse(result.evaluatedAt))
        )
          fail('decision-record-pin');
        assertPayload(result);
        outcome = { route: `outcome:${result.disposition}`, outputs: result.outputs, refs: [result.decisionId, result.evidenceRef, ...result.ruleTraceRefs], failure: null };
        break;
      }
      case 'exclusive-choice': {
        const facts = mergeFacts(frame.initial, frame.outputs),
          matches = n.branches.filter((b) => predicate(b.when, facts));
        if (matches.length > 1) throw new InterpreterFault('validation', 'workflow.choice-conflict');
        outcome.route = matches.length ? `branch:${matches[0]!.id}` : 'default';
        break;
      }
      case 'parallel':
        outcome = await parallel(frame, n);
        direct = outcome.route;
        break;
      case 'join': {
        const outputs = frame.outputs[n.id] ?? {},
          error = outputs.failureClass;
        outcome = { ...outcome, route: error ? 'error' : 'next', outputs, failure: typeof error === 'string' ? (error as FailureClass) : null };
        break;
      }
      case 'event-wait':
        outcome = await eventWait(frame, n);
        break;
      case 'timer': {
        const d = await deadline(frame, n);
        while (Date.parse(d.instant) > io.now()) {
          safePoint();
          await io.condition(() => rolloverRequested || io.shouldContinue(), Date.parse(d.instant) - io.now());
        }
        outcome = { ...outcome, route: 'expiry', refs: [d.sourceRef, d.policyRef] };
        break;
      }
      case 'repeat': {
        const key = frameKey(frame, n.id);
        let saved = state.repeats[key];
        if (saved) {
          checkFrame(frame, saved, n.id);
          if (!Number.isSafeInteger(saved.iteration) || saved.iteration < 0 || saved.iteration > n.maxIterations) fail('repeat-frame-iteration');
        } else
          saved = state.repeats[key] = {
            release: frame.plan.release.ref,
            path: frame.path,
            nodeId: n.id,
            deadline: await deadline(frame, n),
            iteration: 0,
            outputs: { ...frame.outputs },
            exited: false,
            terminal: null,
          };
        const repeatState = saved,
          d = repeatState.deadline,
          end = Date.parse(d.instant);
        frame.outputs = { ...repeatState.outputs };
        try {
          await io.withDeadline(Math.max(1, end - io.now()), async () => {
            for (; repeatState.iteration < n.maxIterations && io.now() < end; ) {
              safePoint();
              if (predicate(n.exitWhen, mergeFacts(frame.initial, frame.outputs))) {
                repeatState.exited = true;
                break;
              }
              const body: Frame = { ...frame, path: [...frame.path, `repeat:${n.id}:${repeatState.iteration}`], outputs: { ...frame.outputs } };
              const result = await walk(body, n.body, new Set([route(frame.plan, n.id, 'next'), route(frame.plan, n.id, 'exhausted')]));
              frame.outputs = { ...body.outputs };
              repeatState.outputs = { ...body.outputs };
              repeatState.iteration++;
              if (result.terminal !== null) {
                repeatState.terminal = result.terminal;
                break;
              }
              if (predicate(n.exitWhen, mergeFacts(frame.initial, frame.outputs))) {
                repeatState.exited = true;
                break;
              }
            }
          });
        } catch (error) {
          if (error instanceof RolloverRequested) throw error;
          if (io.cancelled(error) && io.now() < end) throw error;
          for (const a of [...state.started].filter((a) => a.context.path.some((p) => p.startsWith(`repeat:${n.id}:`)))) await reconcile(a, 'transient');
        }
        terminal = repeatState.terminal;
        outcome = { ...outcome, route: repeatState.exited ? 'next' : 'exhausted', refs: [d.sourceRef, d.policyRef] };
        break;
      }
      case 'subflow': {
        const initial = bind(n.inputs, frame.initial, frame.outputs),
          sub = await resolvePlan(n.model);
        if (frame.depth + 1 > MODEL_BOUNDS['workflow.subflow.maxDepth']) fail('subflow-depth');
        const key = frameKey(frame, n.id);
        let saved = state.subflows[key];
        if (saved) {
          checkFrame(frame, saved, n.id);
          if (!sameRelease(saved.model, n.model) || digest(saved.initial) !== digest(initial) || saved.ownership !== n.ownership) fail('subflow-frame-input');
        } else {
          const binding = await activities.prepareWorkflowSubflow({ context: ctx, model: n.model, inputs: initial, ownership: n.ownership });
          saved = state.subflows[key] = {
            release: frame.plan.release.ref,
            path: frame.path,
            nodeId: n.id,
            model: n.model,
            initial,
            ownership: n.ownership,
            binding,
            childWorkflowId: n.ownership === 'child-workflow' ? `rice-flow-subflow:${digest([ctx.executionKey, n.model, binding.identity, binding.initialFactsRef])}` : null,
            childStartRequested: false,
            childStarted: false,
            firstExecutionRunId: null,
            completion: null,
          };
        }
        const subflowState = saved,
          binding = subflowState.binding;
        if (
          !binding.evidenceRef ||
          !binding.initialFactsRef ||
          binding.identity.caseId !== bundle.identity.caseId ||
          binding.identity.environment !== bundle.identity.environment ||
          binding.identity.tenantId !== bundle.identity.tenantId ||
          binding.identity.generation !== bundle.identity.generation
        )
          fail('subflow-ownership');
        if (n.ownership === 'inline') {
          const nested: Frame = { plan: sub, path: [...frame.path, `subflow:${n.id}`], initial, inputEvidenceRef: binding.initialFactsRef, outputs: {}, depth: frame.depth + 1 };
          const result = await walk(nested, sub.release.model.start, new Set());
          outcome = { ...outcome, route: result.terminal === 'successful' ? 'result' : 'error', outputs: { disposition: result.terminal ?? 'held' } };
        } else {
          const childInput = { identity: binding.identity, release: n.model, initialFactsRef: binding.initialFactsRef, depth: frame.depth + 1 },
            workflowId = subflowState.childWorkflowId!;
          if (!io.startChild) fail('official-child-continuation-installation-unavailable');
          if (!subflowState.childStarted) {
            subflowState.childStartRequested = true;
            const started = await limited(() => io.startChild!(childInput, workflowId));
            if (started.workflowId !== workflowId || !started.firstExecutionRunId) fail('official-child-start-binding');
            subflowState.firstExecutionRunId = started.firstExecutionRunId;
            subflowState.childStarted = true;
          }
          if (!subflowState.firstExecutionRunId) fail('original-child-run-required');
          while (!subflowState.completion) {
            safePoint();
            const observedVersion = queueVersion;
            const observed = await activities.readWorkflowSubflowCompletion({
              context: ctx,
              childWorkflowId: workflowId,
              firstExecutionRunId: subflowState.firstExecutionRunId,
              input: childInput,
            });
            if (observed.childWorkflowId !== workflowId || observed.firstExecutionRunId !== subflowState.firstExecutionRunId || !observed.evidenceRef)
              fail('child-original-completion-binding');
            if (observed.completion) {
              if (!observed.completion.operationRef || !observed.completion.evidenceRef) fail('child-domain-completion-evidence');
              subflowState.completion = observed.completion;
              break;
            }
            safePoint();
            await io.condition(() => rolloverRequested || io.shouldContinue() || queueVersion !== observedVersion, MODEL_BOUNDS['workflow.wait.maxDeadlineSeconds'] * 1000);
          }
          const child = subflowState.completion;
          outcome = {
            ...outcome,
            route: child.disposition === 'successful' ? 'result' : 'error',
            outputs: { disposition: child.disposition },
            refs: [child.operationRef, child.evidenceRef, ...child.unresolvedRefs],
          };
        }
        break;
      }
      case 'error-scope': {
        const children = io.scope(() => sequence(frame, n.contains, route(frame.plan, n.id, 'next'), new Set(n.handles)));
        try {
          const result = await children.run();
          terminal = result.terminal;
          outcome.route = 'next';
        } catch (error) {
          if (error instanceof RolloverRequested) throw error;
          const type = failure(error, io);
          if (!n.handles.includes(type)) throw error;
          outcome = { ...outcome, route: type === 'cancelled' ? 'cancel' : 'error', failure: type };
          if (type === 'cancelled') {
            const cleanup = await io.nonCancellable(() => walk(frame, route(frame.plan, n.id, 'cancel'), new Set()));
            terminal = cleanup.terminal;
          }
        }
        break;
      }
      case 'compensation-scope':
        outcome = await compensate(frame, n);
        break;
    }
    frame.outputs[n.id] = outcome.outputs;
    let target: string | null = null;
    if (terminal === null) {
      if (direct !== null) target = direct;
      else {
        const [kind, qualifier] = outcome.route.split(':');
        const available = frame.plan.routes.get(n.id) ?? [];
        const selected = available.some((e) => e.kind === kind) ? kind : outcome.failure && available.some((e) => e.kind === 'error') ? 'error' : kind;
        target = route(frame.plan, n.id, selected!, qualifier);
      }
    }
    const record: NodeRecord = {
      executionKey: ctx.executionKey,
      nodeId: n.id,
      route: outcome.route,
      outputs: outcome.outputs,
      evidenceRefs: outcome.refs,
      failure: outcome.failure,
      terminal,
      target,
    };
    const receipt = await io.nonCancellable(() => activities.recordWorkflowNode({ context: ctx, record }));
    if (!receipt.evidenceRef) fail('node-record-evidence');
    state.records[ctx.executionKey] = record;
    state.traceRefs.push(receipt.evidenceRef);
    if (utf8Bytes(JSON.stringify(state.records)) > archiveLimit('checkpoint')) fail('node-state-archive-bound');
    return record;
  }
  async function walk(frame: Frame, start: string, stops: Set<string>, capture?: ReadonlySet<FailureClass>): Promise<WalkResult> {
    const stopIds = [...stops].sort(),
      captureIds = [...(capture ?? [])].sort(),
      key = `wf-walk:${digest([frame.plan.release.ref, frame.path, start, stopIds, captureIds])}`;
    let saved = state.walks[key];
    if (saved) {
      if (
        !sameRelease(saved.release, frame.plan.release.ref) ||
        digest(saved.path) !== digest(frame.path) ||
        saved.start !== start ||
        digest(saved.stops) !== digest(stopIds) ||
        digest(saved.capture) !== digest(captureIds) ||
        digest(saved.initial) !== digest(frame.initial) ||
        saved.inputEvidenceRef !== frame.inputEvidenceRef ||
        saved.depth !== frame.depth
      )
        fail('walk-frame-pin');
      frame.outputs = { ...saved.outputs };
      if (saved.result) return saved.result;
    } else
      saved = state.walks[key] = {
        release: frame.plan.release.ref,
        path: frame.path,
        initial: frame.initial,
        inputEvidenceRef: frame.inputEvidenceRef,
        depth: frame.depth,
        start,
        stops: stopIds,
        capture: captureIds,
        cursor: start,
        visited: [],
        outputs: { ...frame.outputs },
        result: null,
      };
    const walkState = saved;
    while (!stops.has(walkState.cursor)) {
      safePoint();
      if (walkState.visited.includes(walkState.cursor)) fail('unexpected-route-cycle');
      const n = frame.plan.nodes.get(walkState.cursor);
      if (!n) fail('semantic-node-unavailable');
      try {
        const result = await node(frame, n);
        walkState.outputs = { ...frame.outputs };
        if (result.failure && capture?.has(result.failure)) throw new InterpreterFault(result.failure, 'workflow.contained-operation-failure');
        walkState.visited.push(walkState.cursor);
        if (result.terminal !== null) {
          walkState.result = { terminal: result.terminal, boundary: null };
          return walkState.result;
        }
        if (result.target === null) fail('nonterminal-route');
        walkState.cursor = result.target;
      } catch (error) {
        walkState.outputs = { ...frame.outputs };
        throw error;
      }
    }
    walkState.result = { terminal: null, boundary: walkState.cursor };
    return walkState.result;
  }
  function checkpoint(): Checkpoint {
    const body: Omit<Checkpoint, 'digest'> = {
      version: 'rice-flow-workflow-checkpoint-v1',
      identity: bundle.identity,
      release: bundle.root,
      dependencyDigest,
      cursor: state.cursor,
      records: state.records,
      outputs: state.outputs,
      started: state.started,
      compensations: state.compensations,
      pendingReceiptRefs: state.pending,
      appliedReceiptRefs: state.applied,
      traceRefs: state.traceRefs,
      durableInboxCursorRef: state.durableInboxCursorRef,
      waits: state.waits,
      frames: {
        version: 'rice-flow-workflow-continuation-frames-v1',
        walks: state.walks,
        parallels: state.parallels,
        repeats: state.repeats,
        subflows: state.subflows,
        deadlines: state.deadlines,
      },
    };
    const result = { ...body, digest: checkpointDigest(body) };
    if (utf8Bytes(JSON.stringify(result)) > archiveLimit('checkpoint')) fail('checkpoint-archive-bound');
    return result;
  }
  async function finish(requested: Disposition): Promise<Completion> {
    return io.nonCancellable(async () => {
      for (const a of [...state.started].filter((a) => a.effect === 'unknown')) await reconcile(a, 'unknown-effect');
      const outstandingWaitRefs = Object.entries(state.waits)
          .filter(([key]) => !state.records[key])
          .map(([, wait]) => wait.taskRef),
        pendingChildren = Object.values(state.subflows).filter((s) => s.childStartRequested && !s.completion),
        childWorkflowIds = pendingChildren.map((s) => s.childWorkflowId!),
        childExecutionRefs = pendingChildren.map((s) => ({ workflowId: s.childWorkflowId!, firstExecutionRunId: s.firstExecutionRunId }));
      const result = await activities.finalizeWorkflow({
        identity: bundle.identity,
        release: bundle.root,
        requested,
        startedActionIds: state.started.map((a) => a.logicalActionId),
        compensationRefs: state.compensations.map((c) => c.obligationRef),
        traceRefs: state.traceRefs,
        outstandingWaitRefs,
        childWorkflowIds,
        childExecutionRefs,
      });
      if (
        !result.operationRef ||
        !result.evidenceRef ||
        (result.disposition === 'successful' && (result.unresolvedRefs.length || state.started.some((a) => a.effect === 'unknown')))
      )
        fail('domain-completion-obligations');
      return result;
    });
  }
  return {
    receive(receiptRef) {
      if (typeof receiptRef !== 'string' || receiptRef.length < 1 || receiptRef.length > 256) return 'durable-inbox-required';
      if (state.pending.includes(receiptRef) || state.applied.includes(receiptRef)) return 'duplicate';
      // A full bounded buffer cannot retain the reference, but the waiter must still wake to page the durable domain inbox.
      if (state.pending.length >= MODEL_BOUNDS['workflow.inbox.maxBufferedEvents']) {
        if (io.wakeOnFullInbox) queueVersion++;
        return 'durable-inbox-required';
      }
      state.pending.push(receiptRef);
      queueVersion++;
      return 'queued';
    },
    snapshot: () => ({
      cursor: state.cursor,
      pending: state.pending.length,
      started: state.started.map((a) => a.logicalActionId),
      compensationRefs: state.compensations.map((c) => c.obligationRef),
    }),
    async run() {
      const frame: Frame = { plan: root, path: [], initial: bundle.initial, inputEvidenceRef: bundle.inputEvidenceRef, outputs: state.outputs, depth: input.depth ?? 0 };
      try {
        for (const declaration of root.release.model.inputs) {
          const value = frame.initial[declaration.name];
          if (value === undefined) {
            if (declaration.required) fail('required-initial-fact');
            continue;
          }
          validateValue(declaration.type, value, declaration.nullable, declaration.values);
        }
        while (true) {
          safePoint();
          const n = root.nodes.get(state.cursor);
          if (!n) fail('semantic-node-unavailable');
          const result = await node(frame, n);
          state.outputs = frame.outputs;
          if (result.terminal !== null) return finish(result.terminal);
          if (result.target === null) fail('nonterminal-route');
          state.cursor = result.target;
          if (io.shouldContinue() && limited.active() === 0) return io.continue({ ...input, checkpoint: checkpoint() }, checkpoint);
        }
      } catch (error) {
        if (error instanceof RolloverRequested) {
          state.outputs = frame.outputs;
          if (limited.active() !== 0) fail('continuation-activities-not-drained');
          return io.continue({ ...input, checkpoint: checkpoint() }, checkpoint);
        }
        if (io.continuing(error)) throw error;
        if (io.cancelled(error) && io.cancelChild)
          for (const child of Object.values(state.subflows).filter((s) => s.childStartRequested && !s.completion))
            await io.nonCancellable(() => io.cancelChild!(child.childWorkflowId!));
        const type = failure(error, io);
        for (const a of [...state.started]) await reconcile(a, type);
        return finish(type === 'cancelled' ? 'cancelled' : 'held');
      }
    },
  };
}

export async function runWorkflowInterpreter(input: WorkflowExecutionInput, io: InterpreterIO): Promise<Completion> {
  const loaded = await io.activities.loadWorkflowExecution(input);
  const bundle = await hydrateExecutionBundle(loaded, input.identity, io.activities.readWorkflowArchiveChunk);
  if (input.checkpointRef) {
    const checkpoint = await readArchivedJson<Checkpoint>(input.checkpointRef, input.identity, 'checkpoint', (descriptor, index) =>
      io.activities.readWorkflowArchiveChunk({ descriptor, index }),
    );
    input = { ...input, checkpoint };
  }
  return createInterpreter(input, compileExecution(bundle), io).run();
}
