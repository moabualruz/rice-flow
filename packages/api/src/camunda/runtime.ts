// The port the `/v2` command endpoints call: deployments, process instances, jobs, messages, signals, user tasks,
// incidents, decisions and the clock. The runtime services package (plan C7) implements it over Temporal and the store.
// Results are plain data; the API serializes them in Camunda's exact field order. A refused command throws a
// CamundaRejection whose reason is the engine sentence; `reasons` holds the exact texts so every implementation produces
// byte-identical errors.
import type { MigrationPlan, ModificationPlan } from '@moabualruz/rice-flow-bpmn-runtime';
import type { RejectionCode } from './problem.js';

export class CamundaRejection extends Error {
  readonly command: string;
  readonly code: RejectionCode;
  readonly reason: string;
  constructor(command: string, code: RejectionCode, reason: string) {
    super(`Command '${command}' rejected with code '${code}': ${reason}`);
    this.name = 'CamundaRejection';
    this.command = command;
    this.code = code;
    this.reason = reason;
  }
}

/** Engine rejection sentences observed on Camunda 8.10.12 (golden fixtures). */
export const reasons = {
  processDefinitionIdNotFound: (id: string) => `Expected to find process definition with process ID '${id}', but none found`,
  processDefinitionKeyNotFound: (key: string) => `Expected to find process definition with key '${key}', but none found`,
  processInstanceNotFound: (key: string) => `Expected to cancel a process instance with key '${key}', but no such process was found`,
  modifyNotFound: (key: string) => `Expected to modify process instance with key '${key}', but no such process was found`,
  migrateNotFound: (key: string) => `Expected to migrate process instance with key '${key}', but no such process was found`,
  adHocNotFound: (key: string) => `Expected to activate activities for ad-hoc sub-process with key '${key}', but no such ad-hoc sub-process was found`,
  suspendNotFound: (key: string) => `Expected to suspend a process instance with key '${key}', but no such process was found`,
  alreadySuspended: (key: string) => `Expected to suspend a process instance with key '${key}', but it is already suspended`,
  resumeNotFound: (key: string) => `Expected to resume a process instance with key '${key}', but no such process was found`,
  notSuspended: (key: string) => `Expected to resume a process instance with key '${key}', but it is not currently suspended`,
  deleteStillActive: (key: string) => `Expected to delete history for process instance with key '${key}', but it is still active.`,
  businessIdNotFound: (key: string) => `Expected to assign a business id to process instance with key '${key}', but no such process instance was found`,
  businessIdAlreadyAssigned: (key: string) => `Expected to assign a business id to process instance with key '${key}', but it already has a business id assigned`,
  jobNotFound: (action: 'complete' | 'fail' | 'update', key: string) => `Expected to ${action} job with key '${key}', but no such job was found`,
  jobErrorNotFound: (key: string) => `Expected to throw an error for job with key '${key}', but no such job was found`,
  incidentNotFound: (key: string) => `Expected to resolve incident with key '${key}', but no such incident was found`,
  userTaskNotFound: (action: 'complete' | 'assign' | 'update' | 'claim', key: string) => `Expected to ${action} user task with key '${key}', but no such user task was found`,
  subscriptionNotFound: (name: string, correlationKey: string) =>
    `Expected to find subscription for message with name '${name}' and correlation key '${correlationKey}', but none was found.`,
  messageAlreadyPublished: (messageId: string) => `Expected to publish a new message with id '${messageId}', but a message with that id was already published`,
  decisionIdNotFound: (id: string) => `Expected to evaluate decision '${id}', but no decision found for id '${id}'`,
  resourceNotFound: (key: string) => `Expected to delete resource but no resource found with key \`${key}\``,
  deleteDraining: (key: string) => `Expected to delete process definition with key \`${key}\`, but it is already being deleted.`,
  createOnDraining: (id: string, version: number, key: string) =>
    `Expected to create instance of process with ID '${id}' and version ${version} (key ${key}), but it is being deleted`,
  conditionalProcessNotFound: (key: string) => `Expected to evaluate conditional for process definition key '${key}', but no such process was found.`,
} as const;

export interface DeploymentResource {
  readonly name: string;
  readonly content: Buffer;
}

export interface DeployedProcess {
  readonly processDefinitionId: string;
  readonly processDefinitionVersion: number;
  readonly resourceName: string;
  readonly tenantId: string;
  readonly processDefinitionKey: string;
}

export interface DeployedDecision {
  readonly decisionDefinitionId: string;
  readonly version: number;
  readonly name: string;
  readonly tenantId: string;
  readonly decisionRequirementsId: string;
  readonly decisionDefinitionKey: string;
  readonly decisionRequirementsKey: string;
}

export interface DeployedDecisionRequirements {
  readonly decisionRequirementsId: string;
  readonly decisionRequirementsName: string;
  readonly version: number;
  readonly resourceName: string;
  readonly tenantId: string;
  readonly decisionRequirementsKey: string;
}

/**
 * Form and generic resource deployment items have no recorded shape yet (the golden runs deployed none), so the API
 * renders them as the runtime returns them; a recording fixes their field order before any form support ships.
 */
export type UnrecordedDeploymentItem = Readonly<Record<string, unknown>>;

export type DeploymentItem =
  | { readonly processDefinition: DeployedProcess }
  | { readonly decisionDefinition: DeployedDecision }
  | { readonly decisionRequirements: DeployedDecisionRequirements }
  | { readonly form: UnrecordedDeploymentItem }
  | { readonly resource: UnrecordedDeploymentItem };

export interface DeploymentResult {
  readonly deploymentKey: string;
  readonly tenantId: string;
  readonly deployments: readonly DeploymentItem[];
}

export interface CreateProcessInstance {
  readonly processDefinitionId?: string;
  readonly processDefinitionKey?: string;
  readonly processDefinitionVersion?: number;
  readonly variables?: Readonly<Record<string, unknown>>;
  readonly tenantId: string;
  readonly startInstructions?: readonly { readonly elementId: string }[];
  readonly awaitCompletion?: boolean;
  readonly fetchVariables?: readonly string[];
  /** Full wait in milliseconds for completion. Zero or absent means no deadline. Expiry leaves the instance running. */
  readonly requestTimeout?: number;
  readonly tags?: readonly string[];
  readonly businessId?: string;
}

export interface CreatedProcessInstance {
  readonly processDefinitionId: string;
  readonly processDefinitionVersion: number;
  readonly tenantId: string;
  readonly variables: Readonly<Record<string, unknown>>;
  readonly processDefinitionKey: string;
  readonly processInstanceKey: string;
  readonly tags: readonly string[];
  readonly businessId: string | null;
}

export interface ActivateJobs {
  readonly type: string;
  readonly worker?: string;
  readonly timeout: number;
  readonly maxJobsToActivate: number;
  readonly fetchVariable?: readonly string[];
  readonly requestTimeout?: number;
  readonly tenantIds: readonly string[];
}

export interface ActivatedJob {
  readonly type: string;
  readonly processDefinitionId: string;
  readonly processDefinitionVersion: number;
  readonly elementId: string;
  readonly customHeaders: Readonly<Record<string, unknown>>;
  readonly worker: string;
  readonly retries: number;
  /** Epoch milliseconds. */
  readonly deadline: number;
  readonly variables: Readonly<Record<string, unknown>>;
  readonly tenantId: string;
  readonly jobKey: string;
  readonly processInstanceKey: string;
  readonly processDefinitionKey: string;
  readonly elementInstanceKey: string;
  readonly kind: string;
  readonly listenerEventType: string;
  readonly userTask: unknown;
  readonly tags: readonly string[];
  readonly rootProcessInstanceKey: string;
  readonly businessId: string | null;
  readonly priority: number;
}

export interface PublishMessage {
  readonly name: string;
  readonly correlationKey: string;
  readonly timeToLive: number;
  readonly messageId?: string;
  readonly variables?: Readonly<Record<string, unknown>>;
  readonly tenantId: string;
}

export interface CorrelateMessage {
  readonly name: string;
  readonly correlationKey: string;
  readonly variables?: Readonly<Record<string, unknown>>;
  readonly tenantId: string;
}

export interface EvaluateDecision {
  readonly decisionDefinitionId?: string;
  readonly decisionDefinitionKey?: string;
  readonly variables: Readonly<Record<string, unknown>>;
  readonly tenantId: string;
}

export interface EvaluatedDecision {
  readonly decisionDefinitionId: string;
  readonly decisionDefinitionName: string;
  readonly decisionDefinitionVersion: number;
  readonly decisionDefinitionType: string;
  readonly output: string;
  readonly tenantId: string;
  readonly matchedRules: readonly {
    readonly ruleId: string;
    readonly ruleIndex: number;
    readonly evaluatedOutputs: readonly {
      readonly outputId: string;
      readonly outputName: string;
      readonly outputValue: string;
      readonly ruleId: string;
      readonly ruleIndex: number;
    }[];
  }[];
  readonly evaluatedInputs: readonly { readonly inputId: string; readonly inputName: string; readonly inputValue: string }[];
  readonly decisionDefinitionKey: string;
  readonly decisionEvaluationInstanceKey: string;
}

export interface DecisionEvaluation {
  readonly decisionDefinitionId: string;
  readonly decisionDefinitionKey: string;
  readonly decisionDefinitionName: string;
  readonly decisionDefinitionVersion: number;
  readonly decisionEvaluationKey: string;
  readonly decisionInstanceKey: string;
  readonly decisionRequirementsId: string;
  readonly decisionRequirementsKey: string;
  readonly evaluatedDecisions: readonly EvaluatedDecision[];
  readonly failedDecisionDefinitionId: string | null;
  readonly failureMessage: string | null;
  readonly output: string;
  readonly tenantId: string;
}

/**
 * The tenants the caller may act in; undefined means every tenant. A key-addressed command on an entity outside the
 * scope must be refused exactly as if the entity did not exist (NOT_FOUND with the usual sentence), so tenants cannot
 * probe each other.
 */
export type TenantScope = readonly string[] | undefined;

export type BatchOperationType =
  | 'CANCEL_PROCESS_INSTANCE'
  | 'DELETE_PROCESS_INSTANCE'
  | 'MIGRATE_PROCESS_INSTANCE'
  | 'MODIFY_PROCESS_INSTANCE'
  | 'RESOLVE_INCIDENT'
  | 'RESUME_PROCESS_INSTANCE'
  | 'SUSPEND_PROCESS_INSTANCE'
  | 'DELETE_DECISION_INSTANCE'
  | 'UPDATE_JOB';

export type BatchOperationRequest =
  | { readonly type: 'CANCEL_PROCESS_INSTANCE'; readonly filter: Readonly<Record<string, unknown>> }
  | { readonly type: 'DELETE_PROCESS_INSTANCE'; readonly filter: Readonly<Record<string, unknown>> }
  | {
      readonly type: 'MIGRATE_PROCESS_INSTANCE';
      readonly filter: Readonly<Record<string, unknown>>;
      readonly migrationPlan: {
        readonly targetProcessDefinitionKey: string;
        readonly mappingInstructions: MigrationPlan['mappings'];
      };
    }
  | {
      readonly type: 'MODIFY_PROCESS_INSTANCE';
      readonly filter: Readonly<Record<string, unknown>>;
      readonly moveInstructions: readonly { readonly sourceElementId: string; readonly targetElementId: string }[];
    }
  | { readonly type: 'RESOLVE_INCIDENT'; readonly filter: Readonly<Record<string, unknown>> }
  | { readonly type: 'RESUME_PROCESS_INSTANCE'; readonly filter: Readonly<Record<string, unknown>> }
  | { readonly type: 'SUSPEND_PROCESS_INSTANCE'; readonly filter: Readonly<Record<string, unknown>> }
  | { readonly type: 'DELETE_DECISION_INSTANCE'; readonly filter: Readonly<Record<string, unknown>> }
  | {
      readonly type: 'UPDATE_JOB';
      readonly filter: Readonly<Record<string, unknown>>;
      readonly changeset: { readonly retries?: number; readonly timeout?: number; readonly priority?: number };
    };

export interface BatchActor {
  readonly actorType: 'CLIENT' | 'USER' | null;
  readonly actorId: string | null;
}

export interface CamundaRuntime {
  deploy(resources: readonly DeploymentResource[], tenantId: string): Promise<DeploymentResult>;
  createProcessInstance(request: CreateProcessInstance): Promise<CreatedProcessInstance>;
  cancelProcessInstance(processInstanceKey: string, scope: TenantScope): Promise<void>;
  /** Rejections: SUSPEND NOT_FOUND (`suspendNotFound`), SUSPEND INVALID_STATE (`alreadySuspended`). */
  suspendProcessInstance(processInstanceKey: string, scope: TenantScope): Promise<void>;
  /** Rejections: RESUME NOT_FOUND (`resumeNotFound`), RESUME INVALID_STATE (`notSuspended`). */
  resumeProcessInstance(processInstanceKey: string, scope: TenantScope): Promise<void>;
  /** Deletes the history of a completed or terminated instance; idempotent. Rejection: DELETE INVALID_STATE (`deleteStillActive`). */
  deleteProcessInstance(processInstanceKey: string, scope: TenantScope): Promise<void>;
  /** Rejections: ASSIGN NOT_FOUND (`businessIdNotFound`), ASSIGN INVALID_STATE (`businessIdAlreadyAssigned`, also for the same id). */
  assignBusinessId(processInstanceKey: string, businessId: string, scope: TenantScope): Promise<void>;
  /** Starts a batch operation resolving every incident of the instance. */
  resolveProcessInstanceIncidents(processInstanceKey: string, scope: TenantScope): Promise<{ readonly batchOperationKey: string; readonly batchOperationType: 'RESOLVE_INCIDENT' }>;
  /** Modifies a running process instance (activate, move, terminate). */
  modifyProcessInstance(processInstanceKey: string, plan: ModificationPlan, scope: TenantScope): Promise<void>;
  /** Migrates a running process instance to a target process definition version. */
  migrateProcessInstance(
    processInstanceKey: string,
    request: {
      readonly targetProcessDefinitionKey: string;
      readonly mappingInstructions: MigrationPlan['mappings'];
    },
    scope: TenantScope,
  ): Promise<void>;
  /** Activates inner elements of a running ad-hoc sub-process instance. */
  activateAdHocActivities(
    adHocSubProcessInstanceKey: string,
    request: {
      readonly elements: readonly { readonly elementId: string; readonly variables?: Readonly<Record<string, unknown>> }[];
      readonly cancelRemainingInstances?: boolean;
    },
    scope: TenantScope,
  ): Promise<void>;
  /** Sets variables on a scope (process or element instance), propagating unless `local`. */
  setVariables(elementInstanceKey: string, request: { readonly variables: Readonly<Record<string, unknown>>; readonly local?: boolean }, scope: TenantScope): Promise<void>;
  activateJobs(request: ActivateJobs, signal: AbortSignal): Promise<readonly ActivatedJob[]>;
  completeJob(jobKey: string, variables: Readonly<Record<string, unknown>> | undefined, scope: TenantScope): Promise<void>;
  failJob(
    jobKey: string,
    failure: { readonly retries: number; readonly errorMessage?: string; readonly retryBackOff?: number; readonly variables?: Readonly<Record<string, unknown>> },
    scope: TenantScope,
  ): Promise<void>;
  throwJobError(
    jobKey: string,
    error: { readonly errorCode: string; readonly errorMessage?: string; readonly variables?: Readonly<Record<string, unknown>> },
    scope: TenantScope,
  ): Promise<void>;
  updateJob(jobKey: string, changeset: { readonly retries?: number; readonly timeout?: number; readonly priority?: number }, scope: TenantScope): Promise<void>;
  publishMessage(request: PublishMessage): Promise<{ readonly tenantId: string; readonly messageKey: string }>;
  correlateMessage(request: CorrelateMessage): Promise<{ readonly tenantId: string; readonly messageKey: string; readonly processInstanceKey: string }>;
  broadcastSignal(request: {
    readonly signalName: string;
    readonly variables?: Readonly<Record<string, unknown>>;
    readonly tenantId: string;
  }): Promise<{ readonly tenantId: string; readonly signalKey: string }>;
  evaluateConditionals(request: { readonly variables: Readonly<Record<string, unknown>>; readonly tenantId: string; readonly processDefinitionKey?: string }): Promise<{
    readonly conditionalEvaluationKey: string;
    readonly tenantId: string;
    readonly processInstances: readonly { readonly processDefinitionKey: string; readonly processInstanceKey: string }[];
  }>;
  assignUserTask(userTaskKey: string, request: { readonly assignee: string; readonly allowOverride?: boolean; readonly action?: string }, scope: TenantScope): Promise<void>;
  unassignUserTask(userTaskKey: string, scope: TenantScope): Promise<void>;
  completeUserTask(userTaskKey: string, request: { readonly variables?: Readonly<Record<string, unknown>>; readonly action?: string }, scope: TenantScope): Promise<void>;
  updateUserTask(userTaskKey: string, request: { readonly changeset?: Readonly<Record<string, unknown>>; readonly action?: string }, scope: TenantScope): Promise<void>;
  resolveIncident(incidentKey: string, scope: TenantScope): Promise<void>;
  evaluateDecision(request: EvaluateDecision): Promise<DecisionEvaluation>;
  /** Definition XML as deployed. The API checks tenant visibility on the store row before calling these. */
  processDefinitionXml(processDefinitionKey: string): Promise<string | undefined>;
  decisionDefinitionXml(decisionDefinitionKey: string): Promise<string | undefined>;
  decisionRequirementsXml(decisionRequirementsKey: string): Promise<string | undefined>;
  deleteResource(resourceKey: string, options: { readonly deleteHistory?: boolean }, scope: TenantScope): Promise<{ readonly resourceKey: string; readonly batchOperation: null }>;
  pinClock(timestamp: number): Promise<void>;
  resetClock(): Promise<void>;
  /** Creates and executes a batch operation across entities matching `request.filter` inside `scope`. */
  createBatchOperation(
    request: BatchOperationRequest,
    scope: TenantScope,
    actor?: BatchActor,
  ): Promise<{ readonly batchOperationKey: string; readonly batchOperationType: BatchOperationType }>;
}
