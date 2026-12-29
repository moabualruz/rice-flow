// The ports runtime services drive. `./temporal` implements the Temporal ones with the official client; tests use fakes.
// Wire names (workflow types, workflow ids, update and signal names, Schedule ids) come from the process instance
// workflow package (rice-flow-bpmn-temporal, plan contract C8); nothing here repeats them.
import type { EngineOptions, Json, JsonObject } from '@moabualruz/rice-flow-bpmn-runtime';
import type { WorkflowClock } from '@moabualruz/rice-flow-bpmn-temporal';
import type { KeyBlock } from '@moabualruz/rice-flow-store';

export { PROCESS_INSTANCE_WORKFLOW, processInstanceWorkflowId, TIMER_START_WORKFLOW, timerStartScheduleId } from '@moabualruz/rice-flow-bpmn-temporal';
export type { EngineOptions };

/** A new instance. Its process instance key is the first key of `keyBlock` (the workflow input carries no separate key). */
export interface StartInstance {
  readonly definitionKey: string;
  readonly processDefinitionVersion: number;
  readonly irSha256: string;
  readonly bpmnProcessId: string;
  readonly tenantId: string;
  readonly keyBlock: KeyBlock;
  readonly variables: JsonObject;
  /** The start event to start at (message, signal or timer start); omitted for the none start event. */
  readonly startEvent?: string;
  readonly startInstructions?: readonly { readonly elementId: string }[];
  readonly businessId?: string | null;
  readonly options?: EngineOptions;
  readonly clock?: WorkflowClock;
}

export interface MessageDelivery {
  /** Deduplication id: the delivery id, so a redelivery is answered from the first. */
  readonly inputId: string;
  readonly subscriptionId: string;
  readonly messageKey: string;
  readonly variables: JsonObject;
}

/** The process instance workflows, as runtime services reach them. */
export interface ProcessInstanceGateway {
  /** Deliver to a waiting subscription through the acknowledged Update; `rejected` when the subscription closed. */
  deliverMessage(processInstanceKey: string, delivery: MessageDelivery): Promise<'accepted' | 'rejected'>;
  /** Start an instance. Idempotent on the instance key (the first key of its block). */
  startInstance(start: StartInstance): Promise<void>;
  /** Fire-and-forget BPMN signal to one instance. */
  signal(processInstanceKey: string, input: { readonly inputId: string; readonly name: string; readonly variables: JsonObject }): Promise<void>;
}

/** Temporal async activity completion, keyed by task token (base64). */
export interface AsyncCompletion {
  /** Complete the activity; `'gone'` when Temporal no longer knows the activity (already completed, timed out, cancelled). */
  complete(taskToken: string, result: Json): Promise<'completed' | 'gone'>;
}

/** A timer start event after deploy-time evaluation. */
export type TimerStartDefinition = { readonly timeDate: string } | { readonly timeCycle: string };

export interface TimerStartSchedule {
  readonly tenantId: string;
  readonly bpmnProcessId: string;
  readonly startEvent: string;
  readonly definitionKey: string;
  readonly irSha256: string;
  readonly processDefinitionVersion: number;
  readonly timer: TimerStartDefinition;
  readonly options?: EngineOptions;
}

/** Temporal Schedules of timer start events, one per (tenant, process, start event), replaced on redeploy. */
export interface TimerSchedules {
  upsert(schedule: TimerStartSchedule): Promise<void>;
  remove(ref: { readonly tenantId: string; readonly bpmnProcessId: string; readonly startEvent: string }): Promise<void>;
  /** Start events with a schedule for the process (to remove the ones a new version dropped). */
  list(ref: { readonly tenantId: string; readonly bpmnProcessId: string }): Promise<readonly string[]>;
}

/** Plan contract C2 (rice-flow-dmn, U04), the part the decision activity calls. */
export interface DecisionEvaluator {
  evaluate(request: { readonly decisionRequirementsXml: string; readonly decisionId: string; readonly input: JsonObject; readonly now: string }): Promise<DecisionEvaluation>;
}

export interface DecisionEvaluation {
  readonly output: Json;
  readonly decisions: readonly {
    readonly id: string;
    readonly name: string;
    readonly type: string;
    readonly result: Json;
    readonly matchedRules: readonly {
      readonly ruleId: string;
      readonly ruleIndex: number;
      readonly evaluatedOutputs?: readonly {
        readonly outputId: string;
        readonly outputName: string;
        readonly outputValue: string;
        readonly ruleId: string;
        readonly ruleIndex: number;
      }[];
    }[];
    readonly inputs: readonly { readonly inputId: string; readonly inputName: string; readonly inputValue: Json }[];
  }[];
  readonly failure?: { readonly decisionId: string; readonly message: string };
}
