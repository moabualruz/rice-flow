import { MODEL_BOUNDS } from '@moabualruz/rice-flow-model';
import {
  ActivityCancellationType,
  allHandlersFinished,
  CancellationScope,
  ChildWorkflowCancellationType,
  ContinueAsNew,
  condition,
  continueAsNew,
  defineQuery,
  defineSignal,
  defineUpdate,
  defineWorkflowOptions,
  executeChild,
  getExternalWorkflowHandle,
  isCancellation,
  ParentClosePolicy,
  patched,
  proxyActivities,
  setHandler,
  sleep,
  startChild,
  workflowInfo,
} from '@temporalio/workflow';
import { readArchivedJson, writeArchivedJson } from './history/archive.js';
import { hydrateExecutionBundle } from './history/load.js';
import type { Checkpoint, Completion, InterpreterActivities, InterpreterIO, OperationRegistration, RetryBudget, WorkflowExecutionInput } from './interpreter/contracts.js';
import { InterpreterFault } from './interpreter/contracts.js';
import { createInterpreter } from './interpreter/engine.js';
import type { MessageProjection } from './messaging/handlers.js';
import { serializedHandlers, validateReceiptRef } from './messaging/handlers.js';
import { compileExecution, digest } from './model/plan.js';

// Fixed bootstrap reads one exact reviewed release. It cannot commit a domain effect.
const loader = proxyActivities<Pick<InterpreterActivities, 'loadWorkflowExecution' | 'readWorkflowArchiveChunk'>>({
  startToCloseTimeout: '30 seconds',
  scheduleToCloseTimeout: '30 seconds',
  heartbeatTimeout: '10 seconds',
  retry: { maximumAttempts: 1 },
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
});
export const boundedWorkflowInbox = defineSignal<[string]>('rice-flow.workflow.inbox-receipt-v1');
export const boundedWorkflowState = defineQuery<{
  readonly cursor: string;
  readonly pending: number;
  readonly started: readonly string[];
  readonly compensationRefs: readonly string[];
}>('rice-flow.workflow.state-v1');
export const boundedWorkflowReceipt = defineUpdate<MessageProjection, [string]>('rice-flow.workflow.receipt-status-v1');
const options = (r: RetryBudget) => ({
  startToCloseTimeout: r.startToCloseMs,
  scheduleToCloseTimeout: r.scheduleToCloseMs,
  heartbeatTimeout: r.heartbeatMs,
  retry: { maximumAttempts: r.maximumAttempts, initialInterval: r.initialIntervalMs, maximumInterval: r.maximumIntervalMs, nonRetryableErrorTypes: [...r.nonRetryableErrorTypes] },
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
});

/** Registered worker entry. No host I/O, SDK client, Effect runtime or decision evaluator enters this closure. */
export async function boundedRecoveryWorkflow(input: WorkflowExecutionInput): Promise<Completion> {
  if (!patched('rice-flow-durable-inbox-archive-v1')) throw new InterpreterFault('validation', 'workflow.pinned-original-worker-required');
  if (!patched('rice-flow-nested-continuation-frames-v1')) throw new InterpreterFault('validation', 'workflow.pinned-pre-frame-worker-required');
  const early: string[] = [];
  const handlers = serializedHandlers();
  // Every message handler exists from the first activation. An Update or Query that arrives before the pinned bundle
  // is loaded waits for the interpreter (Update) or reports the loading state (Query); it is never rejected as unhandled.
  // Patch-gated: retained histories recorded before this marker keep the original late registration on replay.
  const earlyHandlers = patched('rice-flow-early-message-handlers-v1');
  // Patch-gated: with a full bounded receipt buffer, a new receipt still wakes the waiter to page the durable inbox.
  const wakeOnFullInbox = patched('rice-flow-full-inbox-wake-v1');
  let ready: { readonly controller: ReturnType<typeof createInterpreter>; readonly activities: InterpreterActivities } | undefined;
  setHandler(boundedWorkflowInbox, (ref) => {
    if (typeof ref === 'string' && ref.length <= 256 && !early.includes(ref) && early.length < MODEL_BOUNDS['workflow.inbox.maxBufferedEvents']) early.push(ref);
  });
  const receiptStatus = async (controller: ReturnType<typeof createInterpreter>, activities: InterpreterActivities, ref: string) => {
    controller.receive(ref);
    const projection = await activities.workflowMessageStatus({ identity: input.identity, receiptRef: ref });
    if (projection.receiptRef !== ref || !projection.evidenceRef || projection.businessAuthority !== false) throw new InterpreterFault('validation', 'workflow.receipt-projection');
    return projection;
  };
  const receiptValidator = {
    validator: (ref: string) => {
      validateReceiptRef(ref);
      handlers.validate(ref);
    },
  };
  if (earlyHandlers) {
    setHandler(
      boundedWorkflowReceipt,
      (ref) =>
        handlers.run(async () => {
          await condition(() => ready !== undefined);
          return receiptStatus(ready!.controller, ready!.activities, ref);
        }),
      receiptValidator,
    );
    setHandler(boundedWorkflowState, () => ready?.controller.snapshot() ?? { cursor: 'loading', pending: early.length, started: [], compensationRefs: [] });
  }
  const loaded = await loader.loadWorkflowExecution(input);
  const bundle = await hydrateExecutionBundle(loaded, input.identity, loader.readWorkflowArchiveChunk);
  if (input.checkpointRef) {
    const checkpoint = await readArchivedJson<Checkpoint>(input.checkpointRef, input.identity, 'checkpoint', (descriptor, index) =>
      loader.readWorkflowArchiveChunk({ descriptor, index }),
    );
    input = { ...input, checkpoint };
  }
  const compiled = compileExecution(bundle);
  const activities = proxyActivities<InterpreterActivities>(options(bundle.controlRetry));
  const operationProxies = new Map<string, Pick<InterpreterActivities, 'invokeWorkflowOperation'>>();
  const io: InterpreterIO = {
    activities,
    operation(registration: OperationRegistration, request) {
      const key = digest(registration);
      let proxy = operationProxies.get(key);
      if (!proxy) {
        proxy = proxyActivities<Pick<InterpreterActivities, 'invokeWorkflowOperation'>>(options(registration.retry));
        operationProxies.set(key, proxy);
      }
      return proxy.invokeWorkflowOperation(request);
    },
    now: () => Date.now(),
    sleep,
    condition: (fn, ms) => condition(fn, ms),
    withDeadline: async (ms, body) => {
      const end = Date.now() + ms;
      try {
        return await CancellationScope.withTimeout(ms, body);
      } catch (error) {
        if (isCancellation(error) && Date.now() >= end) throw new InterpreterFault('transient', 'workflow.overall-deadline');
        throw error;
      }
    },
    scope(body) {
      const scope = new CancellationScope();
      return { run: () => scope.run(body), cancel: () => scope.cancel() };
    },
    nonCancellable: (body) => CancellationScope.nonCancellable(body),
    child: (child) =>
      executeChild(boundedRecoveryWorkflow, {
        workflowId: `rice-flow-subflow:${digest([input.identity, input.release, child.release, child.initialFactsRef])}`,
        args: [child],
        parentClosePolicy: ParentClosePolicy.REQUEST_CANCEL,
        cancellationType: ChildWorkflowCancellationType.WAIT_CANCELLATION_COMPLETED,
      }),
    startChild: async (child, workflowId) => {
      const handle = await startChild(boundedRecoveryWorkflow, {
        workflowId,
        args: [child],
        parentClosePolicy: ParentClosePolicy.ABANDON,
        cancellationType: ChildWorkflowCancellationType.ABANDON,
      });
      return { workflowId: handle.workflowId, firstExecutionRunId: handle.firstExecutionRunId };
    },
    cancelChild: (workflowId) => getExternalWorkflowHandle(workflowId).cancel(),
    shouldContinue: () => {
      const info = workflowInfo();
      return (
        info.continueAsNewSuggested ||
        info.historyLength >= MODEL_BOUNDS['workflow.execution.continueAsNewAtHistoryEvents'] ||
        info.historySize >= MODEL_BOUNDS['workflow.execution.continueAsNewAtHistoryBytes']
      );
    },
    continue: async (next, snapshot) => {
      await handlers.drain();
      await condition(allHandlersFinished);
      handlers.freeze();
      const checkpoint = snapshot(),
        checkpointRef = await writeArchivedJson(input.identity, 'checkpoint', checkpoint, {
          begin: activities.beginWorkflowArchive,
          stage: activities.stageWorkflowArchiveChunk,
          seal: activities.sealWorkflowArchive,
        });
      const { checkpoint: oldCheckpoint, checkpointRef: oldArchive, ...stable } = next;
      void oldCheckpoint;
      void oldArchive;
      return continueAsNew<typeof boundedRecoveryWorkflow>({ ...stable, checkpointRef });
    },
    cancelled: isCancellation,
    continuing: (error) => error instanceof ContinueAsNew,
    wakeOnFullInbox,
  };
  const controller = createInterpreter(input, compiled, io);
  for (const ref of early) controller.receive(ref);
  setHandler(boundedWorkflowInbox, (ref) => {
    if (!handlers.closing) controller.receive(ref);
  });
  if (!earlyHandlers) {
    setHandler(boundedWorkflowReceipt, (ref) => handlers.run(() => receiptStatus(controller, activities, ref)), receiptValidator);
    setHandler(boundedWorkflowState, () => controller.snapshot());
  }
  ready = { controller, activities };
  const result = await controller.run();
  if (patched('rice-flow-cancelled-final-drain-v1'))
    return CancellationScope.nonCancellable(async () => {
      await handlers.drain();
      await condition(allHandlersFinished);
      handlers.freeze();
      return result;
    });
  await handlers.drain();
  await condition(allHandlersFinished);
  handlers.freeze();
  return result;
}
defineWorkflowOptions(boundedRecoveryWorkflow, { workflowDefinitionOptions: { versioningBehavior: 'PINNED' } });
