// Plan contract C8: the workflow surface of one BPMN process instance. Portable: official workflow APIs and types only,
// so both the workflow bundle and clients import the same definitions.

import type { BpmnIr } from '@moabualruz/rice-flow-bpmn';
import type {
  ChildRequest,
  EngineCommand,
  EngineOptions,
  EngineState,
  JobRequest,
  Json,
  JsonObject,
  KeyBlock,
  MigrationPlan,
  ModificationPlan,
} from '@moabualruz/rice-flow-bpmn-runtime';
import { defineQuery, defineSignal, defineUpdate } from '@temporalio/workflow';

export type { BpmnIr, EngineState, Json, JsonObject, KeyBlock };

export const PROCESS_INSTANCE_WORKFLOW = 'bpmnProcessInstance';
export const TIMER_START_WORKFLOW = 'bpmnTimerStart';

/** Workflow id of a process instance (ADR 0001 section 4). */
export function processInstanceWorkflowId(processInstanceKey: string): string {
  if (!/^-?[0-9]+$/.test(processInstanceKey)) throw new TypeError(`process instance key must be a decimal string: ${processInstanceKey}`);
  return `pi-${processInstanceKey}`;
}

/** Search attributes the adapter sets, all Keyword (self-hosted SQL visibility allows 10). */
export const SEARCH_ATTRIBUTES = ['RfProcessDefinitionKey', 'RfBpmnProcessId', 'RfTenantId', 'RfParentProcessInstanceKey'] as const;
export type SearchAttributeName = (typeof SEARCH_ATTRIBUTES)[number];

/**
 * Temporal patch ids of this workflow. New interpreter code ships as a new pinned Worker Deployment Version; a patch id
 * exists only for an emergency fix to a live build, and each one lives here so ids stay unique and under the prefix.
 */
export const PATCH_ID_PREFIX = 'rice-flow.bpmn.';
export const BPMN_PATCH_IDS: Readonly<Record<string, string>> = Object.freeze({
  migratedJobs: `${PATCH_ID_PREFIX}migrated-jobs`,
  queuedUserTasks: `${PATCH_ID_PREFIX}queued-user-tasks`,
});

export interface ParentRef {
  readonly workflowId: string;
  readonly processInstanceKey: string;
  /** The parent's key for the call (the engine's `childKey`); the child instance has its own process instance key. */
  readonly childKey: string;
  /** The call activity element instance in the parent. */
  readonly elementInstanceKey: string;
  /** The root of the call hierarchy. */
  readonly rootProcessInstanceKey: string;
}

/**
 * Plan contract C8 input. The process instance key is `keyBlock.start` (the engine derives every other key from the
 * block), so the API allocates one block per instance and the workflow id is `pi-<keyBlock.start>`.
 */
export interface WorkflowClock {
  readonly revision?: number;
  readonly offsetMs?: number;
  readonly pinnedAtMs?: number | null;
}

export interface ProcessInstanceInput {
  readonly definitionKey: string;
  readonly irSha256: string;
  /** The definition version, for projection rows; the deployment service knows it when it starts the instance. */
  readonly processDefinitionVersion: number;
  readonly variables: JsonObject;
  readonly startEvent?: string;
  readonly startInstructions?: readonly { readonly elementId: string }[];
  readonly keyBlock: KeyBlock;
  /** Camunda tenant; `<default>` when omitted. */
  readonly tenantId?: string;
  readonly businessId?: string | null;
  readonly options?: EngineOptions;
  readonly clock?: WorkflowClock;
  readonly parent?: ParentRef;
  /** Set the `Rf*` search attributes on this instance and its children (default: worker's `searchAttributes` option). */
  readonly searchAttributes?: boolean;
  /** Set only by continue-as-new. */
  readonly resumed?: CarriedState;
}

/** A child instance the parent started: the engine's request and the workflow it runs as. */
export interface OpenChild {
  readonly request: ChildRequest;
  /** Unset until the child workflow started. */
  readonly workflowId?: string;
}

/**
 * Everything a run hands to its successor. Engine state holds timers (with their due time), subscriptions, user
 * tasks, incidents and the input dedupe window; the adapter adds only what it must issue again: open jobs and children.
 */
export interface CarriedState {
  readonly engine: EngineState;
  readonly runs: number;
  readonly jobs: readonly JobRequest[];
  /** The last failure taken of each job that the engine still knows, by job key: its `outcomeId`. */
  readonly failures?: Readonly<Record<string, string>>;
  readonly children: readonly OpenChild[];
  readonly businessId?: string | null;
  readonly clock?: { readonly revision?: number; readonly offsetMs: number; readonly pinnedAtMs: number | null };
}

export interface ProcessInstanceResult {
  readonly processInstanceKey: string;
  readonly outcome: 'completed' | 'terminated' | 'cancelled';
  readonly variables: Json;
}

export interface InputId {
  /** Caller chosen id; a repeated id is answered from the first delivery and never applied twice. */
  readonly inputId: string;
}
/**
 * A message for an open subscription. Sent with update-with-start for a message start event: while the new instance has
 * not started, the message is its start (its variables join the start variables) and the update is acknowledged once
 * the start event ran; `subscriptionId` is then the start subscription and not checked.
 */
export interface DeliverMessageInput extends InputId {
  readonly subscriptionId: string;
  readonly messageKey: string;
  readonly variables: JsonObject;
}
export interface CompleteUserTaskInput extends InputId {
  readonly userTaskKey: string;
  readonly variables: Json;
}
export interface SetVariablesInput extends InputId {
  readonly scopeKey: string;
  readonly variables: JsonObject;
  /** Set the variables in this scope only, never propagating to the scope that already holds them. */
  readonly local?: boolean;
}
export interface ModifyInput extends InputId {
  readonly plan: ModificationPlan;
}
export interface MigrateInput extends InputId {
  readonly plan: MigrationPlan;
  readonly targetDefinitionKey: string;
  readonly targetIrSha256: string;
  readonly targetProcessDefinitionVersion: number;
}
export interface ResolveIncidentInput extends InputId {
  readonly incidentKey: string;
}
export interface ActivateElementsInput extends InputId {
  readonly elementInstanceKey: string;
  readonly elements: readonly string[];
  readonly variables?: JsonObject;
  readonly cancelRemainingInstances?: boolean;
}
export interface AssignBusinessIdInput extends InputId {
  readonly businessId: string;
}
export interface AssignUserTaskInput extends InputId {
  readonly userTaskKey: string;
  readonly assignee: string;
  readonly allowOverride?: boolean;
}
export interface UnassignUserTaskInput extends InputId {
  readonly userTaskKey: string;
}
export interface UpdateUserTaskInput extends InputId {
  readonly userTaskKey: string;
  readonly changeset?: JsonObject;
}
export type SetClockInput = InputId & WorkflowClock;
export interface BroadcastSignalInput extends InputId {
  readonly name: string;
  readonly variables: Json;
}
export interface ChildFinishedInput extends InputId {
  readonly childKey: string;
  readonly outcome: 'completed' | 'failed';
  readonly payload: Json;
}

export interface UpdateAck {
  readonly accepted: true;
  /** The engine's projection sequence after the input was applied and its records were written. */
  readonly sequence: number;
}

export const deliverMessage = defineUpdate<UpdateAck, [DeliverMessageInput]>('deliverMessage');
export const completeUserTask = defineUpdate<UpdateAck, [CompleteUserTaskInput]>('completeUserTask');
export const setVariables = defineUpdate<UpdateAck, [SetVariablesInput]>('setVariables');
export const modify = defineUpdate<UpdateAck, [ModifyInput]>('modify');
export const migrate = defineUpdate<UpdateAck, [MigrateInput]>('migrate');
export const resolveIncident = defineUpdate<UpdateAck, [ResolveIncidentInput]>('resolveIncident');
export const activateElements = defineUpdate<UpdateAck, [ActivateElementsInput]>('activateElements');
export const suspend = defineUpdate<UpdateAck, [InputId]>('suspend');
export const resume = defineUpdate<UpdateAck, [InputId]>('resume');
export const assignBusinessId = defineUpdate<UpdateAck, [AssignBusinessIdInput]>('assignBusinessId');
export const assignUserTask = defineUpdate<UpdateAck, [AssignUserTaskInput]>('assignUserTask');
export const unassignUserTask = defineUpdate<UpdateAck, [UnassignUserTaskInput]>('unassignUserTask');
export const updateUserTask = defineUpdate<UpdateAck, [UpdateUserTaskInput]>('updateUserTask');
export const setClock = defineUpdate<UpdateAck, [SetClockInput]>('setClock');

export const broadcastSignal = defineSignal<[BroadcastSignalInput]>('broadcastSignal');
export const cancel = defineSignal<[InputId]>('cancel');
/** A child process instance reports its end to the parent's current run, which survives the parent's continue-as-new. */
export const childFinished = defineSignal<[ChildFinishedInput]>('childFinished');

export const elementInstancesQuery = defineQuery<Json>('elementInstances');
export const variablesQuery = defineQuery<Json>('variables');
export const tokensQuery = defineQuery<Json>('tokens');
/** The commands the engine returned in this run, in order; registered only with the `commandLog` option (tests). */
export const commandLogQuery = defineQuery<readonly EngineCommand[]>('commandLog');
export const stateQuery = defineQuery<{ readonly engine: EngineState; readonly runs: number }>('state');
