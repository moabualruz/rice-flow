// Temporal implementations of the ports, with the official TypeScript SDK client (`@temporalio/client` 1.24.0), and the
// activity bodies to register on a worker. Wire names are plan contract C8.

import type { Json } from '@moabualruz/rice-flow-bpmn-runtime';
import { CompleteAsyncError, Context } from '@temporalio/activity';
import {
  ActivityNotFoundError,
  type Client,
  ScheduleNotFoundError,
  WithStartWorkflowOperation,
  WorkflowExecutionAlreadyStartedError,
  WorkflowUpdateFailedError,
} from '@temporalio/client';
import type { DecisionActivityInput, DecisionActivityResult } from './decision.js';
import type { DeploymentService } from './deployment.js';
import type { JobActivityInput, JobBroker } from './jobs.js';
import {
  type AsyncCompletion,
  BROADCAST_SIGNAL,
  DELIVER_MESSAGE_UPDATE,
  type MessageDelivery,
  PROCESS_INSTANCE_WORKFLOW,
  type ProcessInstanceGateway,
  processInstanceWorkflowId,
  type StartInstance,
  type TimerSchedules,
  type TimerStartSchedule,
} from './ports.js';
import type { ProjectionBatch, ProjectionResult } from './projection.js';

export interface TemporalOptions {
  readonly client: Client;
  /** Task queue of the process instance workflows. */
  readonly taskQueue: string;
}

/** The workflow input of a started instance (C8 `bpmnProcessInstance`). */
export function processInstanceInput(start: StartInstance) {
  return {
    processInstanceKey: start.processInstanceKey,
    definitionKey: start.definitionKey,
    irSha256: start.irSha256,
    variables: start.variables,
    ...(start.startEvent !== undefined ? { startEvent: start.startEvent } : {}),
    keyBlock: start.keyBlock,
    tenantId: start.tenantId,
  };
}

function isRejection(error: unknown): boolean {
  // The update validator refuses a closed subscription; the workflow reports it as an update failure.
  return error instanceof WorkflowUpdateFailedError;
}

export function createTemporalGateway(options: TemporalOptions): ProcessInstanceGateway {
  const { client, taskQueue } = options;
  const startOptions = (start: StartInstance) => ({
    workflowId: processInstanceWorkflowId(start.processInstanceKey),
    taskQueue,
    args: [processInstanceInput(start)] as [ReturnType<typeof processInstanceInput>],
  });
  const updateArgs = (m: MessageDelivery): [{ inputId: string; subscriptionId: string; messageKey: string; variables: Json }] => [
    { inputId: m.inputId, subscriptionId: m.subscriptionId, messageKey: m.messageKey, variables: m.variables },
  ];

  return {
    async deliverMessage(processInstanceKey, delivery) {
      try {
        await client.workflow.getHandle(processInstanceWorkflowId(processInstanceKey)).executeUpdate(DELIVER_MESSAGE_UPDATE, { args: updateArgs(delivery) });
        return 'accepted';
      } catch (error) {
        if (isRejection(error)) return 'rejected';
        throw error;
      }
    },
    async startInstance(start, message) {
      if (!message) {
        try {
          await client.workflow.start(PROCESS_INSTANCE_WORKFLOW, startOptions(start));
        } catch (error) {
          if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
        }
        return;
      }
      const startOperation = new WithStartWorkflowOperation(PROCESS_INSTANCE_WORKFLOW, { ...startOptions(start), workflowIdConflictPolicy: 'USE_EXISTING' });
      await client.workflow.executeUpdateWithStart(DELIVER_MESSAGE_UPDATE, { args: updateArgs(message), startWorkflowOperation: startOperation });
    },
    async signal(processInstanceKey, input) {
      await client.workflow.getHandle(processInstanceWorkflowId(processInstanceKey)).signal(BROADCAST_SIGNAL, input);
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

export const TIMER_START_WORKFLOW = 'bpmnTimerStart';

/** Schedule id of a timer start event: stable per tenant, process and start event, so a redeploy updates in place. */
export function timerStartScheduleId(ref: { readonly tenantId: string; readonly bpmnProcessId: string; readonly startEvent: string }): string {
  return ['ts', ref.tenantId, ref.bpmnProcessId, ref.startEvent].join(':');
}

/**
 * Temporal Schedules for timer start events. `spec` turns a timer definition into a Schedule spec (the process instance
 * package's `timerStartSpec`, U11); it is injected so the cycle grammar lives in one place.
 */
export function createTemporalSchedules(
  options: TemporalOptions & {
    readonly spec: (timer: TimerStartSchedule['timer']) => { readonly spec: Record<string, unknown>; readonly remainingActions?: number; readonly triggerImmediately?: boolean };
  },
): TimerSchedules {
  const { client, taskQueue } = options;
  const prefix = (ref: { tenantId: string; bpmnProcessId: string }) => `ts:${ref.tenantId}:${ref.bpmnProcessId}:`;
  return {
    async upsert(schedule) {
      const scheduleId = timerStartScheduleId(schedule);
      const { spec, remainingActions, triggerImmediately } = options.spec(schedule.timer);
      const action = {
        type: 'startWorkflow' as const,
        workflowType: TIMER_START_WORKFLOW,
        taskQueue,
        args: [
          {
            tenantId: schedule.tenantId,
            bpmnProcessId: schedule.bpmnProcessId,
            startEvent: schedule.startEvent,
            definitionKey: schedule.definitionKey,
            irSha256: schedule.irSha256,
          },
        ],
      };
      const handle = client.schedule.getHandle(scheduleId);
      try {
        await handle.update((previous) => ({
          ...previous,
          spec: spec as never,
          action: action as never,
          state: { ...previous.state, ...(remainingActions !== undefined ? { remainingActions } : {}) },
        }));
        if (triggerImmediately) await handle.trigger();
      } catch (error) {
        if (!(error instanceof ScheduleNotFoundError)) throw error;
        await client.schedule.create({
          scheduleId,
          spec: spec as never,
          action: action as never,
          ...(remainingActions !== undefined
            ? { state: { remainingActions, triggerImmediately: triggerImmediately === true } }
            : triggerImmediately
              ? { state: { triggerImmediately: true } }
              : {}),
        });
      }
    },
    async remove(ref) {
      try {
        await client.schedule.getHandle(timerStartScheduleId(ref)).delete();
      } catch (error) {
        if (!(error instanceof ScheduleNotFoundError)) throw error;
      }
    },
    async list(ref) {
      const out: string[] = [];
      const p = prefix(ref);
      for await (const s of client.schedule.list()) if (s.scheduleId.startsWith(p)) out.push(s.scheduleId.slice(p.length));
      return out;
    },
  };
}

export interface RuntimeActivityDeps {
  readonly jobs: JobBroker;
  readonly deployments: DeploymentService;
  readonly project: (batch: ProjectionBatch) => Promise<ProjectionResult>;
  readonly decide?: (input: DecisionActivityInput) => Promise<DecisionActivityResult>;
}

/** The activities to register on the worker that runs `bpmnProcessInstance`. */
export function createRuntimeActivities(deps: RuntimeActivityDeps) {
  return {
    async 'rf.job'(input: JobActivityInput): Promise<never> {
      const info = Context.current().info;
      await deps.jobs.register(input, Buffer.from(info.taskToken).toString('base64'));
      throw new CompleteAsyncError();
    },
    async 'rf.loadDefinition'(input: { readonly definitionKey: string; readonly irSha256: string }): Promise<Json> {
      return (await deps.deployments.loadDefinition(input.definitionKey, input.irSha256)) as unknown as Json;
    },
    'rf.project': deps.project,
    async 'rf.decision'(input: DecisionActivityInput): Promise<DecisionActivityResult> {
      if (!deps.decide) throw new Error('no decision activity is configured');
      return deps.decide(input);
    },
  };
}
