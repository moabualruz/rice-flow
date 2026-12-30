// Activities the process instance workflow calls by name: plan contract C8, implemented by runtime services (U12,
// contract C7). The dependency points down (runtime services and the store build on this package), so these shapes live
// here and the implementations import them; this package never imports the store or runtime services.
import type { BpmnIr } from '@moabualruz/rice-flow-bpmn';
import type { ChildRequest, DecisionRequest, EngineOptions, JobRequest, Json, JsonObject, KeyBlock, ProjectionRecord, Subscription } from '@moabualruz/rice-flow-bpmn-runtime';

import type { WorkflowClock } from './definitions.js';

/** Camunda's default tenant id, used when an instance carries none. */
export const DEFAULT_TENANT = '<default>';

export interface LoadDefinitionInput {
  readonly definitionKey: string;
  readonly irSha256: string;
}

/** The instance context every activity that writes rows needs. */
export interface InstanceContext {
  readonly processInstanceKey: string;
  readonly tenantId: string;
  readonly definitionKey: string;
  readonly processDefinitionVersion?: number;
  readonly rootProcessInstanceKey?: string | null;
  readonly businessId?: string | null;
}

/** `rf.job`: the engine's job request plus the instance context. */
export interface JobActivityInput extends InstanceContext {
  readonly job: JobRequest;
}

/**
 * How a job ended. `failed` carries the retries left after the failure: the engine raises an incident at zero.
 * `error` is a BPMN error thrown by the worker (`errorCode`, optional `errorMessage` and variables). A broker that may
 * deliver an outcome again sends its `outcomeId`: the workflow takes each one once and then runs the job again.
 */
export type JobOutcome = { readonly outcomeId?: string } & (
  | { readonly outcome: 'completed'; readonly variables: JsonObject }
  | { readonly outcome: 'failed'; readonly retries: number; readonly errorMessage?: string; readonly variables?: JsonObject }
  | { readonly outcome: 'error'; readonly errorCode: string; readonly errorMessage?: string; readonly variables?: JsonObject }
);

/** `rf.decision`: evaluate a deployed decision; `now` is workflow time. */
export interface DecisionActivityInput {
  readonly requestId: string;
  readonly tenantId: string;
  readonly decisionId: string;
  /** A pinned definition takes precedence over the deployment binding. Otherwise the latest version is used. */
  readonly decisionDefinitionKey?: string;
  readonly binding?: { readonly mode: 'deployment' };
  readonly variables: JsonObject;
  readonly now: string;
  readonly processInstanceKey?: string | null;
  readonly processDefinitionKey?: string | null;
  readonly elementInstanceKey?: string | null;
  readonly rootProcessInstanceKey?: string | null;
  readonly businessId?: string | null;
}

export interface DecisionActivityResult {
  readonly decisionEvaluationKey: string;
  readonly output: Json;
  /** Set when evaluation failed; the engine raises a DECISION_EVALUATION_ERROR incident. */
  readonly failure?: string;
}

/** The store's `ApplyContext` (contract C6): what one batch of records needs beyond the records. */
export interface ProjectionContext {
  /** Workflow time of the batch (ISO 8601). */
  readonly at: string;
  readonly tenantId: string;
  readonly processDefinitionKey: string;
  /** The definition's bpmnProcessId. */
  readonly processDefinitionId: string;
  readonly processDefinitionVersion: number;
  readonly processDefinitionName?: string | null;
  readonly processDefinitionVersionTag?: string | null;
  readonly parentProcessInstanceKey?: string | null;
  readonly parentElementInstanceKey?: string | null;
  readonly rootProcessInstanceKey?: string | null;
  readonly businessId?: string | null;
}

/** A subscription with the instance context the correlation table stores (contract C6 `Subscription`). */
export interface ContextSubscription extends Subscription {
  readonly tenantId: string;
  readonly processDefinitionKey: string;
  readonly bpmnProcessId: string;
  readonly processDefinitionName?: string | null;
  readonly processDefinitionVersion?: number | null;
  readonly rootProcessInstanceKey?: string | null;
  readonly businessId?: string | null;
}

/**
 * `rf.project`: one loop turn's engine records (each with its own strictly increasing `sequence`, so the store's apply is
 * idempotent per record), the subscriptions opened and closed in the turn.
 */
export interface ProjectionBatch {
  readonly records: readonly ProjectionRecord[];
  readonly context: ProjectionContext;
  readonly opened?: readonly ContextSubscription[];
  /** Subscription ids. */
  readonly closed?: readonly string[];
}

/** A buffered message an opened subscription drained; the workflow applies it as a message event. */
export interface DrainedMessage {
  readonly subscriptionId: string;
  readonly message: { readonly messageKey: string; readonly variables?: Json; readonly [field: string]: Json | undefined };
}

export interface ProjectionResult {
  readonly applied: number;
  readonly skipped: number;
  readonly drained: readonly DrainedMessage[];
}

export interface PrepareChildInput {
  readonly tenantId: string;
  readonly parentDefinitionKey: string;
  readonly child: ChildRequest;
}

/** The called definition and a key block for the child; the child's process instance key is `keyBlock.start`. */
export interface PreparedChild {
  readonly definitionKey: string;
  readonly irSha256: string;
  readonly bpmnProcessId: string;
  readonly processDefinitionVersion: number;
  readonly keyBlock: KeyBlock;
  readonly options?: EngineOptions;
}

export interface AllocateInstanceInput {
  readonly tenantId: string;
  readonly definitionKey: string;
}

/** A new instance's key block (`processInstanceKey` is `keyBlock.start`) and the definition version it runs. */
export interface AllocatedInstance {
  readonly clock?: WorkflowClock;
  readonly processInstanceKey: string;
  readonly keyBlock: KeyBlock;
  readonly processDefinitionVersion: number;
}

export interface AllocateKeysInput {
  readonly processInstanceKey: string;
  readonly count: number;
}

export interface BroadcastInput {
  readonly processInstanceKey: string;
  readonly tenantId: string;
  readonly payload: Json;
}

/** `rf.juelBean`: evaluate a JUEL bean property read or method call outside the workflow task so I/O stays deterministic. */
export interface JuelBeanActivityInput {
  readonly processInstanceKey: string;
  readonly tenantId: string;
  readonly definitionKey: string;
  readonly bean: string;
  readonly operation: 'get' | 'invoke';
  readonly property?: string;
  readonly method?: string;
  readonly args?: readonly Json[];
}

export type JuelBeanActivityResult = { readonly ok: true; readonly value: Json } | { readonly ok: false; readonly code: string; readonly message: string };

/**
 * The activity names, as registered on the worker. Contract notes for implementers:
 * - `rf.loadDefinition` refuses an IR whose canonical hash differs from `irSha256`.
 * - `rf.job` completes asynchronously and is idempotent on `jobKey`: a rescheduled job (retry, continue-as-new) keeps
 *   its row and lease and rebinds only the task token.
 * - `rf.project` runs as a local activity and must never wait for an update to the calling workflow.
 * - `rf.allocateKeys` returns a `{ start, end }` block; `rf.allocateInstance` a block whose `start` is the new
 *   instance key, with the definition version.
 */
export interface BpmnInstanceActivities {
  'rf.loadDefinition'(input: LoadDefinitionInput): Promise<BpmnIr>;
  'rf.job'(input: JobActivityInput): Promise<JobOutcome>;
  'rf.decision'(input: DecisionActivityInput): Promise<DecisionActivityResult>;
  'rf.project'(input: ProjectionBatch): Promise<ProjectionResult>;
  'rf.prepareChild'(input: PrepareChildInput): Promise<PreparedChild>;
  'rf.allocateInstance'(input: AllocateInstanceInput): Promise<AllocatedInstance>;
  'rf.allocateKeys'(input: AllocateKeysInput): Promise<KeyBlock>;
  'rf.broadcastSignal'(input: BroadcastInput): Promise<void>;
  'rf.publishMessage'(input: BroadcastInput): Promise<void>;
  'rf.juelBean'?(input: JuelBeanActivityInput): Promise<JuelBeanActivityResult>;
}

/** Input of a native job: a Temporal activity of type `job.type` on `job.taskQueue`, written with any Temporal SDK. */
export interface NativeJobInput {
  readonly jobKey: string;
  readonly processInstanceKey: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly variables: JsonObject;
}

export type { DecisionRequest };
