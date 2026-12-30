// The process instance workflow (ADR 0001 sections 4 to 7, plan contract C8) over the token engine of
// `rice-flow-bpmn-runtime`. One loop owns all state: handlers validate against engine state and enqueue engine events,
// the loop runs `step` and turns its commands into Temporal calls whose results come back as events. Portable: official
// workflow APIs, the portable engine package and type-only imports.

import type { BpmnIr } from '@moabualruz/rice-flow-bpmn';
import type {
  ChildRequest,
  EngineCommand,
  EngineEvent,
  EngineState,
  ExpressionEvaluator,
  JobRequest,
  JsonObject,
  ModificationPlan,
  ProjectionRecord,
} from '@moabualruz/rice-flow-bpmn-runtime';
import {
  adHocProblems,
  canDeliver,
  DEDUPE_WINDOW,
  EngineFault,
  elementInstances,
  initialState,
  KEY_REQUEST_COUNT,
  migrationProblems,
  modificationProblems,
  step,
  tokens,
  visibleVariables,
} from '@moabualruz/rice-flow-bpmn-runtime';
import {
  type ActivityOptions,
  ApplicationFailure,
  allHandlersFinished,
  CancellationScope,
  CancelledFailure,
  ContinueAsNew,
  condition,
  getExternalWorkflowHandle,
  isCancellation,
  makeContinueAsNewFunc,
  ParentClosePolicy,
  patched,
  proxyActivities,
  proxyLocalActivities,
  setHandler,
  sleep,
  startChild,
  workflowInfo,
} from '@temporalio/workflow';
import {
  type BpmnInstanceActivities,
  type ContextSubscription,
  DEFAULT_TENANT,
  type DecisionActivityResult,
  type JobOutcome,
  type NativeJobInput,
  type ProjectionContext,
} from '../activities.js';
import {
  activateElements,
  assignBusinessId,
  assignUserTask,
  BPMN_PATCH_IDS,
  broadcastSignal,
  type CarriedState,
  cancel,
  childFinished,
  commandLogQuery,
  completeUserTask,
  deliverMessage,
  elementInstancesQuery,
  migrate,
  modify,
  type OpenChild,
  PROCESS_INSTANCE_WORKFLOW,
  type ProcessInstanceInput,
  type ProcessInstanceResult,
  processInstanceWorkflowId,
  resolveIncident,
  resume,
  setClock,
  setVariables,
  stateQuery,
  suspend,
  tokensQuery,
  type UpdateAck,
  unassignUserTask,
  updateUserTask,
  variablesQuery,
} from '../definitions.js';
import { type JuelBeanRegistry, resolveJuelBeans, withJuelResolver } from '../languages.js';
import { createWindow } from './window.js';

/**
 * Continue-as-new thresholds. The defaults are the `bpmn.execution.*` bounds of the `rice-flow-standard-v1` profile
 * (`packages/model/profile/rice-flow-standard-v1.json`); the run continues as new at the first one reached or when
 * Temporal sets `continueAsNewSuggested`. Input deduplication is the engine's (its window travels in engine state).
 */
export interface BpmnWorkflowLimits {
  /** Updates per run (`continueAsNewAtUpdates`, 1,500; Temporal allows 2,000). */
  readonly maxUpdatesPerRun?: number;
  /** Signals per run (`continueAsNewAtSignals`, 8,000; Temporal allows 10,000). */
  readonly maxSignalsPerRun?: number;
  /** History events per run (`continueAsNewAtHistoryEvents`, 10,240; Temporal's hard limit is 51,200). */
  readonly maxHistoryEventsPerRun?: number;
  /** History bytes per run (`continueAsNewAtHistoryBytes`, 10 MiB; Temporal's hard limit is 50 MB). */
  readonly maxHistoryBytesPerRun?: number;
  /** Engine steps per run; no profile bound, unbounded by default. Tests lower it to reach continue-as-new quickly. */
  readonly maxStepsPerRun?: number;
}

export interface BpmnWorkflowOptions {
  /** The FEEL evaluator, pinned per worker build; the IR names the evaluator identity it was compiled for. */
  readonly feel: ExpressionEvaluator;
  /** Worker-configured deployment/process JUEL beans (`JuelHostObject`s); `execution` stays the default when unmatched. */
  readonly juel?: JuelBeanRegistry;
  readonly limits?: BpmnWorkflowLimits;
  /** Task queue of the job broker's `rf.job` activity (default: the workflow's own task queue). */
  readonly jobTaskQueue?: string;
  /** Upper bound on one brokered or native activity, including queue time and Temporal retries (default 365 days). */
  readonly jobTimeout?: ActivityOptions['scheduleToCloseTimeout'];
  /** Set the `Rf*` search attributes on child instances; they must be registered in the namespace (default true). */
  readonly searchAttributes?: boolean;
  /** Keep every engine command of the run for the `commandLog` query: conformance tests only, never production. */
  readonly commandLog?: boolean;
  /**
   * Move a pinned instance to the deployment's target version when it continues as new while
   * `workflowInfo().targetWorkerDeploymentVersionChanged` is true, so long instances drain old builds (default: true).
   */
  readonly upgradeOnContinueAsNew?: boolean;
}

type Deferred = { resolve: (ack: UpdateAck) => void; reject: (error: unknown) => void };
interface QueueItem {
  readonly event?: EngineEvent;
  readonly local?: () => Error | undefined;
  readonly inputId?: string;
  readonly deferred?: Deferred;
  /** Set on a migrate event: the definition the instance continues on once the engine accepted the plan. */
  readonly definition?: { readonly definitionKey: string; readonly irSha256: string; readonly processDefinitionVersion: number };
}

/**
 * Temporal takes no more commands from a workflow with 2,000 open activities or 2,000 open children. The jobs, the children and
 * the short calls of one instance stay below that together; what is above waits until an earlier one ends.
 */
const MAX_OPEN_JOBS = 1_500;
const MAX_OPEN_CHILDREN = 1_500;
const MAX_OPEN_CALLS = 300;

/**
 * Inputs applied before their records are saved. The save is a local activity: while one runs, Temporal extends the workflow task,
 * which must otherwise end within 10 seconds. A step costs more the larger the instance is.
 */
const MAX_STEPS_PER_FLUSH = 100;

/** Keys one step may use. A process in a circle without a wait would otherwise ask for more without end. */
const MAX_REFILL = 2 ** 18;

const SUSPENDED_HELD = new Set<EngineEvent['type']>([
  'jobCompleted',
  'jobFailed',
  'jobError',
  'timerFired',
  'message',
  'signal',
  'childCompleted',
  'childFailed',
  'decisionEvaluated',
  'userTaskCompleted',
]);

const finishedFailure = () => ApplicationFailure.nonRetryable('the process instance has finished', 'ProcessInstanceFinished');

function childTerminationProblem(engine: EngineState, plan: ModificationPlan): string | undefined {
  if ((plan.activate?.length ?? 0) > 0 || (plan.move?.length ?? 0) > 0 || (plan.terminate?.length ?? 0) === 0) return undefined;
  const instances = Object.values(engine.instances);
  const terminated = new Set<string>();
  for (const t of plan.terminate ?? []) {
    if ('elementInstanceKey' in t) terminated.add(t.elementInstanceKey);
    else {
      for (const i of instances) {
        if (i.status === 'terminating' || i.elementId !== t.elementId || i.role === 'process') continue;
        const parent = i.parentKey === null ? undefined : engine.instances[i.parentKey];
        if (!(parent?.role === 'body' && parent.elementId === t.elementId)) terminated.add(i.key);
      }
    }
  }
  const gone = new Set(terminated);
  for (const inst of instances) {
    for (let k: string | null = inst.parentKey; k !== null; k = engine.instances[k]?.parentKey ?? null) {
      if (gone.has(k)) {
        gone.add(inst.key);
        break;
      }
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const inst of instances) {
      if (gone.has(inst.key) || inst.status === 'terminating' || inst.role === 'process') continue;
      const hadChild = instances.some((c) => c.parentKey === inst.key && c.status !== 'terminating');
      const hasLiveChild = instances.some((c) => c.parentKey === inst.key && c.status !== 'terminating' && !gone.has(c.key));
      const hasJoins = inst.joins && Object.values(inst.joins).some((flows) => Object.values(flows).some((n) => n > 0));
      if (hadChild && !hasLiveChild && !hasJoins) {
        gone.add(inst.key);
        changed = true;
      }
    }
  }
  const remaining = instances.some((i) => i.role !== 'process' && i.status !== 'terminating' && !gone.has(i.key));
  const proc = engine.instances[engine.processInstanceKey];
  const procHasJoins = proc?.joins && Object.values(proc.joins).some((flows) => Object.values(flows).some((n) => n > 0));
  if (!remaining && !procHasJoins) return 'cannot terminate the last active element of a child process instance; terminate the call activity instead';
  return undefined;
}

function modifyProblems(ir: BpmnIr, engine: EngineState, plan: ModificationPlan, isChild: boolean): string[] {
  const problems = modificationProblems(ir, engine, plan);
  if (problems.length > 0 || !isChild) return problems;
  const childProblem = childTerminationProblem(engine, plan);
  return childProblem ? [childProblem] : [];
}

export function createBpmnProcessInstance(options: BpmnWorkflowOptions): (input: ProcessInstanceInput) => Promise<ProcessInstanceResult> {
  const limits = {
    maxUpdatesPerRun: options.limits?.maxUpdatesPerRun ?? 1_500,
    maxSignalsPerRun: options.limits?.maxSignalsPerRun ?? 8_000,
    maxHistoryEventsPerRun: options.limits?.maxHistoryEventsPerRun ?? 10_240,
    maxHistoryBytesPerRun: options.limits?.maxHistoryBytesPerRun ?? 10 * 1024 * 1024,
    maxStepsPerRun: options.limits?.maxStepsPerRun ?? Number.POSITIVE_INFINITY,
  };

  async function bpmnProcessInstance(input: ProcessInstanceInput): Promise<ProcessInstanceResult> {
    const setSearchAttributes = input.searchAttributes ?? options.searchAttributes ?? true;
    const upgradeOnContinueAsNew = options.upgradeOnContinueAsNew ?? true;
    const info = workflowInfo();
    const workflowId = info.workflowId;
    const processInstanceKey = input.keyBlock.start;
    const tenantId = input.tenantId ?? DEFAULT_TENANT;
    const rootProcessInstanceKey = input.parent?.rootProcessInstanceKey ?? processInstanceKey;
    let businessId = input.resumed?.businessId !== undefined ? input.resumed.businessId : (input.businessId ?? null);
    const short = proxyActivities<BpmnInstanceActivities>({ startToCloseTimeout: '1 minute' });
    const jobTimeout = options.jobTimeout ?? '365 days';
    const jobTimeouts = { scheduleToCloseTimeout: jobTimeout, startToCloseTimeout: jobTimeout };
    const jobs = proxyActivities<BpmnInstanceActivities>({
      taskQueue: options.jobTaskQueue ?? info.taskQueue,
      ...jobTimeouts,
      retry: { maximumAttempts: 1 },
    });
    const local = proxyLocalActivities<BpmnInstanceActivities>({ startToCloseTimeout: '30 seconds' });

    const carried = input.resumed;
    let engine: EngineState = carried?.engine ?? initialState();
    const runs = (carried?.runs ?? 0) + 1;
    const openJobs = new Map((carried?.jobs ?? []).map((j) => [j.jobKey, j]));
    const failures = new Map(Object.entries(carried?.failures ?? {}));
    const children = new Map<string, OpenChild>((carried?.children ?? []).map((c) => [c.request.childKey, c]));
    // As a whole: null in the carried clock means that it was set back to real time.
    const clock = carried?.clock ?? input.clock;
    let clockRevision = clock?.revision;
    const clockState = () => ({ offsetMs: clockOffsetMs, pinnedAtMs, ...(clockRevision !== undefined ? { revision: clockRevision } : {}) });
    let clockOffsetMs = clock?.offsetMs ?? 0;
    let pinnedAtMs: number | null = clock?.pinnedAtMs ?? null;
    const nowMs = () => (pinnedAtMs !== null ? pinnedAtMs : Date.now() + clockOffsetMs);

    const queue: QueueItem[] = [];
    const inFlight = new Map<string, Promise<UpdateAck>>();
    const scopes = new Map<string, CancellationScope>();
    const records: ProjectionRecord[] = [];
    const opened: ContextSubscription[] = [];
    const closed: string[] = [];
    let waiting: QueueItem[] = [];
    let shortOps = 0;
    let steps = 0;
    /** The size of the last refill for the step that waits for keys; the next one doubles, so a wide step ends up with enough. */
    let refill = 0;
    let updates = 0;
    let signals = 0;
    let cancelRequested = false;
    let finished: ProcessInstanceResult | undefined;
    /** A failure of an effect the engine has no event for; the loop rethrows it so it is never silently lost. */
    let fatal: unknown;
    let definition = { definitionKey: input.definitionKey, irSha256: input.irSha256, processDefinitionVersion: input.processDefinitionVersion };
    let rebase = false;
    // Handlers register before the first await, so a query or update never meets a run without them.
    let ir: BpmnIr | undefined;
    let cachedDefKey: string | undefined;
    let cachedProcessId: string | undefined;
    let cachedEvaluator: ExpressionEvaluator = options.feel;
    const evaluator = (): ExpressionEvaluator => {
      if (!options.juel) return options.feel;
      const bpmnProcessId = ir?.bpmnProcessId;
      if (cachedDefKey === definition.definitionKey && cachedProcessId === bpmnProcessId) return cachedEvaluator;
      cachedDefKey = definition.definitionKey;
      cachedProcessId = bpmnProcessId;
      const resolver = resolveJuelBeans(options.juel, { definitionKey: definition.definitionKey, bpmnProcessId, tenantId });
      cachedEvaluator = resolver ? withJuelResolver(options.feel, resolver) : options.feel;
      return cachedEvaluator;
    };
    const waitingStart: { readonly inputId: string; readonly deferred: Deferred }[] = [];

    const seen = (inputId: string) => engine.dedupe.includes(inputId);
    const rememberDedupe = (inputId: string) => {
      if (!engine.dedupe.includes(inputId)) engine.dedupe.push(inputId);
      if (engine.dedupe.length > DEDUPE_WINDOW) engine.dedupe.splice(0, engine.dedupe.length - DEDUPE_WINDOW);
    };
    const enqueue = (event: EngineEvent) => queue.push({ event, inputId: event.inputId });
    const replay = (inputId: string): Promise<UpdateAck> | undefined =>
      inFlight.get(inputId) ?? (seen(inputId) ? Promise.resolve({ accepted: true, sequence: engine.sequence }) : undefined);
    const submit = (event: EngineEvent & { readonly inputId: string }, extra: Pick<QueueItem, 'definition'> = {}): Promise<UpdateAck> => {
      updates++;
      const prior = replay(event.inputId);
      if (prior) return prior;
      // An async handler (migrate) can resume after the instance finished; the loop no longer drains the queue then.
      if (finished) return Promise.reject(finishedFailure());
      const promise = new Promise<UpdateAck>((resolve, reject) => queue.push({ event, inputId: event.inputId, deferred: { resolve, reject }, ...extra }));
      inFlight.set(event.inputId, promise);
      return promise;
    };
    const submitLocal = (inputId: string, localFn: () => Error | undefined): Promise<UpdateAck> => {
      updates++;
      const prior = replay(inputId);
      if (prior) return prior;
      if (finished) return Promise.reject(finishedFailure());
      const promise = new Promise<UpdateAck>((resolve, reject) => queue.push({ local: localFn, inputId, deferred: { resolve, reject } }));
      inFlight.set(inputId, promise);
      return promise;
    };
    const refuseWhenFinished = () => {
      if (finished) throw finishedFailure();
    };
    const known = (inputId: string) => seen(inputId) || inFlight.has(inputId);
    const track = <T>(promise: Promise<T>): Promise<T> => {
      shortOps++;
      return promise.finally(() => {
        shortOps--;
      });
    };
    const inThisScope = () => {
      const scope = CancellationScope.current();
      return <T>(call: () => Promise<T>) => scope.run(call);
    };
    const jobSlots = createWindow(MAX_OPEN_JOBS, inThisScope);
    const childSlots = createWindow(MAX_OPEN_CHILDREN, inThisScope);
    const callSlots = createWindow(MAX_OPEN_CALLS, inThisScope);
    /** What a call answers whose turn came after its job, child or instance ended. */
    const tooLate = (): Promise<never> => Promise.reject(new CancelledFailure('ended while it waited'));
    const fail = (error: unknown) => {
      fatal ??= error;
    };

    // Update-with-start of a message start event: the message is the start. Its variables join the start event, and the
    // update is acknowledged with the start event's step.
    const startMessages: { readonly inputId: string; readonly variables: JsonObject; readonly deferred: Deferred; readonly promise: Promise<UpdateAck> }[] = [];
    const awaitingStart = () => !carried && engine.status === 'new' && input.startEvent !== undefined;
    setHandler(
      deliverMessage,
      (u) => {
        if (!awaitingStart()) return submit({ type: 'message', inputId: u.inputId, subscriptionId: u.subscriptionId, messageKey: u.messageKey, variables: u.variables });
        updates++;
        const existing = startMessages.find((m) => m.inputId === u.inputId);
        if (existing) return existing.promise;
        let deferred!: Deferred;
        const promise = new Promise<UpdateAck>((resolve, reject) => {
          deferred = { resolve, reject };
        });
        inFlight.set(u.inputId, promise);
        startMessages.push({ inputId: u.inputId, variables: u.variables, deferred, promise });
        return promise;
      },
      {
        validator: (u) => {
          refuseWhenFinished();
          if (!awaitingStart() && !known(u.inputId) && !canDeliver(engine, u.subscriptionId))
            throw ApplicationFailure.nonRetryable(`subscription ${u.subscriptionId} is not open`, 'SubscriptionClosed');
        },
      },
    );
    const checkUserTask = (key: string, allowOverride = true) => {
      const instanceKey = engine.userTasks[key];
      if (instanceKey === undefined) throw ApplicationFailure.nonRetryable(`user task ${key} is not open`, 'UserTaskNotOpen');
      const assignee = engine.instances[instanceKey]?.attrs?.assignee;
      if (!allowOverride && assignee !== undefined && assignee !== null) throw ApplicationFailure.nonRetryable(`user task ${key} is already assigned`, 'UserTaskAlreadyAssigned');
    };
    setHandler(completeUserTask, (u) => submit({ type: 'userTaskCompleted', inputId: u.inputId, userTaskKey: u.userTaskKey, variables: u.variables }), {
      validator: (u) => {
        refuseWhenFinished();
        if (!known(u.inputId)) checkUserTask(u.userTaskKey);
      },
    });
    setHandler(setVariables, (u) => submit({ type: 'setVariables', inputId: u.inputId, scopeKey: u.scopeKey, variables: u.variables, ...(u.local ? { local: true } : {}) }), {
      validator: (u) => {
        refuseWhenFinished();
        if (!known(u.inputId) && engine.instances[u.scopeKey] === undefined)
          throw ApplicationFailure.nonRetryable(`scope ${u.scopeKey} is not an active element instance`, 'ScopeNotActive');
      },
    });
    setHandler(modify, (u) => submit({ type: 'modify', inputId: u.inputId, plan: u.plan }), {
      validator: (u) => {
        refuseWhenFinished();
        if (!awaitingStart() && !known(u.inputId) && ir) {
          const problems = modifyProblems(ir, engine, u.plan, input.parent !== undefined);
          if (problems.length > 0) throw ApplicationFailure.nonRetryable(`modification refused: ${problems.join('; ')}`, 'ModificationRefused', problems);
        }
      },
    });
    setHandler(
      migrate,
      async (u) => {
        const prior = replay(u.inputId);
        if (prior) return prior;
        const target = await track(short['rf.loadDefinition']({ definitionKey: u.targetDefinitionKey, irSha256: u.targetIrSha256 }));
        if (target.sha256 !== u.targetIrSha256 || u.plan.targetIrSha256 !== u.targetIrSha256)
          throw ApplicationFailure.nonRetryable(`IR hash mismatch for ${u.targetDefinitionKey}`, 'IrHashMismatch');
        return submit(
          { type: 'migrate', inputId: u.inputId, plan: u.plan, target },
          { definition: { definitionKey: u.targetDefinitionKey, irSha256: u.targetIrSha256, processDefinitionVersion: u.targetProcessDefinitionVersion } },
        );
      },
      { validator: (_u) => refuseWhenFinished() },
    );
    setHandler(resolveIncident, (u) => submit({ type: 'resolveIncident', inputId: u.inputId, incidentKey: u.incidentKey }), {
      validator: (u) => {
        refuseWhenFinished();
        if (!known(u.inputId) && engine.incidents[u.incidentKey] === undefined) throw ApplicationFailure.nonRetryable(`incident ${u.incidentKey} is not open`, 'IncidentNotOpen');
      },
    });
    setHandler(
      activateElements,
      (u) =>
        submit({
          type: 'activateElements',
          inputId: u.inputId,
          elementInstanceKey: u.elementInstanceKey,
          elements: u.elements,
          ...(u.variables !== undefined ? { variables: u.variables } : {}),
          ...(u.cancelRemainingInstances !== undefined ? { cancelRemainingInstances: u.cancelRemainingInstances } : {}),
        }),
      {
        validator: (u) => {
          refuseWhenFinished();
          if (!awaitingStart() && !known(u.inputId) && ir) {
            const problems = adHocProblems(ir, engine, u.elementInstanceKey, u.elements, false, u.cancelRemainingInstances === true);
            if (problems.length > 0) throw ApplicationFailure.nonRetryable(`activateElements refused: ${problems.join('; ')}`, 'AdHocSelectionRefused', problems);
          }
        },
      },
    );
    setHandler(suspend, (u) => submit({ type: 'suspend', inputId: u.inputId }), {
      validator: (u) => {
        refuseWhenFinished();
        if (!known(u.inputId) && engine.suspended) throw ApplicationFailure.nonRetryable('the process instance is already suspended', 'AlreadySuspended');
      },
    });
    setHandler(resume, (u) => submit({ type: 'resume', inputId: u.inputId }), {
      validator: (u) => {
        refuseWhenFinished();
        if (!known(u.inputId) && !engine.suspended) throw ApplicationFailure.nonRetryable('the process instance is not suspended', 'NotSuspended');
      },
    });
    setHandler(
      assignBusinessId,
      (u) =>
        submitLocal(u.inputId, () => {
          if (businessId !== null) return ApplicationFailure.nonRetryable('business id already assigned', 'BusinessIdAlreadyAssigned');
          businessId = u.businessId;
          engine.sequence += 1;
          records.push({ processInstanceKey, sequence: engine.sequence, valueType: 'processInstance', intent: 'updated', key: processInstanceKey, value: { businessId } });
          return undefined;
        }),
      {
        validator: (u) => {
          refuseWhenFinished();
          if (!known(u.inputId) && businessId !== null) throw ApplicationFailure.nonRetryable('business id already assigned', 'BusinessIdAlreadyAssigned');
        },
      },
    );
    setHandler(
      assignUserTask,
      (u) =>
        submit({
          type: 'assignUserTask',
          inputId: u.inputId,
          userTaskKey: u.userTaskKey,
          assignee: u.assignee,
          ...(u.allowOverride !== undefined ? { allowOverride: u.allowOverride } : {}),
        }),
      {
        validator: (u) => {
          refuseWhenFinished();
          if (!known(u.inputId)) checkUserTask(u.userTaskKey, u.allowOverride);
        },
      },
    );
    setHandler(unassignUserTask, (u) => submit({ type: 'unassignUserTask', inputId: u.inputId, userTaskKey: u.userTaskKey }), {
      validator: (u) => {
        refuseWhenFinished();
        if (!known(u.inputId)) checkUserTask(u.userTaskKey);
      },
    });
    setHandler(
      updateUserTask,
      (u) => submit({ type: 'updateUserTask', inputId: u.inputId, userTaskKey: u.userTaskKey, ...(u.changeset !== undefined ? { changeset: u.changeset } : {}) }),
      {
        validator: (u) => {
          refuseWhenFinished();
          if (!known(u.inputId)) checkUserTask(u.userTaskKey);
        },
      },
    );
    setHandler(
      setClock,
      (u) =>
        submitLocal(u.inputId, () => {
          // Histories without revisions retain the original update and timer behavior.
          if (u.revision !== undefined) {
            if (clockRevision !== undefined && u.revision <= clockRevision) return undefined;
            clockRevision = u.revision;
          }
          if (u.pinnedAtMs !== undefined) pinnedAtMs = u.pinnedAtMs;
          if (u.offsetMs !== undefined) clockOffsetMs = u.offsetMs;
          for (const key of [...scopes.keys()]) if (key.startsWith('timer:')) cancelScope(key);
          if (!engine.suspended) {
            for (const trigger of Object.values(engine.triggers)) if (trigger.kind === 'timer' && trigger.at) armTimer(trigger.id, trigger.at);
          }
          return undefined;
        }),
      { validator: (_u) => refuseWhenFinished() },
    );
    setHandler(broadcastSignal, (s) => {
      signals++;
      if (!finished && !seen(s.inputId)) enqueue({ type: 'signal', inputId: s.inputId, name: s.name, variables: s.variables });
    });
    setHandler(cancel, (s) => {
      signals++;
      if (!finished && !seen(s.inputId)) enqueue({ type: 'cancel', inputId: s.inputId });
    });
    setHandler(childFinished, (s) => {
      signals++;
      if (finished || seen(s.inputId) || !children.has(s.childKey)) return;
      children.delete(s.childKey);
      enqueue(
        s.outcome === 'completed'
          ? { type: 'childCompleted', inputId: s.inputId, childKey: s.childKey, payload: s.payload }
          : { type: 'childFailed', inputId: s.inputId, childKey: s.childKey, payload: s.payload },
      );
    });
    setHandler(elementInstancesQuery, () => elementInstances(engine) as unknown as JsonObject[]);
    setHandler(variablesQuery, () => visibleVariables(engine));
    setHandler(tokensQuery, () => tokens(engine) as unknown as JsonObject[]);
    setHandler(stateQuery, () => ({ engine, runs }));
    const commandLog: EngineCommand[] = [];
    if (options.commandLog) setHandler(commandLogQuery, () => commandLog);

    // A Temporal cancellation request is the BPMN cancel input; the loop itself never runs in a cancellable scope.
    CancellationScope.current().cancelRequested.catch(() => {
      if (!cancelRequested && !finished) {
        cancelRequested = true;
        enqueue({ type: 'cancel' });
      }
    });

    const inScope = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
      const scope = new CancellationScope();
      scopes.set(key, scope);
      return scope.run(fn).finally(() => {
        if (scopes.get(key) === scope) scopes.delete(key);
      });
    };
    const cancelScope = (key: string) => {
      scopes.get(key)?.cancel();
      scopes.delete(key);
    };

    const runJob = (job: JobRequest) => {
      const key = `job:${job.jobKey}`;
      cancelScope(key);
      const start = (): Promise<JobOutcome> =>
        job.mode === 'native'
          ? inScope(key, () => {
              const native = proxyActivities<Record<string, (input: NativeJobInput) => Promise<JsonObject>>>({
                taskQueue: job.taskQueue ?? info.taskQueue,
                ...jobTimeouts,
                retry: { maximumAttempts: Math.max(1, job.retries) },
              });
              const nativeInput: NativeJobInput = { jobKey: job.jobKey, processInstanceKey, headers: job.headers, variables: job.variables };
              return native[job.type](nativeInput).then((variables): JobOutcome => ({ outcome: 'completed', variables: variables ?? {} }));
            })
          : inScope(key, () =>
              jobs['rf.job']({
                processInstanceKey,
                tenantId,
                definitionKey: definition.definitionKey,
                processDefinitionVersion: definition.processDefinitionVersion,
                rootProcessInstanceKey,
                businessId,
                job,
              }),
            );
      jobSlots(() => (openJobs.get(job.jobKey) === job && !finished ? start() : tooLate())).then(
        (outcome) => {
          if (openJobs.get(job.jobKey) !== job) return;
          if (outcome.outcomeId !== undefined && failures.get(job.jobKey) === outcome.outcomeId) {
            // The broker could not note that this failure had arrived and sent it to the new attempt.
            runJob(job);
            return;
          }
          openJobs.delete(job.jobKey);
          if (outcome.outcome === 'failed' && outcome.outcomeId !== undefined) failures.set(job.jobKey, outcome.outcomeId);
          else failures.delete(job.jobKey);
          if (outcome.outcome === 'completed') enqueue({ type: 'jobCompleted', jobKey: job.jobKey, payload: { variables: outcome.variables } });
          else if (outcome.outcome === 'failed')
            enqueue({ type: 'jobFailed', jobKey: job.jobKey, payload: { retries: outcome.retries, errorMessage: outcome.errorMessage ?? 'job failed' } });
          else
            enqueue({
              type: 'jobError',
              jobKey: job.jobKey,
              payload: { errorCode: outcome.errorCode, errorMessage: outcome.errorMessage ?? '', variables: outcome.variables ?? {} },
            });
        },
        (error: unknown) => {
          if (isCancellation(error) || openJobs.get(job.jobKey) !== job) return;
          openJobs.delete(job.jobKey);
          enqueue({ type: 'jobFailed', jobKey: job.jobKey, payload: { retries: 0, errorMessage: errorText(error) } });
        },
      );
    };

    const armTimer = (timerId: string, at: string) => {
      if (engine.suspended) return;
      const targetMs = Date.parse(at);
      if (pinnedAtMs !== null) {
        if (targetMs <= pinnedAtMs && engine.triggers[timerId]?.kind === 'timer') enqueue({ type: 'timerFired', timerId });
        return;
      }
      const delay = Math.max(0, targetMs - nowMs());
      inScope(`timer:${timerId}`, () => sleep(delay)).then(
        () => {
          // The engine ignores a timer whose trigger it no longer holds, so a late fire is harmless.
          if (!engine.suspended && pinnedAtMs === null && engine.triggers[timerId]?.kind === 'timer') enqueue({ type: 'timerFired', timerId });
        },
        (error: unknown) => {
          if (!isCancellation(error)) fail(error);
        },
      );
    };

    const runChild = (request: ChildRequest) => {
      const start = (): Promise<void> =>
        track(
          inScope(`child:${request.childKey}`, async () => {
            const prepared = await callSlots(() => short['rf.prepareChild']({ tenantId, parentDefinitionKey: definition.definitionKey, child: request }));
            const childInput: ProcessInstanceInput = {
              definitionKey: prepared.definitionKey,
              irSha256: prepared.irSha256,
              processDefinitionVersion: prepared.processDefinitionVersion,
              variables: request.variables ?? {},
              keyBlock: prepared.keyBlock,
              tenantId,
              businessId,
              ...(prepared.options ? { options: prepared.options } : {}),
              ...(pinnedAtMs !== null || clockOffsetMs !== 0 || clockRevision !== undefined ? { clock: clockState() } : {}),
              ...(setSearchAttributes ? {} : { searchAttributes: false }),
              parent: { workflowId, processInstanceKey, childKey: request.childKey, elementInstanceKey: request.elementInstanceKey, rootProcessInstanceKey },
            };
            const childWorkflowId = processInstanceWorkflowId(prepared.keyBlock.start);
            if (children.has(request.childKey)) children.set(request.childKey, { request, workflowId: childWorkflowId });
            // ABANDON: the child outlives this run when the parent continues as new; BPMN cancellation is explicit.
            return startChild(PROCESS_INSTANCE_WORKFLOW, {
              workflowId: childWorkflowId,
              args: [childInput],
              parentClosePolicy: ParentClosePolicy.ABANDON,
              ...(setSearchAttributes
                ? {
                    searchAttributes: {
                      RfProcessDefinitionKey: [prepared.definitionKey],
                      RfBpmnProcessId: [prepared.bpmnProcessId],
                      RfParentProcessInstanceKey: [processInstanceKey],
                      RfTenantId: [tenantId],
                    },
                  }
                : {}),
            });
          }),
        ).then(
          (handle) => {
            const inputId = `child-${request.childKey}`;
            return handle.result().then(
              (result: ProcessInstanceResult) => {
                if (!children.delete(request.childKey)) return;
                enqueue(
                  result.outcome === 'completed'
                    ? { type: 'childCompleted', inputId, childKey: request.childKey, payload: { variables: result.variables } }
                    : { type: 'childFailed', inputId, childKey: request.childKey, payload: { errorMessage: `child instance ${result.outcome}` } },
                );
              },
              (error: unknown) => {
                if (children.delete(request.childKey)) enqueue({ type: 'childFailed', inputId, childKey: request.childKey, payload: { errorMessage: errorText(error) } });
              },
            );
          },
          (error: unknown) => {
            if (isCancellation(error) || !children.delete(request.childKey)) return;
            enqueue({ type: 'childFailed', childKey: request.childKey, payload: { errorMessage: errorText(error) } });
          },
        );
      childSlots(() => (children.has(request.childKey) && !finished ? start() : Promise.resolve()));
    };

    const cancelChildWorkflow = (child: OpenChild) => {
      cancelScope(`child:${child.request.childKey}`);
      if (child.workflowId) track(getExternalWorkflowHandle(child.workflowId).cancel()).catch(() => undefined);
    };

    const execute = (command: EngineCommand) => {
      switch (command.type) {
        case 'scheduleJob':
          openJobs.set(command.job.jobKey, command.job);
          runJob(command.job);
          return;
        case 'cancelJob':
          openJobs.delete(command.jobKey);
          failures.delete(command.jobKey);
          cancelScope(`job:${command.jobKey}`);
          return;
        case 'startTimer':
          armTimer(command.timerId, command.at);
          return;
        case 'cancelTimer':
          cancelScope(`timer:${command.timerId}`);
          return;
        case 'openSubscription':
          opened.push({
            ...command.subscription,
            tenantId,
            processDefinitionKey: definition.definitionKey,
            bpmnProcessId: ir!.bpmnProcessId,
            processDefinitionName: ir!.name ?? null,
            processDefinitionVersion: definition.processDefinitionVersion,
            rootProcessInstanceKey,
            businessId,
          });
          return;
        case 'closeSubscription': {
          const pending = opened.findIndex((s) => s.id === command.subscription.id);
          if (pending >= 0) opened.splice(pending, 1);
          else closed.push(command.subscription.id);
          return;
        }
        case 'startChild':
          children.set(command.child.childKey, { request: command.child });
          runChild(command.child);
          return;
        case 'cancelChild': {
          const child = children.get(command.child.childKey);
          if (!child) return;
          children.delete(command.child.childKey);
          cancelChildWorkflow(child);
          return;
        }
        case 'evaluateDecision':
          track(
            inScope(`decision:${command.request.requestId}`, () =>
              callSlots(() =>
                short['rf.decision']({
                  requestId: command.request.requestId,
                  tenantId,
                  decisionId: command.request.decisionId,
                  ...(command.request.binding.mode === 'deployment' ? { binding: { mode: 'deployment' as const } } : {}),
                  variables: command.request.variables,
                  now: new Date(nowMs()).toISOString(),
                  processInstanceKey,
                  processDefinitionKey: definition.definitionKey,
                  elementInstanceKey: command.request.elementInstanceKey,
                  rootProcessInstanceKey,
                  businessId,
                }),
              ),
            ),
          ).then(
            (result) => enqueue({ type: 'decisionEvaluated', requestId: command.request.requestId, result: decisionResult(result) }),
            (error: unknown) => {
              if (!isCancellation(error)) fail(error);
            },
          );
          return;
        case 'requestKeys':
          track(short['rf.allocateKeys']({ processInstanceKey, count: command.count })).then((key) => enqueue({ type: 'keys', key }), fail);
          return;
        case 'throwSignal':
          track(callSlots(() => short['rf.broadcastSignal']({ processInstanceKey, tenantId, payload: command.payload }))).catch(fail);
          return;
        case 'publishMessage':
          track(callSlots(() => short['rf.publishMessage']({ processInstanceKey, tenantId, payload: command.payload }))).catch(fail);
          return;
        case 'project':
          records.push(...command.records);
          return;
        case 'createUserTask':
        case 'cancelUserTask':
        case 'raiseIncident':
          // Engine state and the projection records carry these; nothing to call.
          return;
        case 'complete':
          finished ??= { processInstanceKey, outcome: cancelRequested ? 'cancelled' : 'completed', variables: command.variables };
          return;
        case 'terminate':
          finished ??= { processInstanceKey, outcome: cancelRequested ? 'cancelled' : 'terminated', variables: null };
          return;
      }
    };

    const reject = (item: QueueItem, error: unknown) => {
      const id = item.inputId ?? item.event?.inputId;
      if (id) inFlight.delete(id);
      item.deferred?.reject(error);
    };

    /** 'applied', 'rejected' (an update refused at apply time) or 'deferred' (wait for keys, then retry the event). */
    const apply = (item: QueueItem): 'applied' | 'rejected' | 'deferred' => {
      if (item.local) {
        if (item.inputId && seen(item.inputId)) return 'applied';
        const error = item.local();
        if (error) {
          reject(item, error);
          return 'rejected';
        }
        if (item.inputId) rememberDedupe(item.inputId);
        return 'applied';
      }
      let event = item.event!;
      if (event.type === 'start') {
        // Start messages that arrived before the start ran: merge their variables without draining until step() succeeds.
        const variables = Object.assign(Object.create(null) as JsonObject, isObjectJson(event.variables) ? event.variables : {}, ...startMessages.map((m) => m.variables));
        event = { ...event, variables };
        // A start that waited for keys runs on the refill. The instance keeps the key it was given.
        if (refill > 0) event = { ...event, processInstanceKey, key: { start: engine.keys.next, end: engine.keys.end } };
      }
      if (event.inputId && seen(event.inputId)) return 'applied';
      if ('userTaskKey' in event && patched(BPMN_PATCH_IDS.queuedUserTasks)) {
        try {
          checkUserTask(event.userTaskKey, event.type === 'assignUserTask' ? event.allowOverride : true);
        } catch (error) {
          reject(item, error);
          return 'rejected';
        }
      }
      if (event.type === 'suspend' && engine.suspended) {
        reject(item, ApplicationFailure.nonRetryable('the process instance is already suspended', 'AlreadySuspended'));
        return 'rejected';
      }
      if (event.type === 'resume' && !engine.suspended) {
        reject(item, ApplicationFailure.nonRetryable('the process instance is not suspended', 'NotSuspended'));
        return 'rejected';
      }
      if (event.type === 'message' && !canDeliver(engine, event.subscriptionId)) {
        reject(item, ApplicationFailure.nonRetryable(`subscription ${event.subscriptionId} closed before delivery`, 'SubscriptionClosed'));
        return 'rejected';
      }
      if (event.type === 'modify') {
        const problems = modifyProblems(ir!, engine, event.plan, input.parent !== undefined);
        if (problems.length > 0) {
          reject(item, ApplicationFailure.nonRetryable(`modification refused: ${problems.join('; ')}`, 'ModificationRefused', problems));
          return 'rejected';
        }
      }
      if (event.type === 'migrate') {
        const problems = migrationProblems(ir!, engine, event.plan, event.target);
        if (problems.length > 0) {
          reject(item, ApplicationFailure.nonRetryable(`migration refused: ${problems.join('; ')}`, 'MigrationRefused', problems));
          return 'rejected';
        }
      }
      if (event.type === 'activateElements') {
        const problems = adHocProblems(ir!, engine, event.elementInstanceKey, event.elements, false, event.cancelRemainingInstances === true);
        if (problems.length > 0) {
          reject(item, ApplicationFailure.nonRetryable(`activateElements refused: ${problems.join('; ')}`, 'AdHocSelectionRefused', problems));
          return 'rejected';
        }
      }
      if (event.type === 'cancel') cancelRequested = true;
      let result: ReturnType<typeof step>;
      try {
        result = step(ir!, engine, event, { now: new Date(nowMs()).toISOString(), feel: evaluator() });
      } catch (error) {
        if (error instanceof EngineFault && error.code === 'KEY_BLOCK_EXHAUSTED') {
          // The step needs more keys than the block holds; nothing changed (step is pure). Refill and retry the event.
          if (!engine.keys.requested) {
            refill = refill === 0 ? KEY_REQUEST_COUNT : refill * 2;
            if (refill > MAX_REFILL) {
              const endless = ApplicationFailure.nonRetryable(`one step needs more than ${MAX_REFILL} keys: the process never comes to rest`, 'EndlessStep');
              if (!item.deferred) throw endless;
              refill = 0;
              reject(item, endless);
              return 'rejected';
            }
            engine = { ...engine, keys: { ...engine.keys, requested: true } };
            execute({ type: 'requestKeys', count: refill });
          }
          return 'deferred';
        }
        if (item.deferred) {
          reject(item, ApplicationFailure.nonRetryable(errorText(error), error instanceof EngineFault ? error.code : 'EngineFault'));
          return 'rejected';
        }
        // An engine defect on an event nobody waits for fails the workflow task: Temporal retries it, and a fixed build
        // resumes the instance where it stopped. Nothing is lost.
        throw error;
      }
      engine = result.state;
      if (event.type !== 'keys') refill = 0;
      if (event.type === 'start' && startMessages.length > 0) {
        const consumed = startMessages.splice(0);
        for (const m of consumed) {
          waitingStart.push({ inputId: m.inputId, deferred: m.deferred });
          if (!engine.dedupe.includes(m.inputId)) engine.dedupe.push(m.inputId);
        }
        if (engine.dedupe.length > DEDUPE_WINDOW) engine.dedupe.splice(0, engine.dedupe.length - DEDUPE_WINDOW);
      }
      if (event.type === 'migrate' && item.definition) {
        ir = event.target;
        definition = item.definition;
        rebase = true;
      }
      if (event.type === 'suspend' && engine.suspended) {
        for (const key of [...scopes.keys()]) if (key.startsWith('timer:')) cancelScope(key);
      }
      if (event.type === 'resume' && !engine.suspended) {
        for (const trigger of Object.values(engine.triggers)) if (trigger.kind === 'timer' && trigger.at) armTimer(trigger.id, trigger.at);
      }
      steps++;
      if (options.commandLog) commandLog.push(...result.commands);
      for (const command of result.commands) execute(command);
      return 'applied';
    };

    const context = (): ProjectionContext => ({
      at: new Date(nowMs()).toISOString(),
      tenantId,
      processDefinitionKey: definition.definitionKey,
      processDefinitionId: ir!.bpmnProcessId,
      processDefinitionVersion: definition.processDefinitionVersion,
      processDefinitionName: ir!.name ?? null,
      processDefinitionVersionTag: ir!.versionTag ?? null,
      parentProcessInstanceKey: input.parent?.processInstanceKey ?? null,
      parentElementInstanceKey: input.parent?.elementInstanceKey ?? null,
      rootProcessInstanceKey,
      businessId,
    });

    const flush = async () => {
      if (records.length > 0 || opened.length > 0 || closed.length > 0) {
        const result = await local['rf.project']({ records: records.splice(0), context: context(), opened: opened.splice(0), closed: closed.splice(0) });
        // A buffered message an opened subscription drained: applied like a delivery, deduplicated by its message key.
        for (const { subscriptionId, message } of result.drained) {
          enqueue({
            type: 'message',
            inputId: `message-${message.messageKey}`,
            subscriptionId,
            messageKey: message.messageKey,
            variables: isObjectJson(message.variables) ? message.variables : {},
          });
        }
      }
      for (const item of waiting) {
        const id = item.inputId ?? item.event?.inputId;
        if (id) inFlight.delete(id);
        item.deferred?.resolve({ accepted: true, sequence: engine.sequence });
      }
      waiting = [];
      for (const entry of waitingStart.splice(0)) {
        inFlight.delete(entry.inputId);
        entry.deferred.resolve({ accepted: true, sequence: engine.sequence });
      }
    };

    const carry = (): CarriedState => ({
      engine,
      runs,
      jobs: [...openJobs.values()].map((job) => {
        if (!rebase || !patched(BPMN_PATCH_IDS.migratedJobs)) return job;
        const owner = engine.instances[engine.jobs[job.jobKey]];
        if (!owner) return job;
        return { ...job, elementInstanceKey: owner.key, elementId: owner.elementId, bpmnProcessId: ir!.bpmnProcessId };
      }),
      failures: Object.fromEntries([...failures].filter(([jobKey]) => Object.hasOwn(engine.jobs, jobKey))),
      children: [...children.values()],
      businessId,
      clock: clockState(),
    });

    const wantsContinueAsNew = () => {
      const current = workflowInfo();
      return (
        rebase ||
        current.continueAsNewSuggested ||
        updates >= limits.maxUpdatesPerRun ||
        signals >= limits.maxSignalsPerRun ||
        current.historyLength >= limits.maxHistoryEventsPerRun ||
        current.historySize >= limits.maxHistoryBytesPerRun ||
        steps >= limits.maxStepsPerRun
      );
    };
    const quiescent = () => queue.length === 0 && shortOps === 0 && records.length === 0 && allHandlersFinished();
    /**
     * Waits until everything Temporal delivered so far is in the queue. Conditions are checked after each delivered result, before
     * the code that waits for it has run, so an instance can look idle while results are on their way.
     */
    const delivered = () => {
      let checks = 0;
      return condition(() => checks++ > 0);
    };
    const notifyParent = async (outcome: 'completed' | 'failed', payload: JsonObject) => {
      if (!input.parent) return;
      await getExternalWorkflowHandle(input.parent.workflowId)
        .signal(childFinished, { inputId: `child-${input.parent.childKey}`, childKey: input.parent.childKey, outcome, payload })
        .catch(() => undefined);
    };

    // Not cancellable: a cancellation request during the definition load is queued as the BPMN cancel instead.
    return CancellationScope.nonCancellable(async () => {
      try {
        const loaded = await short['rf.loadDefinition']({ definitionKey: input.definitionKey, irSha256: input.irSha256 });
        if (loaded.sha256 !== input.irSha256) throw ApplicationFailure.nonRetryable(`IR hash mismatch for ${input.definitionKey}`, 'IrHashMismatch');
        ir = loaded;
        if (carried) {
          for (const trigger of Object.values(engine.triggers)) if (trigger.kind === 'timer' && trigger.at) armTimer(trigger.id, trigger.at);
          for (const job of openJobs.values()) runJob(job);
          for (const child of children.values()) if (!child.workflowId) runChild(child.request);
        } else {
          // First in the queue: inputs that arrived while the definition loaded wait for the start event.
          queue.unshift({
            event: {
              type: 'start',
              variables: input.variables,
              ...(input.startEvent ? { startEvent: input.startEvent } : {}),
              ...(input.startInstructions?.length ? { startInstructions: input.startInstructions } : {}),
              key: input.keyBlock,
              ...(input.options ? { options: input.options } : {}),
            },
          });
        }
        // Blocked: an event needs more keys than the block holds; nothing else runs before the refill arrives.
        let blocked = false;
        const isRunnable = (q: QueueItem) => (blocked ? q.event?.type === 'keys' : !engine.suspended || !q.event || !SUSPENDED_HELD.has(q.event.type));
        for (;;) {
          for (let applied = 0; applied < MAX_STEPS_PER_FLUSH && queue.length > 0 && !finished; applied++) {
            const at = queue.findIndex(isRunnable);
            if (at < 0) break;
            const [item] = queue.splice(at, 1);
            blocked = false;
            const outcome = apply(item);
            if (outcome === 'applied') waiting.push(item);
            else if (outcome === 'deferred') {
              queue.unshift(item);
              blocked = true;
            }
          }
          await flush();
          if (fatal) throw fatal;
          if (finished) break;
          if (!blocked && wantsContinueAsNew() && quiescent()) {
            await delivered();
            if (!quiescent()) continue;
            const upgrade = upgradeOnContinueAsNew && workflowInfo().targetWorkerDeploymentVersionChanged;
            const nextRun = makeContinueAsNewFunc<typeof bpmnProcessInstance>(upgrade ? { initialVersioningBehavior: 'AUTO_UPGRADE' } : {});
            await nextRun({ ...input, ...definition, resumed: carry() });
          }
          await condition(() => fatal !== undefined || queue.some(isRunnable) || (wantsContinueAsNew() && quiescent()));
        }
        // Finished: refuse queued inputs, stop open work, let outbound effects (messages, signals) land, cancel children
        // still open (they are ABANDON children, so nothing else would), tell a parent instance, then drain handlers.
        for (const item of queue.splice(0)) reject(item, finishedFailure());
        for (const m of startMessages.splice(0)) {
          inFlight.delete(m.inputId);
          m.deferred.reject(finishedFailure());
        }
        for (const key of [...scopes.keys()]) cancelScope(key);
        await condition(() => shortOps === 0);
        if (fatal) throw fatal;
        for (const child of children.values())
          if (child.workflowId)
            await getExternalWorkflowHandle(child.workflowId)
              .cancel()
              .catch(() => undefined);
        children.clear();
        const result = finished;
        await notifyParent(
          result.outcome === 'completed' ? 'completed' : 'failed',
          result.outcome === 'completed' ? { variables: result.variables } : { errorMessage: `child instance ${result.outcome}` },
        );
        await condition(allHandlersFinished);
        return result;
      } catch (error) {
        // Continue-as-new is not a failure; any other error ends this instance, and a parent must not wait forever.
        if (!(error instanceof ContinueAsNew)) await notifyParent('failed', { errorMessage: errorText(error) });
        throw error;
      }
    });
  }

  return bpmnProcessInstance;
}

function isObjectJson(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The engine reads `{ error }` as a DECISION_EVALUATION_ERROR incident and `{ value }` as the decision result. */
function decisionResult(result: DecisionActivityResult): JsonObject {
  return result.failure !== undefined ? { error: result.failure } : { value: result.output };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
