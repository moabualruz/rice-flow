// Engine contract (plan contract C4): state, events in, commands out. Every type here is JSON serializable so the state
// can cross continue-as-new and every command can be recorded in workflow history.
import type { Json } from '@moabualruz/rice-flow-feel';
import type { BpmnIr, ResourceBinding } from './ir.js';

export type { Json };
export type JsonObject = { readonly [key: string]: Json };

// Per-deployment options. `terminateEndEvent`: what a terminate end event does to its scope after ending every other
// token: `complete` (Camunda 8, the default; the process instance ends completed) or `terminate` (BPMN 2.0.2 clause
// 13.5.6; the scope is abnormally terminated, at the process level the instance ends terminated).
export interface EngineOptions {
  readonly terminateEndEvent?: 'complete' | 'terminate';
}

export const ENGINE_STATE_SCHEMA = 'rice-flow.bpmn-engine-state/1' as const;

// A half-open range [start, end) of 64-bit decimal keys. The first key of the block given at start is the process
// instance key; the engine derives every other key (element instance, job, user task, timer, variable) from the block.
export interface KeyBlock {
  readonly start: string;
  readonly end: string;
}

export interface JobRequest {
  readonly jobKey: string;
  readonly processInstanceKey: string;
  readonly elementInstanceKey: string;
  readonly elementId: string;
  readonly bpmnProcessId: string;
  readonly type: string;
  readonly mode: 'job' | 'native';
  readonly retries: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly taskQueue?: string;
  readonly variables: JsonObject;
}

export interface Subscription {
  readonly id: string;
  readonly kind: 'message' | 'signal';
  readonly name: string;
  readonly correlationKey?: string;
  readonly processInstanceKey: string;
  readonly elementInstanceKey: string;
  readonly elementId: string;
  readonly interrupting: boolean;
}

export interface ChildRequest {
  readonly childKey: string;
  readonly processInstanceKey: string;
  readonly elementInstanceKey: string;
  readonly elementId: string;
  readonly bpmnProcessId?: string;
  readonly binding?: ResourceBinding;
  readonly variables?: JsonObject;
}

export interface DecisionRequest {
  readonly requestId: string;
  readonly processInstanceKey: string;
  readonly elementInstanceKey: string;
  readonly elementId: string;
  readonly decisionId: string;
  readonly binding: ResourceBinding;
  readonly variables: JsonObject;
}

export interface UserTaskRequest {
  readonly userTaskKey: string;
  readonly processInstanceKey: string;
  readonly elementInstanceKey: string;
  readonly elementId: string;
  readonly assignee?: Json;
  readonly candidateUsers?: Json;
  readonly candidateGroups?: Json;
  readonly dueDate?: Json;
  readonly followUpDate?: Json;
  readonly priority?: Json;
  readonly form?: { readonly kind: 'formId' | 'formKey' | 'externalReference'; readonly value: string; readonly binding?: ResourceBinding };
  readonly headers?: Readonly<Record<string, string>>;
  readonly variables?: JsonObject;
}

export type IncidentType =
  | 'JOB_NO_RETRIES'
  | 'EXTRACT_VALUE_ERROR'
  | 'IO_MAPPING_ERROR'
  | 'CONDITION_ERROR'
  | 'CALLED_ELEMENT_ERROR'
  | 'CALLED_DECISION_ERROR'
  | 'DECISION_EVALUATION_ERROR'
  | 'UNHANDLED_ERROR_EVENT'
  | 'CHILD_FAILED'
  | 'TIMER_ERROR'
  | 'UNSUPPORTED_ELEMENT';

export interface Incident {
  readonly incidentKey: string;
  readonly processInstanceKey: string;
  readonly elementInstanceKey: string;
  readonly elementId: string;
  readonly errorType: IncidentType;
  readonly errorMessage: string;
  readonly jobKey?: string;
}

export type ProjectionValueType =
  | 'processInstance'
  | 'elementInstance'
  | 'variable'
  | 'incident'
  | 'job'
  | 'userTask'
  | 'messageSubscription'
  | 'signalSubscription'
  | 'timer'
  | 'sequenceFlow';

export interface ProjectionRecord {
  readonly processInstanceKey: string;
  // Strictly increasing within one process instance; the store ignores a record whose sequence it has seen.
  readonly sequence: number;
  readonly valueType: ProjectionValueType;
  readonly intent: string;
  readonly key: string;
  readonly elementId?: string;
  readonly elementInstanceKey?: string;
  readonly scopeKey?: string;
  readonly value?: Json;
}

// Instance modification (Camunda 8 `POST /v2/process-instances/{key}/modification`): activate elements, move element
// instances, terminate element instances. Validation and semantics: `modificationProblems` and the package README.

// Variables to create or update before the activated element runs. `scopeId` names the element whose instance holds
// them: the activated element itself or one of its flow scopes; absent or empty means the process instance (global).
export interface VariableInstruction {
  readonly variables: JsonObject;
  readonly scopeId?: string;
}

export interface ActivateInstruction {
  readonly elementId: string;
  // An instance of one of the element's flow scopes (or the process instance) to activate in; flow scopes between it and
  // the element are created anew. Absent or "-1": the single live instance of the nearest flow scope that has one.
  readonly ancestorElementInstanceKey?: string;
  readonly variables?: readonly VariableInstruction[];
}

// Where a moved element instance is activated: a direct ancestor key (as in an activation), the nearest ancestor of the
// source that is an instance of one of the target's flow scopes (`inferred`), or the source's parent (`sourceParent`).
export type AncestorScope = { readonly kind: 'direct'; readonly ancestorElementInstanceKey: string } | { readonly kind: 'inferred' } | { readonly kind: 'sourceParent' };

export interface MoveInstruction {
  readonly source: { readonly elementId: string } | { readonly elementInstanceKey: string };
  readonly targetElementId: string;
  readonly ancestor?: AncestorScope;
  readonly variables?: readonly VariableInstruction[];
}

export type TerminateInstruction = { readonly elementInstanceKey: string } | { readonly elementId: string };

export interface ModificationPlan {
  readonly activate?: readonly ActivateInstruction[];
  readonly move?: readonly MoveInstruction[];
  readonly terminate?: readonly TerminateInstruction[];
}

// Instance migration (Camunda 8 `POST /v2/process-instances/{key}/migration`): every active element is mapped to an
// element of the target definition. Validation and semantics: `migrationProblems` and the package README.
export interface MigrationPlan {
  readonly targetIrSha256: string;
  readonly mappings: readonly { readonly sourceElementId: string; readonly targetElementId: string }[];
}

type Input = { readonly inputId?: string };

export type EngineEvent = Input &
  (
    | {
        readonly type: 'start';
        readonly variables: Json;
        readonly startEvent?: string;
        readonly startInstructions?: readonly { readonly elementId: string }[];
        readonly key: KeyBlock;
        // A child instance started by a call activity keeps the key its parent allocated; the block then serves only the
        // other keys.
        readonly processInstanceKey?: string;
        // Per-deployment engine options, fixed for the life of the instance (carried across continue-as-new).
        readonly options?: EngineOptions;
      }
    | { readonly type: 'suspend' }
    | { readonly type: 'resume' }
    | { readonly type: 'assignUserTask'; readonly userTaskKey: string; readonly assignee: string; readonly allowOverride?: boolean }
    | { readonly type: 'unassignUserTask'; readonly userTaskKey: string }
    | { readonly type: 'updateUserTask'; readonly userTaskKey: string; readonly changeset?: Readonly<Record<string, Json>> }
    | { readonly type: 'jobCompleted' | 'jobFailed' | 'jobError'; readonly jobKey: string; readonly payload: Json }
    | { readonly type: 'timerFired'; readonly timerId: string }
    | { readonly type: 'message'; readonly subscriptionId: string; readonly messageKey: string; readonly variables: Json }
    | { readonly type: 'signal'; readonly name: string; readonly variables: Json }
    | { readonly type: 'childCompleted' | 'childFailed'; readonly childKey: string; readonly payload: Json }
    | { readonly type: 'decisionEvaluated'; readonly requestId: string; readonly result: Json }
    | { readonly type: 'userTaskCompleted'; readonly userTaskKey: string; readonly variables: Json }
    | { readonly type: 'setVariables'; readonly scopeKey: string; readonly variables: Json; readonly local?: boolean }
    | { readonly type: 'cancel' }
    | { readonly type: 'modify'; readonly plan: ModificationPlan }
    | { readonly type: 'migrate'; readonly plan: MigrationPlan; readonly target: BpmnIr }
    | { readonly type: 'resolveIncident'; readonly incidentKey: string }
    // A fresh key block, answering a `requestKeys` command.
    | { readonly type: 'keys'; readonly key: KeyBlock }
    // Select activities of a running ad hoc subprocess (`adHocProblems` says why a selection would be refused; a refused
    // selection changes nothing). `variables` are set locally on the ad hoc subprocess first.
    | {
        readonly type: 'activateElements';
        readonly elementInstanceKey: string;
        readonly elements: readonly string[];
        readonly variables?: Json;
        readonly cancelRemainingInstances?: boolean;
      }
  );

export type EngineCommand =
  | { readonly type: 'scheduleJob'; readonly job: JobRequest }
  | { readonly type: 'cancelJob'; readonly jobKey: string }
  | { readonly type: 'startTimer'; readonly timerId: string; readonly at: string }
  | { readonly type: 'cancelTimer'; readonly timerId: string }
  | { readonly type: 'openSubscription' | 'closeSubscription'; readonly subscription: Subscription }
  | { readonly type: 'startChild' | 'cancelChild'; readonly child: ChildRequest }
  | { readonly type: 'evaluateDecision'; readonly request: DecisionRequest }
  | { readonly type: 'createUserTask' | 'cancelUserTask'; readonly task: UserTaskRequest }
  | { readonly type: 'throwSignal' | 'publishMessage'; readonly payload: Json }
  | { readonly type: 'project'; readonly records: readonly ProjectionRecord[] }
  | { readonly type: 'raiseIncident'; readonly incident: Incident }
  | { readonly type: 'complete'; readonly variables: Json }
  | { readonly type: 'terminate' }
  // The key block runs low; the adapter answers with a `keys` event.
  | { readonly type: 'requestKeys'; readonly count: number };

// ---- State ----

export type InstanceStatus = 'active' | 'waiting' | 'completing' | 'terminating';

// What an element instance waits for. Triggers (timers, subscriptions, conditionals) live in `EngineState.triggers`.
export type Wait =
  | { readonly kind: 'job'; readonly jobKey: string }
  | { readonly kind: 'userTask'; readonly userTaskKey: string }
  | { readonly kind: 'decision'; readonly requestId: string }
  | { readonly kind: 'child'; readonly childKey: string; readonly bpmnProcessId?: string }
  | { readonly kind: 'event' }
  | { readonly kind: 'compensation' }
  | { readonly kind: 'incident'; readonly incidentKey: string };

export interface ElementInstanceState {
  readonly key: string;
  readonly elementId: string;
  readonly parentKey: string | null;
  // 'process' for the root, 'body' for a multi-instance body, 'element' otherwise.
  readonly role: 'process' | 'element' | 'body';
  status: InstanceStatus;
  wait?: Wait;
  // Arrivals waiting at joining gateways of this scope: gatewayId -> flowId -> count.
  joins?: Record<string, Record<string, number>>;
  // Complex gateways of this scope that fired and wait for the remaining tokens of the same wave.
  complexReset?: Record<string, string[]>;
  // Multi-instance and loop bookkeeping.
  loop?: LoopState;
  // Interrupting event subprocess or boundary in progress: the scope must not complete normally.
  interruptedBy?: string;
  // Set when the scope is being completed through an error, escalation or cancel path.
  attrs?: Record<string, Json>;
}

export interface LoopState {
  counter: number;
  total?: number;
  completed: number;
  active: number;
  items?: Json[];
  outputs?: Json[];
}

export type TriggerKind = 'timer' | 'message' | 'signal' | 'conditional';

export interface TriggerState {
  readonly id: string;
  readonly kind: TriggerKind;
  // The element instance that owns the trigger (the catch event itself, the event-based gateway, the activity a boundary
  // event is attached to, or the scope that holds an event subprocess).
  readonly ownerKey: string;
  // The event element the trigger fires.
  readonly elementId: string;
  readonly interrupting: boolean;
  readonly subscription?: Subscription;
  readonly at?: string;
  // Remaining repetitions of a timer cycle (-1 unbounded) and its period.
  readonly cycle?: { readonly remaining: number; readonly period: string };
  // A conditional trigger fires on the transition from false to true.
  last?: boolean;
}

export interface VariableState {
  readonly key: string;
  value: Json;
}

export interface CompensationEntry {
  readonly elementId: string;
  readonly elementInstanceKey: string;
  // The scope instance the completed activity ran in, kept after that scope ends so outer compensation can find it.
  readonly scopeKey: string;
  // The compensation handler activity; absent for a subprocess or multi-instance body whose inner entries compensate
  // in its place (default compensation).
  readonly handler?: string;
  readonly order: number;
}

export interface IncidentState extends Incident {
  readonly retry: RetryAction;
}

export type RetryAction =
  | { readonly kind: 'activate'; readonly key: string }
  | { readonly kind: 'complete'; readonly key: string; readonly result?: JsonObject }
  | { readonly kind: 'job'; readonly key: string; readonly retries: number }
  | { readonly kind: 'leave'; readonly key: string }
  | { readonly kind: 'none' };

export interface EngineState {
  readonly schema: typeof ENGINE_STATE_SCHEMA;
  irSha256: string;
  bpmnProcessId: string;
  processInstanceKey: string;
  status: 'new' | 'active' | 'completed' | 'terminated';
  suspended?: boolean;
  keys: { next: string; end: string; requested: boolean };
  sequence: number;
  order: number;
  instances: Record<string, ElementInstanceState>;
  // Variable scopes keyed by element instance key.
  variables: Record<string, Record<string, VariableState>>;
  triggers: Record<string, TriggerState>;
  jobs: Record<string, string>;
  userTasks: Record<string, string>;
  decisions: Record<string, string>;
  children: Record<string, string>;
  compensation: CompensationEntry[];
  incidents: Record<string, IncidentState>;
  dedupe: string[];
  options: EngineOptions;
}

export interface StepEnv {
  readonly now: string;
  readonly feel: import('./expressions.js').ExpressionEvaluator;
}

export interface StepResult {
  readonly state: EngineState;
  readonly commands: readonly EngineCommand[];
}
