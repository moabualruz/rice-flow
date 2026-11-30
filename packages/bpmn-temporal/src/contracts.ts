// The IR comes from `rice-flow-bpmn` (contract C3). The rest is a provisional mirror of contract C4, owned by
// `rice-flow-bpmn-runtime` (U07): only the shapes the adapter reads, opaque elsewhere. It is replaced by imports from
// that package the day it lands on main.
import type { BpmnIr } from '@moabualruz/rice-flow-bpmn';

export type { BpmnIr };

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

/** C4: a block of 64-bit decimal keys the reducer derives element instance, job and user task keys from. */
export interface KeyBlock {
  readonly start: string;
  readonly count: number;
}

/** C4: opaque, JSON serializable reducer state, carried across continue-as-new. */
export type EngineState = Json;

export interface Subscription {
  readonly id: string;
  readonly messageName: string;
  readonly correlationKey: string;
  readonly elementInstanceKey?: string;
}

export interface JobRequest {
  readonly jobKey: string;
  readonly elementInstanceKey?: string;
  readonly elementId?: string;
  /** `job`: a Camunda style job on the broker; `native`: a Temporal activity type on its own task queue. */
  readonly mode: 'job' | 'native';
  readonly type: string;
  readonly retries: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly variables: Json;
  readonly taskQueue?: string;
}

export interface ChildRequest {
  readonly childKey: string;
  readonly elementInstanceKey?: string;
  readonly bpmnProcessId: string;
  readonly binding: 'latest' | 'deployment' | 'version';
  readonly version?: number;
  readonly variables: Json;
}

export interface DecisionRequest {
  readonly requestId: string;
  readonly [field: string]: Json | undefined;
}

export interface UserTaskRequest {
  readonly userTaskKey: string;
  readonly [field: string]: Json | undefined;
}

export interface Incident {
  readonly incidentKey: string;
  readonly [field: string]: Json | undefined;
}

export type ProjectionRecord = Json;
export type ModificationPlan = Json;
export type MigrationPlan = Json;

export type EngineEvent =
  | { type: 'start'; variables: Json; startEvent?: string; key: KeyBlock }
  | { type: 'jobCompleted' | 'jobFailed' | 'jobError'; jobKey: string; payload: Json }
  | { type: 'timerFired'; timerId: string }
  | { type: 'message'; subscriptionId: string; messageKey: string; variables: Json }
  | { type: 'signal'; name: string; variables: Json }
  | { type: 'childCompleted' | 'childFailed'; childKey: string; payload: Json }
  | { type: 'decisionEvaluated'; requestId: string; result: Json }
  | { type: 'userTaskCompleted'; userTaskKey: string; variables: Json }
  | { type: 'setVariables'; scopeKey: string; variables: Json }
  | { type: 'cancel' }
  | { type: 'modify'; plan: ModificationPlan }
  | { type: 'migrate'; plan: MigrationPlan; target: BpmnIr }
  | { type: 'resolveIncident'; incidentKey: string };

export type EngineCommand =
  | { type: 'scheduleJob'; job: JobRequest }
  | { type: 'cancelJob'; jobKey: string }
  | { type: 'startTimer'; timerId: string; at: string }
  | { type: 'cancelTimer'; timerId: string }
  | { type: 'openSubscription' | 'closeSubscription'; subscription: Subscription }
  | { type: 'startChild' | 'cancelChild'; child: ChildRequest }
  | { type: 'evaluateDecision'; request: DecisionRequest }
  | { type: 'createUserTask' | 'cancelUserTask'; task: UserTaskRequest }
  | { type: 'throwSignal' | 'publishMessage'; payload: Json }
  | { type: 'project'; records: readonly ProjectionRecord[] }
  | { type: 'raiseIncident'; incident: Incident }
  | { type: 'complete'; variables: Json }
  | { type: 'terminate' };

/** The reducer's FEEL evaluator; the adapter passes it through without reading it. */
export type FeelEvaluator = unknown;

/** C4 `step`: pure, deterministic, `now` is workflow time. */
export type Step = (
  ir: BpmnIr,
  state: EngineState,
  event: EngineEvent,
  env: { now: string; feel: FeelEvaluator },
) => {
  state: EngineState;
  commands: readonly EngineCommand[];
};
