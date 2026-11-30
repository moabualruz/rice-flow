// Plan contract C8: the workflow surface of one BPMN process instance. Portable: official workflow APIs and types only,
// so both the workflow bundle and clients import the same definitions.
import { defineQuery, defineSignal, defineUpdate } from '@temporalio/workflow';
import type { BpmnIr, ChildRequest, EngineState, JobRequest, Json, KeyBlock, MigrationPlan, ModificationPlan, Subscription } from './contracts.js';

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
export const BPMN_PATCH_IDS: Readonly<Record<string, string>> = Object.freeze({});

export interface ParentRef {
  readonly workflowId: string;
  readonly processInstanceKey: string;
  readonly childKey: string;
}

export interface ProcessInstanceInput {
  readonly processInstanceKey: string;
  readonly definitionKey: string;
  readonly irSha256: string;
  readonly variables: Json;
  readonly startEvent?: string;
  readonly keyBlock: KeyBlock;
  readonly tenantId?: string;
  readonly parent?: ParentRef;
  /** Set only by continue-as-new. */
  readonly resumed?: CarriedState;
}

/** Everything a run hands to its successor: reducer state plus what the adapter must re-arm or remember. */
export interface CarriedState {
  readonly engine: EngineState;
  readonly sequence: number;
  readonly runs: number;
  readonly seenInputs: readonly string[];
  readonly timers: readonly { readonly timerId: string; readonly at: string }[];
  readonly jobs: readonly JobRequest[];
  readonly children: readonly ChildRequest[];
  readonly subscriptions: readonly Subscription[];
  readonly userTasks: readonly string[];
  readonly incidents: readonly string[];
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
export interface DeliverMessageInput extends InputId {
  readonly subscriptionId: string;
  readonly messageKey: string;
  readonly variables: Json;
}
export interface CompleteUserTaskInput extends InputId {
  readonly userTaskKey: string;
  readonly variables: Json;
}
export interface SetVariablesInput extends InputId {
  readonly scopeKey: string;
  readonly variables: Json;
}
export interface ModifyInput extends InputId {
  readonly plan: ModificationPlan;
}
export interface MigrateInput extends InputId {
  readonly plan: MigrationPlan;
  readonly targetDefinitionKey: string;
  readonly targetIrSha256: string;
}
export interface ResolveIncidentInput extends InputId {
  readonly incidentKey: string;
}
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
  /** The projection sequence after the input was applied. */
  readonly sequence: number;
}

export const deliverMessage = defineUpdate<UpdateAck, [DeliverMessageInput]>('deliverMessage');
export const completeUserTask = defineUpdate<UpdateAck, [CompleteUserTaskInput]>('completeUserTask');
export const setVariables = defineUpdate<UpdateAck, [SetVariablesInput]>('setVariables');
export const modify = defineUpdate<UpdateAck, [ModifyInput]>('modify');
export const migrate = defineUpdate<UpdateAck, [MigrateInput]>('migrate');
export const resolveIncident = defineUpdate<UpdateAck, [ResolveIncidentInput]>('resolveIncident');

export const broadcastSignal = defineSignal<[BroadcastSignalInput]>('broadcastSignal');
export const cancel = defineSignal<[InputId]>('cancel');
/** A child process instance reports its end to the parent's current run, which survives the parent's continue-as-new. */
export const childFinished = defineSignal<[ChildFinishedInput]>('childFinished');

export const elementInstancesQuery = defineQuery<Json>('elementInstances');
export const variablesQuery = defineQuery<Json>('variables');
export const tokensQuery = defineQuery<Json>('tokens');
export const stateQuery = defineQuery<{ readonly engine: EngineState; readonly sequence: number; readonly runs: number }>('state');

export type { BpmnIr };
