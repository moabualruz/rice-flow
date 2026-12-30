// Temporal implementations of the ports, with the official TypeScript SDK client (`@temporalio/client` 1.24.0), and the
// activity bodies to register on the worker that runs the process instance workflow. Wire names, Schedule ids and the
// timer start Schedule itself come from rice-flow-bpmn-temporal (plan contract C8).
import type { Json } from '@moabualruz/rice-flow-bpmn-runtime';
import {
  type AllocateInstanceInput,
  type BroadcastInput,
  broadcastSignal,
  deleteTimerStartSchedule,
  deliverMessage,
  type JuelBeanActivityInput,
  type JuelBeanActivityResult,
  type LoadDefinitionInput,
  type PrepareChildInput,
  processInstanceStartOptions,
  processInstanceWorkflowId,
  TIMER_START_WORKFLOW,
  timerStartEvent,
  timerStartScheduleId,
  upsertTimerStartSchedule,
} from '@moabualruz/rice-flow-bpmn-temporal';
import { isStoreError, type KeyBlock } from '@moabualruz/rice-flow-store';
import { ApplicationFailure, CompleteAsyncError, Context } from '@temporalio/activity';
import {
  ActivityNotFoundError,
  type Client,
  ScheduleNotFoundError,
  WorkflowExecutionAlreadyStartedError,
  WorkflowNotFoundError,
  WorkflowUpdateFailedError,
} from '@temporalio/client';
import type { AllocatedInstanceResult, PreparedChildResult } from './activities.js';
import type { DecisionActivityInput, DecisionActivityResult } from './decision.js';
import type { DeploymentService } from './deployment.js';
import type { JobActivityInput, JobBroker } from './jobs.js';
import type { AsyncCompletion, MessageDelivery, ProcessInstanceGateway, StartInstance, TimerSchedules } from './ports.js';
import type { ProjectionBatch, ProjectionResult } from './projection.js';

export interface TemporalOptions {
  readonly client: Client;
  /** Task queue of the process instance and timer start workflows. */
  readonly taskQueue: string;
}

/** The workflow input of a started instance (C8 `bpmnProcessInstance`): the instance key is the key block's first key. */
export function processInstanceInput(start: StartInstance) {
  return {
    definitionKey: start.definitionKey,
    processDefinitionVersion: start.processDefinitionVersion,
    irSha256: start.irSha256,
    variables: start.variables,
    ...(start.startEvent !== undefined ? { startEvent: start.startEvent } : {}),
    ...(start.startInstructions?.length ? { startInstructions: start.startInstructions } : {}),
    ...(start.businessId !== undefined ? { businessId: start.businessId } : {}),
    ...(start.options !== undefined ? { options: start.options } : {}),
    ...(start.clock !== undefined ? { clock: start.clock } : {}),
    keyBlock: start.keyBlock,
    tenantId: start.tenantId,
  };
}

export function createTemporalGateway(options: TemporalOptions): ProcessInstanceGateway {
  const { client, taskQueue } = options;
  const updateInput = (m: MessageDelivery) => ({ inputId: m.inputId, subscriptionId: m.subscriptionId, messageKey: m.messageKey, variables: m.variables });

  return {
    async deliverMessage(processInstanceKey, delivery) {
      try {
        // The id lets the server answer a repeated delivery with the first result, also after the message ended the instance.
        await client.workflow.getHandle(processInstanceWorkflowId(processInstanceKey)).executeUpdate(deliverMessage, { args: [updateInput(delivery)], updateId: delivery.inputId });
        return 'accepted';
      } catch (error) {
        // The update validator refuses a closed subscription; an instance that ended without this message has none open.
        if (error instanceof WorkflowUpdateFailedError || error instanceof WorkflowNotFoundError) return 'rejected';
        throw error;
      }
    },
    async startInstance(start) {
      try {
        const { workflowType, ...options } = processInstanceStartOptions(processInstanceInput(start), { taskQueue, bpmnProcessId: start.bpmnProcessId });
        await client.workflow.start(workflowType, options);
      } catch (error) {
        if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
      }
    },
    async signal(processInstanceKey, input) {
      try {
        await client.workflow
          .getHandle(processInstanceWorkflowId(processInstanceKey))
          .signal(broadcastSignal, { inputId: input.inputId, name: input.name, variables: input.variables });
      } catch (error) {
        // An instance that has ended waits for no signal; the others still get theirs.
        if (!(error instanceof WorkflowNotFoundError)) throw error;
      }
    },
  };
}

export function createTemporalCompletion(client: Client): AsyncCompletion {
  return {
    async complete(taskToken, result) {
      try {
        await client.activity.complete(Buffer.from(taskToken, 'base64'), result);
        return 'completed';
      } catch (error) {
        if (error instanceof ActivityNotFoundError) return 'gone';
        throw error;
      }
    },
  };
}

/** Timer start Schedules through rice-flow-bpmn-temporal's own upsert and delete; ids are `timerStartScheduleId`. */
export function createTemporalSchedules(options: TemporalOptions): TimerSchedules {
  const { client, taskQueue } = options;
  const prefix = (ref: { tenantId: string; bpmnProcessId: string }) => timerStartScheduleId({ tenantId: ref.tenantId, bpmnProcessId: ref.bpmnProcessId, startEvent: '' });
  return {
    async upsert(schedule) {
      await upsertTimerStartSchedule(client, {
        taskQueue,
        timer: schedule.timer,
        tenantId: schedule.tenantId,
        bpmnProcessId: schedule.bpmnProcessId,
        startEvent: schedule.startEvent,
        definitionKey: schedule.definitionKey,
        irSha256: schedule.irSha256,
        processDefinitionVersion: schedule.processDefinitionVersion,
        ...(schedule.options ? { options: schedule.options } : {}),
      });
    },
    async remove(ref) {
      try {
        await deleteTimerStartSchedule(client, timerStartScheduleId(ref));
      } catch (error) {
        if (!(error instanceof ScheduleNotFoundError)) throw error;
      }
    },
    async list(ref) {
      const p = prefix(ref);
      const out: string[] = [];
      for await (const s of client.schedule.list()) {
        const event = timerStartEvent(s.scheduleId, p);
        if (event !== undefined) out.push(event);
      }
      return out;
    },
  };
}

export { TIMER_START_WORKFLOW };

export interface RuntimeActivityDeps {
  readonly jobs: JobBroker;
  readonly deployments: DeploymentService;
  readonly project: (batch: ProjectionBatch) => Promise<ProjectionResult>;
  readonly decide?: (input: DecisionActivityInput) => Promise<DecisionActivityResult>;
  readonly juel?: { evaluateBeanCall(input: JuelBeanActivityInput): Promise<JuelBeanActivityResult> };
  readonly instances: {
    allocateInstance(input: AllocateInstanceInput, operationId?: string, intent?: 'timer'): Promise<AllocatedInstanceResult>;
    allocateKeys(input: { readonly count?: number }): Promise<KeyBlock>;
    prepareChild(input: PrepareChildInput, operationId?: string): Promise<PreparedChildResult>;
    broadcastSignal(input: BroadcastInput, operationId?: string): Promise<void>;
    publishMessage(input: BroadcastInput, operationId?: string): Promise<void>;
  };
}

/** Stable across retries of one activity (same run and activity id), distinct across runs and activities. */
function activityOperationId(): string {
  const info = Context.current().info;
  const run = info.workflowExecution;
  // Standalone activities have no workflow execution; their activity id alone is stable across their retries.
  return run ? `${run.workflowId}/${run.runId}/${info.activityId}` : `activity/${info.activityId}`;
}

/** Every activity the process instance and timer start workflows call, by registered name. */
export function createRuntimeActivities(deps: RuntimeActivityDeps) {
  return {
    async 'rf.job'(input: JobActivityInput): Promise<never> {
      const info = Context.current().info;
      await deps.jobs.register(input, Buffer.from(info.taskToken).toString('base64'));
      throw new CompleteAsyncError();
    },
    async 'rf.loadDefinition'(input: LoadDefinitionInput): Promise<Json> {
      return (await deps.deployments.loadDefinition(input.definitionKey, input.irSha256)) as unknown as Json;
    },
    'rf.project': deps.project,
    async 'rf.decision'(input: DecisionActivityInput): Promise<DecisionActivityResult> {
      if (!deps.decide) throw new Error('no decision activity is configured');
      return deps.decide(input);
    },
    'rf.prepareChild': (input: PrepareChildInput) => deps.instances.prepareChild(input, activityOperationId()),
    async 'rf.allocateInstance'(input: AllocateInstanceInput) {
      try {
        return await deps.instances.allocateInstance(input, activityOperationId(), 'timer');
      } catch (error) {
        if (isStoreError(error, 'invalid-state') || isStoreError(error, 'not-found')) throw ApplicationFailure.nonRetryable(error.message, 'StartRefused');
        throw error;
      }
    },
    'rf.allocateKeys': deps.instances.allocateKeys,
    'rf.broadcastSignal': (input: BroadcastInput) => deps.instances.broadcastSignal(input, activityOperationId()),
    'rf.publishMessage': (input: BroadcastInput) => deps.instances.publishMessage(input, activityOperationId()),
    'rf.juelBean': (input: JuelBeanActivityInput): Promise<JuelBeanActivityResult> =>
      deps.juel ? deps.juel.evaluateBeanCall(input) : Promise.resolve({ ok: false, code: 'juel.unknown-identifier', message: `unknown bean '${input.bean}'` }),
  };
}
