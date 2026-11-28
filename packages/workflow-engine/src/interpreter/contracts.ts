import type { DecisionResult } from '@moabualruz/rice-flow-decision-engine';
import type { TypedBinding, WorkflowModel, WorkflowNode } from '@moabualruz/rice-flow-model';
import type { ArchiveChunk, ArchiveDescriptor, ArchiveKind } from '../history/archive.js';
import type { WorkerContract } from '../history/compatibility.js';
import type { MessageProjection } from '../messaging/handlers.js';

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
export type Values = Readonly<Record<string, Json>>;
export type FailureClass = 'validation' | 'denied' | 'transient' | 'unknown-effect' | 'permanent' | 'cancelled';
export type Disposition = 'successful' | 'held' | 'escalated' | 'cancelled' | 'failed';
export interface Ref {
  readonly id: string;
  readonly version: string;
}
export interface ReleaseRef {
  readonly modelId: string;
  readonly release: string;
  readonly semanticHash: string;
}
export interface ExecutionIdentity {
  readonly caseId: string;
  readonly environment: 'demo' | 'test' | 'live';
  readonly tenantId: string;
  readonly generation: number;
  readonly bindingRef: string;
}
export interface RetryBudget {
  readonly startToCloseMs: number;
  readonly scheduleToCloseMs: number;
  readonly heartbeatMs: number;
  readonly maximumAttempts: number;
  readonly initialIntervalMs: number;
  readonly maximumIntervalMs: number;
  readonly nonRetryableErrorTypes: readonly string[];
}
export interface OperationRegistration {
  readonly ref: Ref;
  readonly requestSchema: Ref;
  readonly resultSchema: Ref;
  readonly outputs: readonly { readonly name: string; readonly type: TypedBinding['type']; readonly nullable: boolean; readonly values?: readonly string[] }[];
  readonly contexts: readonly ('action' | 'compensation')[];
  readonly effect: 'pure' | 'authorized-read' | 'protection' | 'reservation' | 'commitment' | 'reconciliation';
  readonly retry: RetryBudget;
  readonly authorityContractRef: string;
}
export interface WorkflowRelease {
  readonly ref: ReleaseRef;
  readonly model: WorkflowModel;
  readonly lineageRef: string;
  readonly reviewRef: string;
}
/** Immutable execution dependency closure, resolved by an actual registered domain activity. */
export interface ExecutionBundle {
  readonly identity: ExecutionIdentity;
  readonly root: ReleaseRef;
  readonly releases: readonly WorkflowRelease[];
  readonly catalog: { readonly ref: Ref; readonly sha256: string; readonly operations: readonly OperationRegistration[] };
  readonly inputSchema: Ref;
  readonly inputSchemas: readonly Ref[];
  readonly profileSha256: string;
  readonly interpreterVersion: 'rice-flow-temporal-interpreter-v1';
  readonly initial: Values;
  readonly inputEvidenceRef: string;
  readonly decisions: readonly {
    readonly ref: Extract<WorkflowNode, { kind: 'decision' }>['decision'];
    readonly evaluator: DecisionResult['evaluator'];
    readonly profile: DecisionResult['profile'];
    readonly conformanceRef: string;
  }[];
  readonly controlRetry: RetryBudget;
  readonly activationRef: string;
  readonly releaseArchives?: readonly {
    readonly ref: ReleaseRef;
    readonly descriptor: ArchiveDescriptor;
    readonly subflows: readonly ReleaseRef[];
    readonly lineageRef: string;
    readonly reviewRef: string;
  }[];
  readonly workerContract?: WorkerContract;
}
export interface ArchivedExecutionBundle {
  readonly kind: 'archived-execution-bundle';
  readonly descriptor: ArchiveDescriptor;
  readonly controlRetry: RetryBudget;
}
export interface NodeContext {
  readonly execution: ExecutionIdentity;
  readonly release: ReleaseRef;
  readonly nodeId: string;
  readonly path: readonly string[];
  readonly executionKey: string;
}
export interface ActivityContext extends NodeContext {
  readonly inputEvidenceRef: string;
  readonly catalog: Ref;
  readonly catalogSha256: string;
  readonly interpreterVersion: string;
}
export interface OperationRequest {
  readonly context: ActivityContext;
  readonly operation: Ref;
  readonly logicalActionId: string;
  readonly inputs: Values;
  readonly potentialCompensationRefs: readonly string[];
  readonly effectRef?: string;
}
export interface OperationOutcome {
  readonly disposition: 'completed' | 'denied' | 'transient' | 'unknown-effect' | 'permanent' | 'cancelled' | 'validation';
  readonly logicalActionId: string;
  readonly operationRef: string;
  readonly evidenceRef: string;
  readonly authorizationRef: string;
  readonly effect: 'none' | 'confirmed' | 'unknown';
  readonly effectRef: string | null;
  readonly outputs: Values;
  readonly reasonCodes: readonly string[];
}
export interface DecisionOutcome {
  readonly disposition: 'permit' | 'deny' | 'unknown' | 'conflict' | 'error' | 'require-evidence' | 'hold';
  readonly decisionRef: Extract<WorkflowNode, { kind: 'decision' }>['decision'];
  readonly decisionId: string;
  readonly factsSha256: string;
  readonly evaluatedAt: string;
  readonly evaluator: DecisionResult['evaluator'];
  readonly profile: DecisionResult['profile'];
  readonly evidenceRef: string;
  readonly outputs: Values;
  readonly reasonCodes: readonly string[];
  readonly ruleTraceRefs: readonly string[];
}
export interface DeadlineEvidence {
  readonly instant: string;
  readonly sourceRef: string;
  readonly policyRef: string;
  readonly sourceZone: string;
  readonly uncertaintyMs: number;
  readonly derivationSha256: string;
}
export interface WaitBinding {
  readonly taskRef: string;
  readonly generation: number;
  readonly deadline: DeadlineEvidence;
}
export interface EventOutcome {
  readonly disposition: 'accepted' | 'unmatched' | 'late' | 'rejected' | 'duplicate';
  readonly receiptRef: string;
  readonly taskRef: string;
  readonly generation: number;
  readonly evidenceRef: string;
  readonly outputs: Values;
  readonly reasonCodes: readonly string[];
}
export interface EffectObservation {
  readonly logicalActionId: string;
  readonly disposition: 'confirmed' | 'no-effect' | 'unknown';
  readonly effectRef: string | null;
  readonly evidenceRef: string;
  readonly operationRef: string;
  readonly outputs: Values;
}
export interface Completion {
  readonly disposition: Disposition;
  readonly operationRef: string;
  readonly evidenceRef: string;
  readonly unresolvedRefs: readonly string[];
  readonly reasonCodes: readonly string[];
}
/** No provider/domain authority is installed by the interpreter. All calls are official activities in production. */
export interface InterpreterActivities {
  loadWorkflowExecution(input: WorkflowExecutionInput): Promise<ExecutionBundle | ArchivedExecutionBundle>;
  readWorkflowArchiveChunk(input: { readonly descriptor: ArchiveDescriptor; readonly index: number }): Promise<ArchiveChunk>;
  beginWorkflowArchive(input: {
    readonly identity: ExecutionIdentity;
    readonly kind: ArchiveKind;
    readonly payloadSha256: string;
    readonly bytes: number;
    readonly chunkSha256: readonly string[];
  }): Promise<{ readonly uploadRef: string; readonly evidenceRef: string }>;
  stageWorkflowArchiveChunk(input: {
    readonly uploadRef: string;
    readonly index: number;
    readonly text: string;
    readonly sha256: string;
  }): Promise<{ readonly evidenceRef: string }>;
  sealWorkflowArchive(input: { readonly uploadRef: string }): Promise<ArchiveDescriptor>;
  workflowMessageStatus(input: { readonly identity: ExecutionIdentity; readonly receiptRef: string }): Promise<MessageProjection>;
  loadWorkflowInboxPage(input: {
    readonly identity: ExecutionIdentity;
    readonly taskRef: string | null;
    readonly taskGeneration: number | null;
    readonly afterRef: string;
    readonly max: number;
  }): Promise<{ readonly receiptRefs: readonly string[]; readonly cursorRef: string; readonly evidenceRef: string }>;
  invokeWorkflowOperation(input: OperationRequest): Promise<OperationOutcome>;
  evaluateWorkflowDecision(input: {
    readonly context: ActivityContext;
    readonly decision: Extract<WorkflowNode, { kind: 'decision' }>['decision'];
    readonly facts: Values;
  }): Promise<DecisionOutcome>;
  deriveWorkflowDeadline(input: {
    readonly context: ActivityContext;
    readonly policy: Extract<WorkflowNode, { kind: 'timer' }>['deadline'];
    readonly facts: Values;
  }): Promise<DeadlineEvidence>;
  openWorkflowWait(input: { readonly context: ActivityContext; readonly event: Ref; readonly correlation: Json; readonly deadline: DeadlineEvidence }): Promise<WaitBinding>;
  applyWorkflowEvent(input: {
    readonly context: ActivityContext;
    readonly event: Ref;
    readonly correlation: Json;
    readonly wait: WaitBinding;
    readonly receiptRef: string;
  }): Promise<EventOutcome>;
  registerWorkflowCompensation(input: {
    readonly context: ActivityContext;
    readonly operation: Ref;
    readonly logicalActionId: string;
    readonly compensationLogicalId: string;
    readonly inputs: Values;
    readonly deferredInputs: readonly TypedBinding[];
  }): Promise<{ readonly obligationRef: string; readonly evidenceRef: string }>;
  prepareWorkflowSubflow(input: {
    readonly context: ActivityContext;
    readonly model: ReleaseRef;
    readonly inputs: Values;
    readonly ownership: 'inline' | 'child-workflow';
  }): Promise<{ readonly identity: ExecutionIdentity; readonly initialFactsRef: string; readonly evidenceRef: string }>;
  readWorkflowSubflowCompletion(input: {
    readonly context: ActivityContext;
    readonly childWorkflowId: string;
    readonly firstExecutionRunId: string;
    readonly input: WorkflowExecutionInput;
  }): Promise<{ readonly childWorkflowId: string; readonly firstExecutionRunId: string; readonly evidenceRef: string; readonly completion: Completion | null }>;
  reconcileWorkflowAction(input: { readonly context: ActivityContext; readonly logicalActionId: string; readonly reason: FailureClass }): Promise<EffectObservation>;
  recordWorkflowNode(input: { readonly context: ActivityContext; readonly record: NodeRecord }): Promise<{ readonly evidenceRef: string }>;
  finalizeWorkflow(input: {
    readonly identity: ExecutionIdentity;
    readonly release: ReleaseRef;
    readonly requested: Disposition;
    readonly startedActionIds: readonly string[];
    readonly compensationRefs: readonly string[];
    readonly traceRefs: readonly string[];
    readonly outstandingWaitRefs: readonly string[];
    readonly childWorkflowIds: readonly string[];
    readonly childExecutionRefs: readonly { readonly workflowId: string; readonly firstExecutionRunId: string | null }[];
  }): Promise<Completion>;
}
export interface WorkflowExecutionInput {
  readonly identity: ExecutionIdentity;
  readonly release: ReleaseRef;
  readonly initialFactsRef: string;
  readonly checkpoint?: Checkpoint;
  readonly checkpointRef?: ArchiveDescriptor;
  readonly depth?: number;
}
export interface NodeRecord {
  readonly executionKey: string;
  readonly nodeId: string;
  readonly route: string;
  readonly outputs: Values;
  readonly evidenceRefs: readonly string[];
  readonly failure: FailureClass | null;
  readonly terminal: Disposition | null;
  readonly target: string | null;
}
export interface StartedAction {
  readonly context: ActivityContext;
  readonly logicalActionId: string;
  readonly effect: 'none' | 'confirmed' | 'unknown';
  readonly effectRef: string | null;
  readonly evidenceRef: string;
  readonly compensationRefs: readonly string[];
}
export interface CompensationRegistration {
  readonly context: ActivityContext;
  readonly targetNodeId: string;
  readonly targetPath: readonly string[];
  readonly logicalActionId: string;
  readonly compensationLogicalId: string;
  readonly obligationRef: string;
  readonly operation: Ref;
  readonly inputs: Values;
  readonly deferredInputs: readonly TypedBinding[];
  readonly completed: boolean;
}
/** Internal serialized interpreter frames, never another authored model or business authority. */
export interface WalkContinuation {
  readonly release: ReleaseRef;
  readonly path: readonly string[];
  readonly initial: Values;
  readonly inputEvidenceRef: string;
  readonly depth: number;
  readonly start: string;
  readonly stops: readonly string[];
  readonly capture: readonly FailureClass[];
  cursor: string;
  visited: string[];
  outputs: Record<string, Values>;
  result: { readonly terminal: Disposition | null; readonly boundary: string | null } | null;
}
export interface ParallelContinuation {
  readonly release: ReleaseRef;
  readonly path: readonly string[];
  readonly nodeId: string;
  readonly branchOrder: readonly string[];
  branches: ({ readonly branch: string; readonly outputs: Record<string, Values>; readonly terminal: Disposition | null; readonly boundary: string | null } | null)[];
  failure: FailureClass | null;
}
export interface RepeatContinuation {
  readonly release: ReleaseRef;
  readonly path: readonly string[];
  readonly nodeId: string;
  readonly deadline: DeadlineEvidence;
  iteration: number;
  outputs: Record<string, Values>;
  exited: boolean;
  terminal: Disposition | null;
}
export interface SubflowContinuation {
  readonly release: ReleaseRef;
  readonly path: readonly string[];
  readonly nodeId: string;
  readonly model: ReleaseRef;
  readonly initial: Values;
  readonly ownership: 'inline' | 'child-workflow';
  readonly binding: { readonly identity: ExecutionIdentity; readonly initialFactsRef: string; readonly evidenceRef: string };
  readonly childWorkflowId: string | null;
  childStartRequested: boolean;
  childStarted: boolean;
  firstExecutionRunId: string | null;
  completion: Completion | null;
}
export interface ContinuationFrames {
  readonly version: 'rice-flow-workflow-continuation-frames-v1';
  readonly walks: Readonly<Record<string, WalkContinuation>>;
  readonly parallels: Readonly<Record<string, ParallelContinuation>>;
  readonly repeats: Readonly<Record<string, RepeatContinuation>>;
  readonly subflows: Readonly<Record<string, SubflowContinuation>>;
  readonly deadlines: Readonly<Record<string, DeadlineEvidence>>;
}
export interface Checkpoint {
  readonly version: 'rice-flow-workflow-checkpoint-v1';
  readonly identity: ExecutionIdentity;
  readonly release: ReleaseRef;
  readonly cursor: string;
  readonly dependencyDigest: string;
  readonly records: Readonly<Record<string, NodeRecord>>;
  readonly outputs: Readonly<Record<string, Values>>;
  readonly started: readonly StartedAction[];
  readonly compensations: readonly CompensationRegistration[];
  readonly pendingReceiptRefs: readonly string[];
  readonly appliedReceiptRefs: readonly string[];
  readonly traceRefs: readonly string[];
  readonly durableInboxCursorRef: string;
  readonly digest: string;
  readonly waits?: Readonly<Record<string, WaitBinding>>;
  readonly frames?: ContinuationFrames;
}
/** These primitives are supplied directly by @temporalio/workflow, never by a second scheduler. */
export interface InterpreterIO {
  readonly activities: InterpreterActivities;
  operation(registration: OperationRegistration, input: OperationRequest): Promise<OperationOutcome>;
  now(): number;
  sleep(ms: number): Promise<void>;
  condition(predicate: () => boolean, ms: number): Promise<boolean>;
  withDeadline<T>(ms: number, body: () => Promise<T>): Promise<T>;
  scope<T>(body: () => Promise<T>): { readonly run: () => Promise<T>; readonly cancel: () => void };
  nonCancellable<T>(body: () => Promise<T>): Promise<T>;
  child(input: WorkflowExecutionInput): Promise<Completion>;
  startChild?(input: WorkflowExecutionInput, workflowId: string): Promise<{ readonly workflowId: string; readonly firstExecutionRunId: string }>;
  cancelChild?(workflowId: string): Promise<void>;
  shouldContinue(): boolean;
  continue(input: WorkflowExecutionInput, snapshot: () => Checkpoint): Promise<never>;
  cancelled(error: unknown): boolean;
  continuing(error: unknown): boolean;
  /** Patch-gated: a receipt that arrives while the bounded buffer is full still wakes the waiter to page the durable inbox. */
  readonly wakeOnFullInbox?: boolean;
}

export class InterpreterFault extends Error {
  constructor(
    readonly failureClass: FailureClass,
    readonly code: string,
  ) {
    super(code);
    this.name = 'InterpreterFault';
  }
}
export const unavailableInterpreterActivities: InterpreterActivities = {
  loadWorkflowExecution: unavailable,
  invokeWorkflowOperation: unavailable,
  evaluateWorkflowDecision: unavailable,
  deriveWorkflowDeadline: unavailable,
  openWorkflowWait: unavailable,
  applyWorkflowEvent: unavailable,
  registerWorkflowCompensation: unavailable,
  reconcileWorkflowAction: unavailable,
  recordWorkflowNode: unavailable,
  finalizeWorkflow: unavailable,
  prepareWorkflowSubflow: unavailable,
  readWorkflowSubflowCompletion: unavailable,
  readWorkflowArchiveChunk: unavailable,
  beginWorkflowArchive: unavailable,
  stageWorkflowArchiveChunk: unavailable,
  sealWorkflowArchive: unavailable,
  workflowMessageStatus: unavailable,
  loadWorkflowInboxPage: unavailable,
};
async function unavailable(): Promise<never> {
  throw new InterpreterFault('validation', 'workflow.actual-domain-installation-unavailable');
}
