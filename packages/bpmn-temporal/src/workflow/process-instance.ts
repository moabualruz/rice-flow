// The process instance workflow (ADR 0001 sections 4 to 7, plan contract C8). One loop owns all state: handlers only
// validate and enqueue engine events, the loop runs the pure reducer and turns its commands into Temporal calls whose
// results come back as events. Portable: official workflow APIs and type-only imports.
import {
  type ActivityOptions,
  ApplicationFailure,
  allHandlersFinished,
  CancellationScope,
  ContinueAsNew,
  condition,
  continueAsNew,
  getExternalWorkflowHandle,
  isCancellation,
  ParentClosePolicy,
  proxyActivities,
  proxyLocalActivities,
  setHandler,
  sleep,
  startChild,
  workflowInfo,
} from '@temporalio/workflow';
import type { BpmnInstanceActivities, JobOutcome, NativeJobInput } from '../activities.js';
import type { BpmnIr, ChildRequest, EngineCommand, EngineEvent, EngineState, FeelEvaluator, JobRequest, Json, Step, Subscription } from '../contracts.js';
import {
  broadcastSignal,
  type CarriedState,
  cancel,
  childFinished,
  completeUserTask,
  deliverMessage,
  elementInstancesQuery,
  migrate,
  modify,
  PROCESS_INSTANCE_WORKFLOW,
  type ProcessInstanceInput,
  type ProcessInstanceResult,
  processInstanceWorkflowId,
  resolveIncident,
  setVariables,
  stateQuery,
  tokensQuery,
  type UpdateAck,
  variablesQuery,
} from '../definitions.js';

/**
 * Continue-as-new thresholds. The defaults are the `bpmn.execution.*` bounds of the `rice-flow-standard-v1` profile
 * (`packages/model/profile/rice-flow-standard-v1.json`); the run continues as new at the first one reached or when
 * Temporal sets `continueAsNewSuggested`.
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
  /** Input ids remembered for deduplication, carried across runs (`dedupeWindow`, 1,000). */
  readonly dedupeWindow?: number;
  /** Reducer steps per run; no profile bound, unbounded by default. Tests lower it to reach continue-as-new quickly. */
  readonly maxStepsPerRun?: number;
}

export interface BpmnWorkflowOptions {
  readonly step: Step;
  readonly feel: FeelEvaluator;
  /** Read-only projections of reducer state for the operator queries; each defaults to `null`. */
  readonly views?: {
    readonly elementInstances?: (state: EngineState) => Json;
    readonly variables?: (state: EngineState) => Json;
    readonly tokens?: (state: EngineState) => Json;
  };
  readonly limits?: BpmnWorkflowLimits;
  /** Task queue of the job broker's `rf.job` activity (default: the workflow's own task queue). */
  readonly jobTaskQueue?: string;
  /** Upper bound on how long one job may stay open, across Camunda retries (default 365 days). */
  readonly jobTimeout?: ActivityOptions['startToCloseTimeout'];
  /** Set the `Rf*` search attributes on child instances; they must be registered in the namespace (default true). */
  readonly searchAttributes?: boolean;
}

type Deferred = { resolve: (ack: UpdateAck) => void; reject: (error: unknown) => void };
interface QueueItem {
  readonly event: EngineEvent;
  readonly inputId?: string;
  readonly deferred?: Deferred;
  /** Set on a migrate event: the definition the instance continues on once the reducer accepted the plan. */
  readonly definition?: { readonly definitionKey: string; readonly irSha256: string };
}

const finishedFailure = () => ApplicationFailure.nonRetryable('the process instance has finished', 'ProcessInstanceFinished');

export function createBpmnProcessInstance(options: BpmnWorkflowOptions): (input: ProcessInstanceInput) => Promise<ProcessInstanceResult> {
  const limits = {
    maxUpdatesPerRun: options.limits?.maxUpdatesPerRun ?? 1_500,
    maxSignalsPerRun: options.limits?.maxSignalsPerRun ?? 8_000,
    maxHistoryEventsPerRun: options.limits?.maxHistoryEventsPerRun ?? 10_240,
    maxHistoryBytesPerRun: options.limits?.maxHistoryBytesPerRun ?? 10 * 1024 * 1024,
    dedupeWindow: options.limits?.dedupeWindow ?? 1_000,
    maxStepsPerRun: options.limits?.maxStepsPerRun ?? Number.POSITIVE_INFINITY,
  };
  const setSearchAttributes = options.searchAttributes ?? true;

  async function bpmnProcessInstance(input: ProcessInstanceInput): Promise<ProcessInstanceResult> {
    const info = workflowInfo();
    const workflowId = info.workflowId;
    const short = proxyActivities<BpmnInstanceActivities>({ startToCloseTimeout: '1 minute' });
    const jobs = proxyActivities<BpmnInstanceActivities>({
      taskQueue: options.jobTaskQueue ?? info.taskQueue,
      startToCloseTimeout: options.jobTimeout ?? '365 days',
      retry: { maximumAttempts: 1 },
    });
    const local = proxyLocalActivities<BpmnInstanceActivities>({ startToCloseTimeout: '30 seconds' });

    const carried = input.resumed;
    let engine: EngineState = carried?.engine ?? null;
    let sequence = carried?.sequence ?? 0;
    const runs = (carried?.runs ?? 0) + 1;
    const seen = new Set(carried?.seenInputs ?? []);
    const seenOrder = [...(carried?.seenInputs ?? [])];
    const timers = new Map((carried?.timers ?? []).map((t) => [t.timerId, t.at]));
    const openJobs = new Map((carried?.jobs ?? []).map((j) => [j.jobKey, j]));
    const children = new Map((carried?.children ?? []).map((c) => [c.childKey, c]));
    const subscriptions = new Map((carried?.subscriptions ?? []).map((s) => [s.id, s]));
    const userTasks = new Set(carried?.userTasks ?? []);
    const incidents = new Set(carried?.incidents ?? []);

    const queue: QueueItem[] = [];
    const inFlight = new Map<string, Promise<UpdateAck>>();
    const scopes = new Map<string, CancellationScope>();
    const records: Json[] = [];
    const opened: Subscription[] = [];
    const closed: string[] = [];
    let waiting: { item: QueueItem }[] = [];
    let shortOps = 0;
    let steps = 0;
    let updates = 0;
    let signals = 0;
    let cancelRequested = false;
    let finished: ProcessInstanceResult | undefined;
    /** A failure of an effect the reducer has no event for; the loop rethrows it so it is never silently lost. */
    let fatal: unknown;
    let definition = { definitionKey: input.definitionKey, irSha256: input.irSha256 };
    let rebase = false;

    // Handlers register before the first await, so a query or update never meets a run without them.
    let ir: BpmnIr | undefined;

    const remember = (inputId: string) => {
      seen.add(inputId);
      seenOrder.push(inputId);
      while (seenOrder.length > limits.dedupeWindow) seen.delete(seenOrder.shift()!);
    };
    const enqueue = (event: EngineEvent, inputId?: string) => queue.push({ event, inputId });
    const replay = (inputId: string): Promise<UpdateAck> | undefined => (seen.has(inputId) ? Promise.resolve({ accepted: true, sequence }) : inFlight.get(inputId));
    const submit = (inputId: string, event: EngineEvent, extra: Pick<QueueItem, 'definition'> = {}): Promise<UpdateAck> => {
      updates++;
      const prior = replay(inputId);
      if (prior) return prior;
      // An async handler (migrate) can resume after the instance finished; the loop no longer drains the queue then.
      if (finished) return Promise.reject(finishedFailure());
      const promise = new Promise<UpdateAck>((resolve, reject) => queue.push({ event, inputId, deferred: { resolve, reject }, ...extra }));
      inFlight.set(inputId, promise);
      return promise;
    };
    const refuseWhenFinished = () => {
      if (finished) throw finishedFailure();
    };
    const track = <T>(promise: Promise<T>): Promise<T> => {
      shortOps++;
      return promise.finally(() => {
        shortOps--;
      });
    };
    const fail = (error: unknown) => {
      fatal ??= error;
    };

    setHandler(deliverMessage, (u) => submit(u.inputId, { type: 'message', subscriptionId: u.subscriptionId, messageKey: u.messageKey, variables: u.variables }), {
      validator: (u) => {
        refuseWhenFinished();
        if (!seen.has(u.inputId) && !inFlight.has(u.inputId) && !subscriptions.has(u.subscriptionId))
          throw ApplicationFailure.nonRetryable(`subscription ${u.subscriptionId} is not open`, 'SubscriptionClosed');
      },
    });
    setHandler(completeUserTask, (u) => submit(u.inputId, { type: 'userTaskCompleted', userTaskKey: u.userTaskKey, variables: u.variables }), {
      validator: (u) => {
        refuseWhenFinished();
        if (!seen.has(u.inputId) && !inFlight.has(u.inputId) && !userTasks.has(u.userTaskKey))
          throw ApplicationFailure.nonRetryable(`user task ${u.userTaskKey} is not open`, 'UserTaskNotOpen');
      },
    });
    setHandler(setVariables, (u) => submit(u.inputId, { type: 'setVariables', scopeKey: u.scopeKey, variables: u.variables }), { validator: (_u) => refuseWhenFinished() });
    setHandler(modify, (u) => submit(u.inputId, { type: 'modify', plan: u.plan }), { validator: (_u) => refuseWhenFinished() });
    setHandler(
      migrate,
      async (u) => {
        const prior = replay(u.inputId);
        if (prior) return prior;
        const target = await track(short['rf.loadDefinition']({ definitionKey: u.targetDefinitionKey, irSha256: u.targetIrSha256 }));
        if (target.sha256 !== u.targetIrSha256) throw ApplicationFailure.nonRetryable(`IR hash mismatch for ${u.targetDefinitionKey}`, 'IrHashMismatch');
        return submit(u.inputId, { type: 'migrate', plan: u.plan, target }, { definition: { definitionKey: u.targetDefinitionKey, irSha256: u.targetIrSha256 } });
      },
      { validator: (_u) => refuseWhenFinished() },
    );
    setHandler(resolveIncident, (u) => submit(u.inputId, { type: 'resolveIncident', incidentKey: u.incidentKey }), {
      validator: (u) => {
        refuseWhenFinished();
        if (!seen.has(u.inputId) && !inFlight.has(u.inputId) && !incidents.has(u.incidentKey))
          throw ApplicationFailure.nonRetryable(`incident ${u.incidentKey} is not open`, 'IncidentNotOpen');
      },
    });
    setHandler(broadcastSignal, (s) => {
      signals++;
      if (!finished && !seen.has(s.inputId)) enqueue({ type: 'signal', name: s.name, variables: s.variables }, s.inputId);
    });
    setHandler(cancel, (s) => {
      signals++;
      if (!finished && !seen.has(s.inputId)) enqueue({ type: 'cancel' }, s.inputId);
    });
    setHandler(childFinished, (s) => {
      signals++;
      if (finished || seen.has(s.inputId) || !children.has(s.childKey)) return;
      children.delete(s.childKey);
      enqueue({ type: s.outcome === 'completed' ? 'childCompleted' : 'childFailed', childKey: s.childKey, payload: s.payload }, s.inputId);
    });
    setHandler(elementInstancesQuery, () => options.views?.elementInstances?.(engine) ?? null);
    setHandler(variablesQuery, () => options.views?.variables?.(engine) ?? null);
    setHandler(tokensQuery, () => options.views?.tokens?.(engine) ?? null);
    setHandler(stateQuery, () => ({ engine, sequence, runs }));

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
      const call: Promise<JobOutcome> =
        job.mode === 'native'
          ? inScope(key, () => {
              const native = proxyActivities<Record<string, (input: NativeJobInput) => Promise<Json>>>({
                taskQueue: job.taskQueue ?? info.taskQueue,
                startToCloseTimeout: options.jobTimeout ?? '365 days',
                retry: { maximumAttempts: Math.max(1, job.retries) },
              });
              const nativeInput: NativeJobInput = { jobKey: job.jobKey, processInstanceKey: input.processInstanceKey, headers: job.headers, variables: job.variables };
              return native[job.type](nativeInput).then((variables): JobOutcome => ({ outcome: 'completed', variables }));
            })
          : inScope(key, () => jobs['rf.job']({ processInstanceKey: input.processInstanceKey, workflowId, tenantId: input.tenantId, job }));
      call.then(
        (outcome) => {
          if (!openJobs.delete(job.jobKey)) return;
          if (outcome.outcome === 'completed') enqueue({ type: 'jobCompleted', jobKey: job.jobKey, payload: outcome.variables });
          else if (outcome.outcome === 'failed')
            enqueue({
              type: 'jobFailed',
              jobKey: job.jobKey,
              payload: { retries: outcome.retries, errorMessage: outcome.errorMessage ?? null, variables: outcome.variables ?? null },
            });
          else
            enqueue({
              type: 'jobError',
              jobKey: job.jobKey,
              payload: { errorCode: outcome.errorCode, errorMessage: outcome.errorMessage ?? null, variables: outcome.variables ?? null },
            });
        },
        (error: unknown) => {
          if (isCancellation(error) || !openJobs.delete(job.jobKey)) return;
          enqueue({ type: 'jobFailed', jobKey: job.jobKey, payload: { retries: 0, errorMessage: errorText(error), variables: null } });
        },
      );
    };

    const armTimer = (timerId: string, at: string) => {
      const delay = Math.max(0, Date.parse(at) - Date.now());
      inScope(`timer:${timerId}`, () => sleep(delay)).then(
        () => {
          if (timers.delete(timerId)) enqueue({ type: 'timerFired', timerId });
        },
        (error: unknown) => {
          if (!isCancellation(error)) throw error;
        },
      );
    };

    const runChild = (child: ChildRequest) => {
      track(
        inScope(`child:${child.childKey}`, async () => {
          const prepared = await short['rf.prepareChild']({ tenantId: input.tenantId, parentDefinitionKey: input.definitionKey, child });
          const childInput: ProcessInstanceInput = {
            processInstanceKey: child.childKey,
            definitionKey: prepared.definitionKey,
            irSha256: prepared.irSha256,
            variables: child.variables,
            keyBlock: prepared.keyBlock,
            tenantId: input.tenantId,
            parent: { workflowId, processInstanceKey: input.processInstanceKey, childKey: child.childKey },
          };
          // ABANDON: the child outlives this run when the parent continues as new; BPMN cancellation is explicit.
          return startChild(PROCESS_INSTANCE_WORKFLOW, {
            workflowId: processInstanceWorkflowId(child.childKey),
            args: [childInput],
            parentClosePolicy: ParentClosePolicy.ABANDON,
            ...(setSearchAttributes
              ? {
                  searchAttributes: {
                    RfProcessDefinitionKey: [prepared.definitionKey],
                    RfBpmnProcessId: [child.bpmnProcessId],
                    RfParentProcessInstanceKey: [input.processInstanceKey],
                    ...(input.tenantId ? { RfTenantId: [input.tenantId] } : {}),
                  },
                }
              : {}),
          });
        }),
      ).then(
        (handle) => {
          handle.result().then(
            (result: ProcessInstanceResult) => {
              if (children.delete(child.childKey)) enqueue({ type: 'childCompleted', childKey: child.childKey, payload: result.variables }, `child-${child.childKey}`);
            },
            (error: unknown) => {
              if (children.delete(child.childKey))
                enqueue({ type: 'childFailed', childKey: child.childKey, payload: { errorMessage: errorText(error) } }, `child-${child.childKey}`);
            },
          );
        },
        (error: unknown) => {
          if (isCancellation(error) || !children.delete(child.childKey)) return;
          enqueue({ type: 'childFailed', childKey: child.childKey, payload: { errorMessage: errorText(error) } });
        },
      );
    };

    const execute = (command: EngineCommand) => {
      switch (command.type) {
        case 'scheduleJob':
          openJobs.set(command.job.jobKey, command.job);
          runJob(command.job);
          return;
        case 'cancelJob':
          openJobs.delete(command.jobKey);
          cancelScope(`job:${command.jobKey}`);
          return;
        case 'startTimer':
          timers.set(command.timerId, command.at);
          armTimer(command.timerId, command.at);
          return;
        case 'cancelTimer':
          timers.delete(command.timerId);
          cancelScope(`timer:${command.timerId}`);
          return;
        case 'openSubscription':
          subscriptions.set(command.subscription.id, command.subscription);
          opened.push(command.subscription);
          return;
        case 'closeSubscription':
          if (subscriptions.delete(command.subscription.id)) closed.push(command.subscription.id);
          return;
        case 'startChild':
          children.set(command.child.childKey, command.child);
          runChild(command.child);
          return;
        case 'cancelChild':
          if (!children.delete(command.child.childKey)) return;
          cancelScope(`child:${command.child.childKey}`);
          track(getExternalWorkflowHandle(processInstanceWorkflowId(command.child.childKey)).cancel()).catch(() => undefined);
          return;
        case 'evaluateDecision':
          track(short['rf.decision']({ processInstanceKey: input.processInstanceKey, tenantId: input.tenantId, request: command.request })).then(
            (result) => enqueue({ type: 'decisionEvaluated', requestId: command.request.requestId, result }),
            fail,
          );
          return;
        case 'createUserTask':
          userTasks.add(command.task.userTaskKey);
          return;
        case 'cancelUserTask':
          userTasks.delete(command.task.userTaskKey);
          return;
        case 'throwSignal':
          track(short['rf.broadcastSignal']({ processInstanceKey: input.processInstanceKey, tenantId: input.tenantId, payload: command.payload })).catch(fail);
          return;
        case 'publishMessage':
          track(short['rf.publishMessage']({ processInstanceKey: input.processInstanceKey, tenantId: input.tenantId, payload: command.payload })).catch(fail);
          return;
        case 'project':
          records.push(...command.records);
          return;
        case 'raiseIncident':
          incidents.add(command.incident.incidentKey);
          return;
        case 'complete':
          finished ??= { processInstanceKey: input.processInstanceKey, outcome: cancelRequested ? 'cancelled' : 'completed', variables: command.variables };
          return;
        case 'terminate':
          finished ??= { processInstanceKey: input.processInstanceKey, outcome: cancelRequested ? 'cancelled' : 'terminated', variables: null };
          return;
      }
    };

    const apply = (item: QueueItem): boolean => {
      const { event } = item;
      // Two deliveries of one input id can both be queued before the first is applied; only the first reaches the reducer.
      if (item.inputId && seen.has(item.inputId)) return true;
      if (event.type === 'message' && !subscriptions.has(event.subscriptionId)) {
        if (item.inputId) inFlight.delete(item.inputId);
        item.deferred?.reject(ApplicationFailure.nonRetryable(`subscription ${event.subscriptionId} closed before delivery`, 'SubscriptionClosed'));
        return false;
      }
      if (event.type === 'resolveIncident') incidents.delete(event.incidentKey);
      if (event.type === 'userTaskCompleted') userTasks.delete(event.userTaskKey);
      if (event.type === 'cancel') cancelRequested = true;
      const result = options.step(ir!, engine, event, { now: new Date(Date.now()).toISOString(), feel: options.feel });
      engine = result.state;
      steps++;
      if (item.inputId) remember(item.inputId);
      for (const command of result.commands) execute(command);
      if (event.type === 'migrate' && item.definition) {
        ir = event.target;
        definition = item.definition;
        rebase = true;
      }
      return true;
    };

    const flush = async () => {
      if (records.length > 0 || opened.length > 0 || closed.length > 0) {
        sequence++;
        const batch = { processInstanceKey: input.processInstanceKey, workflowId, tenantId: input.tenantId, sequence };
        await local['rf.project']({ ...batch, records: records.splice(0), opened: opened.splice(0), closed: closed.splice(0) });
      }
      for (const { item } of waiting) {
        if (item.inputId) inFlight.delete(item.inputId);
        item.deferred?.resolve({ accepted: true, sequence });
      }
      waiting = [];
    };

    const carry = (): CarriedState => ({
      engine,
      sequence,
      runs,
      seenInputs: seenOrder,
      timers: [...timers].map(([timerId, at]) => ({ timerId, at })),
      jobs: [...openJobs.values()],
      children: [...children.values()],
      subscriptions: [...subscriptions.values()],
      userTasks: [...userTasks],
      incidents: [...incidents],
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
    const notifyParent = async (outcome: 'completed' | 'failed', payload: Json) => {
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
          for (const [timerId, at] of timers) armTimer(timerId, at);
          for (const job of openJobs.values()) runJob(job);
        } else {
          // First in the queue: inputs that arrived while the definition loaded wait for the start event.
          queue.unshift({ event: { type: 'start', variables: input.variables, startEvent: input.startEvent, key: input.keyBlock } });
        }
        for (;;) {
          while (queue.length > 0 && !finished) {
            const item = queue.shift()!;
            if (apply(item)) waiting.push({ item });
          }
          await flush();
          if (fatal) throw fatal;
          if (finished) break;
          if (wantsContinueAsNew() && quiescent()) {
            await continueAsNew<typeof bpmnProcessInstance>({ ...input, ...definition, resumed: carry() });
          }
          await condition(() => queue.length > 0 || fatal !== undefined || (wantsContinueAsNew() && quiescent()));
        }
        // Finished: refuse queued inputs, stop open work, let outbound effects (messages, signals) land, cancel children
        // still open (they are ABANDON children, so nothing else would), tell a parent instance, then drain handlers.
        for (const item of queue.splice(0)) item.deferred?.reject(finishedFailure());
        for (const key of [...scopes.keys()]) cancelScope(key);
        await condition(() => shortOps === 0);
        if (fatal) throw fatal;
        for (const childKey of children.keys())
          await getExternalWorkflowHandle(processInstanceWorkflowId(childKey))
            .cancel()
            .catch(() => undefined);
        children.clear();
        const result = finished;
        await notifyParent(result.outcome === 'completed' ? 'completed' : 'failed', result.variables);
        await condition(allHandlersFinished);
        return result;
      } catch (error) {
        // Continue-as-new is not a failure; any other error ends this instance, and a parent must not wait forever.
        if (!isContinueAsNew(error)) await notifyParent('failed', { errorMessage: errorText(error) });
        throw error;
      }
    });
  }

  return bpmnProcessInstance;
}

function isContinueAsNew(error: unknown): boolean {
  return error instanceof ContinueAsNew;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
