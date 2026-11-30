// The C5 execution trace contract (plan: docs/plans/full-bpmn-dmn-camunda-plan.md, C5). Types are structural and JSON
// only, so the corpus has no dependency on the token engine it gates: the engine (U07, U08), the Temporal adapter (U11)
// and the end-to-end harness (U19) each supply a `CorpusSubject` that runs a case and reports what it observed.

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
export type JsonObject = { readonly [key: string]: Json };

/** Element lifecycle transitions recorded in a trace (BPMN 2.0.2 clause 13.3.2 lifecycle, reduced to observable edges). */
export type Transition = 'activated' | 'completed' | 'terminated' | 'compensated' | 'errorThrown' | 'escalated';
export const TRANSITIONS: readonly Transition[] = ['activated', 'completed', 'terminated', 'compensated', 'errorThrown', 'escalated'];

/** The C4 `EngineCommand['type']` values a trace may name. `project` is never compared (projection noise). */
export type CommandType =
  | 'scheduleJob'
  | 'cancelJob'
  | 'startTimer'
  | 'cancelTimer'
  | 'openSubscription'
  | 'closeSubscription'
  | 'startChild'
  | 'cancelChild'
  | 'evaluateDecision'
  | 'createUserTask'
  | 'cancelUserTask'
  | 'throwSignal'
  | 'publishMessage'
  | 'raiseIncident'
  | 'complete'
  | 'terminate';
export const COMMAND_TYPES: readonly CommandType[] = [
  'scheduleJob',
  'cancelJob',
  'startTimer',
  'cancelTimer',
  'openSubscription',
  'closeSubscription',
  'startChild',
  'cancelChild',
  'evaluateDecision',
  'createUserTask',
  'cancelUserTask',
  'throwSignal',
  'publishMessage',
  'raiseIncident',
  'complete',
  'terminate',
];

/**
 * In an observation, `instance` is the 1-based activation count of `element` within the case. In an expected entry it is
 * a label (an integer >= 1) for one instance of that element; the matcher binds labels to observed instance numbers one
 * to one per element, so concurrent branches need not fix which branch reached an element first.
 */
export interface ElementEntry {
  readonly element: string;
  readonly transition: Transition;
  readonly instance: number;
}

/** `match` is a deep subset of the subject's normalized command observation (see `CommandObservation`). */
export interface CommandEntry {
  readonly command: CommandType;
  readonly match: JsonObject;
}

/**
 * Concurrency: each inner list is one branch whose entries stay in order; branches interleave freely. Used where the
 * specification leaves the order open (parallel branches, non-interrupting handlers), never to hide a causal order.
 */
export interface UnorderedEntry {
  readonly unordered: readonly (readonly TraceEntry[])[];
}

export type TraceEntry = ElementEntry | CommandEntry | UnorderedEntry;

/** One observation from a subject: an element transition or a normalized command, in emission order. */
export type Observation = ElementEntry | CommandObservation;

/**
 * A command normalized to corpus terms. `element` is the BPMN id of the element the command concerns. Field names per
 * command (all optional except where noted; `match` compares only the fields a case names):
 * scheduleJob {element, jobType, retries, headers}; cancelJob {element}; startTimer {element, at}; cancelTimer {element};
 * open/closeSubscription {element, kind, name, correlationKey}; startChild/cancelChild {element, processId};
 * evaluateDecision {element, decisionId}; create/cancelUserTask {element}; throwSignal {element, name};
 * publishMessage {element, name, correlationKey}; raiseIncident {element, errorType}; complete {variables}; terminate {}.
 */
export interface CommandObservation {
  readonly command: CommandType;
  readonly [field: string]: Json;
}

/**
 * Case inputs. Engine generated ids (job keys, timer ids, subscription ids) are never written in a case: inputs name the
 * BPMN element and the subject resolves them from the commands it has seen. `instance` picks among the open items of
 * that element in creation order (1 = oldest open, the default). `now` moves the subject clock before the input. An input
 * that names an element with no matching open item, or a message with no matching subscription (unless
 * `expectDelivery: false`), makes the subject report status error: the case is wrong or the engine is.
 */
export type CorpusInput =
  | { readonly type: 'start'; readonly variables?: JsonObject; readonly startEvent?: string; readonly now?: string }
  | { readonly type: 'jobCompleted'; readonly element: string; readonly instance?: number; readonly variables?: JsonObject; readonly now?: string }
  | {
      readonly type: 'jobFailed';
      readonly element: string;
      readonly instance?: number;
      readonly retries: number;
      readonly errorMessage?: string;
      readonly now?: string;
    }
  | {
      readonly type: 'jobError';
      readonly element: string;
      readonly instance?: number;
      readonly errorCode: string;
      readonly variables?: JsonObject;
      readonly now?: string;
    }
  | { readonly type: 'timerFired'; readonly element: string; readonly instance?: number; readonly now?: string }
  | {
      readonly type: 'message';
      readonly name: string;
      readonly correlationKey?: string;
      readonly variables?: JsonObject;
      /** false: the case asserts that no open subscription matches; a subject that finds one reports status error. */
      readonly expectDelivery?: boolean;
      readonly now?: string;
    }
  | { readonly type: 'signal'; readonly name: string; readonly variables?: JsonObject; readonly now?: string }
  | { readonly type: 'userTaskCompleted'; readonly element: string; readonly instance?: number; readonly variables?: JsonObject; readonly now?: string }
  | { readonly type: 'decisionEvaluated'; readonly element: string; readonly instance?: number; readonly result: Json; readonly now?: string }
  | { readonly type: 'childCompleted'; readonly element: string; readonly instance?: number; readonly variables?: JsonObject; readonly now?: string }
  | { readonly type: 'childFailed'; readonly element: string; readonly instance?: number; readonly errorCode?: string; readonly now?: string }
  | { readonly type: 'setVariables'; readonly element?: string; readonly variables: JsonObject; readonly now?: string }
  | { readonly type: 'resolveIncident'; readonly element: string; readonly instance?: number; readonly now?: string }
  | {
      /** Ad-hoc sub-process: select inner activities to run (BPMN 2.0.2 clause 13.3.5; Camunda 8 activation API). */
      readonly type: 'activateElements';
      readonly element: string;
      readonly instance?: number;
      readonly elements: readonly string[];
      /** true: the engine must refuse the selection (sequential ordering, completed sub-process); accepting it is a failure. */
      readonly expectRejected?: boolean;
      readonly now?: string;
    }
  | { readonly type: 'cancel'; readonly now?: string };

export const INPUT_TYPES: readonly CorpusInput['type'][] = [
  'start',
  'jobCompleted',
  'jobFailed',
  'jobError',
  'timerFired',
  'message',
  'signal',
  'userTaskCompleted',
  'decisionEvaluated',
  'childCompleted',
  'childFailed',
  'setVariables',
  'resolveIncident',
  'cancel',
  'activateElements',
];

export type CorpusLicense = 'Apache-2.0' | 'MIT';
export const ALLOWED_LICENSES: readonly CorpusLicense[] = ['Apache-2.0', 'MIT'];

/** `origin` is `owned` or the key of an upstream entry in `corpus/PROVENANCE.json`. */
export interface CaseSource {
  readonly origin: string;
  readonly license: CorpusLicense;
  /** Upstream file the case was adapted from, as recorded in PROVENANCE.json (adapted cases only). */
  readonly path?: string;
  /** What changed relative to the upstream file (adapted cases only). */
  readonly modified?: string;
}

export interface ExecutionCase {
  /** Stable, unique: `<clause>/<slug>`. */
  readonly id: string;
  /** Registry id from `corpus/clauses.json`, a BPMN 2.0.2 clause number. */
  readonly clause: string;
  readonly title: string;
  /** Path of the BPMN model, relative to the case file. */
  readonly bpmn: string;
  /** How the model is read: plain BPMN 2.0 (default) or a Camunda 8 model (zeebe extensions, `=` FEEL) ingested first. */
  readonly format?: 'bpmn' | 'camunda8';
  /** Called processes for call activity cases, relative to the case file. */
  readonly calledBpmn?: readonly string[];
  readonly dmn?: readonly string[];
  /** Subject clock at the first input (ISO 8601 UTC). */
  readonly clock: string;
  /** Defaults to the clause tags; set only when a case belongs to a narrower or different unit. */
  readonly tags?: readonly string[];
  /** Deployment options the subject must apply; absent means every option at its default. */
  readonly options?: EngineOptions;
  readonly inputs: readonly CorpusInput[];
  readonly expected: readonly TraceEntry[];
  readonly source: CaseSource;
}

/**
 * Per-deployment engine options a case runs under (owner ruling 2026-12-01). `terminateEndEvent`: what a process-level
 * terminate end event leaves behind once the other work is terminated. `complete` (default, Camunda 8): the process
 * completes with the `complete` command. `terminate` (BPMN 2.0.2 clause 13.5.6, "abnormally terminated"): the process is
 * terminated with the `terminate` command. A subject that cannot apply an option reports `unsupported`.
 */
export interface EngineOptions {
  readonly terminateEndEvent?: 'complete' | 'terminate';
}
export const ENGINE_OPTIONS: Readonly<Record<keyof EngineOptions, readonly string[]>> = { terminateEndEvent: ['complete', 'terminate'] };

export type ClauseStatus = 'required' | 'owner-question';

export interface ClauseEntry {
  readonly id: string;
  readonly title: string;
  readonly tags: readonly string[];
  readonly status: ClauseStatus;
  readonly note?: string;
}

/** A loaded case: its contract fields plus resolved absolute paths and effective tags. */
export interface LoadedCase extends ExecutionCase {
  readonly file: string;
  readonly bpmnPath: string;
  readonly calledBpmnPaths: readonly string[];
  readonly dmnPaths: readonly string[];
  readonly effectiveTags: readonly string[];
}

/** What a subject reports for one case. `unsupported` and `error` count as failures in every report. */
export type SubjectResult =
  | { readonly status: 'ran'; readonly observations: readonly Observation[] }
  | { readonly status: 'unsupported'; readonly reason: string }
  | { readonly status: 'error'; readonly reason: string };

export interface CorpusSubject {
  readonly name: string;
  run(testCase: LoadedCase): SubjectResult | Promise<SubjectResult>;
}
