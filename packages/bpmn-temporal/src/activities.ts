// Activities the process instance workflow calls by name. Runtime services (plan unit U12, contract C7) implement them;
// this package only declares their shapes, so it never imports the store or runtime services at run time.
import type { BpmnIr, ChildRequest, DecisionRequest, JobRequest, Json, KeyBlock, ProjectionRecord, Subscription } from './contracts.js';

export interface LoadDefinitionInput {
  readonly definitionKey: string;
  readonly irSha256: string;
}

export interface JobActivityInput {
  readonly processInstanceKey: string;
  readonly workflowId: string;
  readonly tenantId?: string;
  readonly job: JobRequest;
}

/**
 * How a job ended. `failed` carries the retries left after the failure: the reducer raises an incident at zero.
 * `error` is a BPMN error thrown by the worker (`errorCode`, optional `errorMessage` and variables).
 */
export type JobOutcome =
  | { readonly outcome: 'completed'; readonly variables: Json }
  | { readonly outcome: 'failed'; readonly retries: number; readonly errorMessage?: string; readonly variables?: Json }
  | { readonly outcome: 'error'; readonly errorCode: string; readonly errorMessage?: string; readonly variables?: Json };

export interface DecisionActivityInput {
  readonly processInstanceKey: string;
  readonly tenantId?: string;
  readonly request: DecisionRequest;
}

export interface ProjectionBatch {
  readonly processInstanceKey: string;
  readonly workflowId: string;
  readonly tenantId?: string;
  /** Strictly increasing per process instance across runs; the store ignores a sequence it has already applied. */
  readonly sequence: number;
  readonly records: readonly ProjectionRecord[];
  /** Subscriptions opened and closed since the previous batch; the router drains buffered messages for opened ones. */
  readonly opened: readonly Subscription[];
  readonly closed: readonly string[];
}

export interface PrepareChildInput {
  readonly tenantId?: string;
  readonly parentDefinitionKey: string;
  readonly child: ChildRequest;
}

export interface PreparedChild {
  readonly definitionKey: string;
  readonly irSha256: string;
  readonly keyBlock: KeyBlock;
}

export interface AllocateInstanceInput {
  readonly tenantId?: string;
  readonly definitionKey: string;
}

export interface AllocatedInstance {
  readonly processInstanceKey: string;
  readonly keyBlock: KeyBlock;
}

export interface BroadcastInput {
  readonly processInstanceKey: string;
  readonly tenantId?: string;
  readonly payload: Json;
}

/**
 * The activity names, as registered on the worker. Contract notes for implementers:
 * - `rf.loadDefinition` refuses an IR whose canonical hash differs from `irSha256`.
 * - `rf.job` completes asynchronously and is idempotent on `jobKey`: after the workflow continues as new it schedules
 *   every open job again, and the broker keeps the job row and its lease, replacing only the task token.
 * - `rf.project` runs as a local activity and is idempotent on `(processInstanceKey, sequence)`.
 */
export interface BpmnInstanceActivities {
  'rf.loadDefinition'(input: LoadDefinitionInput): Promise<BpmnIr>;
  'rf.job'(input: JobActivityInput): Promise<JobOutcome>;
  'rf.decision'(input: DecisionActivityInput): Promise<Json>;
  'rf.project'(input: ProjectionBatch): Promise<void>;
  'rf.prepareChild'(input: PrepareChildInput): Promise<PreparedChild>;
  'rf.allocateInstance'(input: AllocateInstanceInput): Promise<AllocatedInstance>;
  'rf.broadcastSignal'(input: BroadcastInput): Promise<void>;
  'rf.publishMessage'(input: BroadcastInput): Promise<void>;
}

/** Input of a native job: a Temporal activity of type `job.type` on `job.taskQueue`, written with any Temporal SDK. */
export interface NativeJobInput {
  readonly jobKey: string;
  readonly processInstanceKey: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly variables: Json;
}
