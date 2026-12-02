// The compiled BPMN intermediate representation, schema id `rice-flow.bpmn-ir/1` (plan contract C3). Every producer (the
// BPMN compiler, the Camunda 7 and 8 converters) emits this shape; the token engine interprets it. The JSON Schema in
// schema/bpmn-ir.schema.json is the structural authority and must agree with these types.
//
// Canonical form rules (they make the hash producer independent):
// 1. Every table (`elements`, `flows`, `scopes`, `messages`, `signals`, `errors`, `escalations`, `dataObjects`,
//    `dataStores`, collaboration `participants` and `messageFlows`) is sorted by `id`, compared as UTF-16 code units
//    (JavaScript default string order). Element, flow, message, signal, error, escalation, data object and data store
//    ids share one namespace (BPMN ids are document unique). Scope ids form their own namespace: the process scope id is
//    the `bpmnProcessId`, a subprocess scope id is the subprocess element id, and a multi-instance body scope id is the
//    activity id followed by `#body`.
// 2. Every id list (`IrScope.elements`, `IrScope.startEvents`) is sorted the same way.
// 3. An optional field is omitted, never set to undefined or null. `isForCompensation` is present only when true;
//    required booleans are always present.
// 4. `sha256` is the SHA-256 of the canonical JSON (sorted keys, no whitespace) of the IR without its `sha256` field.
// `validateIr` checks all four rules plus the schema and every cross reference; `sealIr` computes the hash.

import type { IrJuelProgram } from '@moabualruz/rice-flow-juel';
import type { EvaluatorIdentity, FeelProgram, Json } from './feel-contract.js';

export const BPMN_IR_SCHEMA = 'rice-flow.bpmn-ir/1' as const;
export type BpmnIrSchema = typeof BPMN_IR_SCHEMA;

/**
 * A compiled XPath expression (the BPMN 2.0.2 default expression language), evaluated by rice-flow-xpath. JSON plain:
 * `ast` is the XQueryX parse tree as JSON; `namespaces` keeps the in-scope prefix bindings, because the XML is gone at
 * runtime.
 */
export interface IrXPathProgram {
  readonly kind: 'xpath';
  readonly source: string;
  readonly namespaces: Readonly<Record<string, string>>;
  /** `boolean`: the effective boolean value (conditions); `value`: the value as JSON. */
  readonly result: 'boolean' | 'value';
  readonly ast: Json;
  readonly evaluator: EvaluatorIdentity;
}

/** A compiled JUEL expression (Camunda 7 `${...}`): the IR form of the C10 contract, owned by rice-flow-juel (U14). */
export type { IrJuelProgram, JuelExpectedType } from '@moabualruz/rice-flow-juel';

/**
 * An expression that is valid in none of the supported languages (ADR 0001 ruling 2026-12-01: it compiles and runs).
 * Evaluating it raises an incident at runtime; deployment reports `bpmn.expression.unevaluable` as a warning.
 */
export interface IrUnevaluableProgram {
  readonly kind: 'unevaluable';
  readonly source: string;
  /** The declared or default expression language URI. */
  readonly language: string;
  readonly reason: string;
}

/** Any compiled expression, discriminated by `kind`. FEEL programs keep the C1 kinds `expression` and `unaryTests`. */
/**
 * A plain reference to a variable by name (issue #57): a data association source, a loop data input or output item whose
 * name is not a FEEL name, such as `DataOutput_ID-ee74`. It evaluates to the visible variable, or null when it is unset,
 * without parsing the name in any expression language. `source` is the name.
 */
export interface IrVariableProgram {
  readonly kind: 'variable';
  readonly source: string;
}

export type IrProgram = FeelProgram | IrXPathProgram | IrJuelProgram | IrUnevaluableProgram | IrVariableProgram;

/** A compiled expression or a static literal string. Camunda 8 writes FEEL with a leading `=`; anything else is static. */
export type IrExpression = IrProgram | string;

export interface BpmnIr {
  readonly schema: BpmnIrSchema;
  /** Canonical JSON hash, excluding `sha256` itself. */
  readonly sha256: string;
  readonly bpmnProcessId: string;
  readonly name?: string;
  readonly versionTag?: string;
  readonly feel: EvaluatorIdentity;
  /** Evaluators of the other languages the IR uses, by program kind; omitted when every program is FEEL. */
  readonly evaluators?: { readonly xpath?: EvaluatorIdentity; readonly juel?: EvaluatorIdentity };
  /** Flat, sorted by id. */
  readonly elements: readonly IrElement[];
  readonly flows: readonly IrFlow[];
  /** Process, subprocess, event subprocess, transaction, ad hoc and multi-instance body scopes. */
  readonly scopes: readonly IrScope[];
  readonly messages: readonly IrMessage[];
  readonly signals: readonly IrSignal[];
  readonly errors: readonly IrError[];
  readonly escalations: readonly IrEscalation[];
  readonly dataObjects: readonly IrDataObject[];
  readonly dataStores: readonly IrDataStore[];
  readonly collaboration?: IrCollaboration;
  readonly source: IrSource;
  /** Process execution listeners (for example Camunda 8 process start and end listeners), run as jobs. */
  readonly listeners?: readonly IrListener[];
  /** Process level vendor data the engine does not execute (for example `zeebe:properties`), kept so export is lossless. */
  readonly extensions?: Readonly<Record<string, Json>>;
}

export interface IrSource {
  readonly format: 'bpmn' | 'camunda7' | 'camunda8';
  /** SHA-256 of the resource bytes the IR was compiled from. */
  readonly resourceSha256: string;
}

// ---- Elements ----------------------------------------------------------------------------------

export type IrEventKind = 'startEvent' | 'endEvent' | 'intermediateCatch' | 'intermediateThrow' | 'boundaryEvent';
export type IrTaskType = 'service' | 'send' | 'receive' | 'user' | 'manual' | 'script' | 'businessRule' | 'none';
export type IrGatewayType = 'exclusive' | 'parallel' | 'inclusive' | 'complex' | 'eventBased';
/** Which version of a called process, decision or form a reference resolves to. */
export type ResourceBinding =
  | { readonly mode: 'latest' | 'deployment' }
  | { readonly mode: 'versionTag'; readonly versionTag: string }
  | { readonly mode: 'version'; readonly version: number };

/** An execution or user task listener, run as a job. */
export interface IrListener {
  readonly event: 'start' | 'end' | 'creating' | 'assigning' | 'updating' | 'completing' | 'canceling';
  readonly job: JobBinding;
}

interface IrElementBase {
  readonly id: string;
  /** Id of the `IrScope` that directly contains the element. */
  readonly scope: string;
  readonly name?: string;
  /** Execution and user task listeners, in declaration order. */
  readonly listeners?: readonly IrListener[];
  /** Vendor data the engine does not execute (for example `zeebe:properties`), kept so export is lossless. */
  readonly extensions?: Readonly<Record<string, Json>>;
}

export interface IrEvent extends IrElementBase {
  readonly kind: IrEventKind;
  readonly event: IrEventDefinition;
  /** Camunda 7 asynchronous continuations before or after the event (a persistence boundary; every Temporal step is one). */
  readonly async?: IrAsync;
  /** Start events of event subprocesses and boundary events; omitted elsewhere. */
  readonly interrupting?: boolean;
  /** Boundary events: the activity id they are attached to. */
  readonly attachedTo?: string;
  /** Output mappings of catch events, input mappings of throw events (payloads). */
  readonly io?: IoMapping;
  /** Throw and end events that run as a job (for example a Camunda 8 message end event with a task definition). */
  readonly binding?: JobBinding;
}

export interface IrTask extends IrElementBase {
  readonly kind: 'task';
  readonly taskType: IrTaskType;
  readonly binding?: JobBinding | UserTaskBinding | DecisionBinding | FeelScript;
  readonly io: IoMapping;
  readonly loop?: LoopSpec;
  /** Id of the compensation handler activity associated with this activity. */
  readonly compensation?: string;
  /** Present and true only when the activity is a compensation handler. */
  readonly isForCompensation?: true;
  readonly async?: IrAsync;
  /** Tokens the activity consumes to start, and produces on each outgoing flow when it completes; omitted when 1. */
  readonly startQuantity?: number;
  readonly completionQuantity?: number;
  /** Receive tasks that instantiate the process (present only when true). */
  readonly instantiate?: true;
  /** Receive tasks: the message they wait for. */
  readonly message?: string;
}

export interface IrGateway extends IrElementBase {
  readonly kind: 'gateway';
  readonly gatewayType: IrGatewayType;
  /** Camunda 7 asynchronous continuations before or after the gateway. */
  readonly async?: IrAsync;
  /** Complex gateway activation condition. */
  readonly activation?: IrProgram;
  /** Event-based gateways that instantiate the process. */
  readonly instantiate?: boolean;
  /** Event-based instantiating gateways: exclusive (one event) or parallel (all events) instantiation. */
  readonly eventGatewayType?: 'exclusive' | 'parallel';
  /** Id of the default outgoing flow. */
  readonly default?: string;
}

export interface IrSubProcess extends IrElementBase {
  readonly kind: 'subProcess';
  /** Id of the `IrScope` holding the inner elements. */
  readonly inner: string;
  readonly triggeredByEvent: boolean;
  readonly transaction: boolean;
  readonly adHoc?: IrAdHoc;
  /** An ad hoc subprocess that runs as a job (the Camunda 8 agent implementation of a task definition). */
  readonly binding?: JobBinding;
  readonly io?: IoMapping;
  readonly loop?: LoopSpec;
  readonly compensation?: string;
  readonly isForCompensation?: true;
  readonly async?: IrAsync;
  /** Tokens the activity consumes to start, and produces on each outgoing flow when it completes; omitted when 1. */
  readonly startQuantity?: number;
  readonly completionQuantity?: number;
}

export interface IrCallActivity extends IrElementBase {
  readonly kind: 'callActivity';
  /** The called bpmnProcessId. */
  readonly called: IrExpression;
  readonly binding: ResourceBinding;
  /** Inputs map parent variables into the child; outputs map child variables back; `propagateAll` copies every variable. */
  readonly propagate: IoMapping;
  readonly loop?: LoopSpec;
  readonly compensation?: string;
  readonly isForCompensation?: true;
  readonly async?: IrAsync;
  /** Tokens the activity consumes to start, and produces on each outgoing flow when it completes; omitted when 1. */
  readonly startQuantity?: number;
  readonly completionQuantity?: number;
}

export type IrElement = IrEvent | IrTask | IrGateway | IrSubProcess | IrCallActivity;
export type IrActivity = IrTask | IrSubProcess | IrCallActivity;

export interface IrAsync {
  readonly before: boolean;
  readonly after: boolean;
}

export interface IrAdHoc {
  readonly ordering: 'parallel' | 'sequential';
  readonly completionCondition?: IrProgram;
  readonly cancelRemainingInstances: boolean;
  /** Activities to activate when the subprocess starts (Camunda 8 active elements collection). */
  readonly activeElements?: IrProgram;
}

// ---- Bindings ----------------------------------------------------------------------------------

/** A job: a Camunda-style job (`mode: 'job'`) or a native Temporal activity (`mode: 'native'`). */
export interface JobBinding {
  readonly kind: 'job';
  readonly mode: 'job' | 'native';
  /** The job type, or the activity type for native bindings. */
  readonly type: IrExpression;
  /** A count, or a FEEL program producing one (Camunda 8 allows a retries expression). */
  readonly retries: number | IrProgram;
  readonly headers: Readonly<Record<string, string>>;
  readonly taskQueue?: string;
}

/** A form reference: a form id resolved at deployment, a form key, or an external reference. */
export interface FormReference {
  readonly kind: 'formId' | 'formKey' | 'externalReference';
  readonly value: IrExpression;
  readonly binding?: ResourceBinding;
}

export interface UserTaskBinding {
  readonly kind: 'userTask';
  readonly assignee?: IrExpression;
  readonly candidateUsers?: IrExpression;
  readonly candidateGroups?: IrExpression;
  readonly dueDate?: IrExpression;
  readonly followUpDate?: IrExpression;
  readonly priority?: IrExpression;
  readonly form?: FormReference;
  readonly headers: Readonly<Record<string, string>>;
}

export interface DecisionBinding {
  readonly kind: 'decision';
  readonly decisionId: IrExpression;
  readonly binding: ResourceBinding;
  readonly resultVariable: string;
}

/** A FEEL script task: evaluates `expression` and stores the result. */
export interface FeelScript {
  readonly kind: 'feelScript';
  readonly expression: IrProgram;
  readonly resultVariable: string;
}

// ---- IO, loops -------------------------------------------------------------------------------

/**
 * One variable mapping: evaluate `source` in the outer (inputs) or inner (outputs) context and assign `target`. A
 * missing `source` assigns null; a string `source` is a static value.
 */
export interface IoParameter {
  /** A variable name or a dotted path into a context. */
  readonly target: string;
  readonly source?: IrExpression;
  /**
   * When `'local'`: on inputs, evaluate `source` against the evaluating scope's own local variables only; on outputs,
   * write `target` into the evaluating scope's own local variables instead of propagating to the enclosing scope.
   */
  readonly scope?: 'local';
}

export interface IoMapping {
  readonly inputs: readonly IoParameter[];
  readonly outputs: readonly IoParameter[];
  /** Call activities: copy every variable into the child and back to the parent. */
  readonly propagateAll?: { readonly toChild: boolean; readonly toParent: boolean };
}

export type LoopSpec = IrStandardLoop | IrMultiInstance;

export interface IrStandardLoop {
  readonly kind: 'standard';
  readonly condition?: IrProgram;
  readonly testBefore: boolean;
  readonly maximum?: number;
}

export interface IrMultiInstance {
  readonly kind: 'multiInstance';
  readonly sequential: boolean;
  /** Id of the multi-instance body scope. */
  readonly body: string;
  readonly cardinality?: IrProgram;
  readonly inputCollection?: IrProgram;
  readonly inputElement?: string;
  readonly outputCollection?: string;
  readonly outputElement?: IrProgram;
  readonly completionCondition?: IrProgram;
  readonly behavior: 'all' | 'one' | 'complex' | 'none';
}

// ---- Events ----------------------------------------------------------------------------------

/** A timer: a literal ISO 8601 value or a FEEL program producing one. */
export interface IrTimer {
  /** Absent when the timer event definition has no timeDate, timeDuration or timeCycle. */
  readonly kind?: 'date' | 'duration' | 'cycle';
  /** Absent when the value is empty: the timer never fires (ADR 0001 coordinator default 2026-12-01). */
  readonly value?: IrExpression;
  /** Present only on a cycle whose literal value is a cron expression (Quartz or Spring, five to seven fields). */
  readonly syntax?: 'cron';
}

export type IrSingleEventDefinition =
  | { readonly type: 'none' }
  /** `message` is an `IrMessage` id; absent only on catch events that accept any message (not executable). */
  | { readonly type: 'message'; readonly message?: string }
  | { readonly type: 'signal'; readonly signal?: string }
  | { readonly type: 'timer'; readonly timer: IrTimer }
  /** `error` is an `IrError` id; absent on a catch means catch every error. */
  | { readonly type: 'error'; readonly error?: string }
  | { readonly type: 'escalation'; readonly escalation?: string }
  /** `activity` absent means compensate the whole scope. */
  | { readonly type: 'compensation'; readonly activity?: string; readonly waitForCompletion: boolean }
  /** `condition` absent: the condition was empty, so the event never triggers. */
  | { readonly type: 'conditional'; readonly condition?: IrProgram; readonly variableNames?: readonly string[]; readonly variableEvents?: readonly string[] }
  /** Link throw events carry the resolved catch element id in `target`. */
  | { readonly type: 'link'; readonly name: string; readonly target?: string }
  | { readonly type: 'cancel' }
  | { readonly type: 'terminate' };

export type IrEventDefinition =
  | IrSingleEventDefinition
  /** Multiple (any one triggers) and parallel multiple (all must trigger) definition sets; never nested. */
  | { readonly type: 'multiple'; readonly parallel: boolean; readonly definitions: readonly IrSingleEventDefinition[] };

// ---- Flows, scopes, definitions ----------------------------------------------------------------

export interface IrFlow {
  readonly id: string;
  readonly scope: string;
  readonly source: string;
  readonly target: string;
  readonly condition?: IrProgram;
  readonly isDefault: boolean;
  readonly name?: string;
  /** Vendor data the engine does not execute (for example Camunda 7 `camunda:properties` on a flow), kept for export. */
  readonly extensions?: Readonly<Record<string, Json>>;
}

export type IrScopeKind = 'process' | 'subProcess' | 'eventSubProcess' | 'transaction' | 'adHocSubProcess' | 'multiInstanceBody';

export interface IrScope {
  readonly id: string;
  readonly kind: IrScopeKind;
  /** Enclosing scope; omitted only for the process scope. */
  readonly parent?: string;
  /** The element that owns this scope (subprocess or multi-instance activity); omitted for the process scope. */
  readonly owner?: string;
  /** Ids of the elements directly inside, sorted. */
  readonly elements: readonly string[];
  /** Ids of the start events directly inside (none-start first is not implied; sorted). */
  readonly startEvents: readonly string[];
}

export interface IrMessage {
  readonly id: string;
  readonly name: IrExpression;
  readonly correlationKey?: IrProgram;
  /** Camunda 8 message time to live for buffered start messages, as ISO 8601 duration. */
  readonly timeToLive?: string;
  readonly extensions?: Readonly<Record<string, Json>>;
}

export interface IrSignal {
  readonly id: string;
  readonly name: IrExpression;
  readonly extensions?: Readonly<Record<string, Json>>;
}

export interface IrError {
  readonly id: string;
  readonly code?: IrExpression;
  readonly name?: string;
  readonly extensions?: Readonly<Record<string, Json>>;
}

export interface IrEscalation {
  readonly id: string;
  readonly code?: IrExpression;
  readonly name?: string;
  readonly extensions?: Readonly<Record<string, Json>>;
}

export interface IrDataObject {
  readonly id: string;
  readonly scope: string;
  /** The variable name the data object maps to (its name, else its id). */
  readonly variable: string;
  readonly isCollection: boolean;
}

export interface IrDataStore {
  readonly id: string;
  readonly name?: string;
  readonly capacity?: number;
  readonly isUnlimited: boolean;
}

export interface IrCollaboration {
  readonly id: string;
  readonly participants: readonly IrParticipant[];
  readonly messageFlows: readonly IrMessageFlow[];
}

export interface IrParticipant {
  readonly id: string;
  readonly name?: string;
  /** The bpmnProcessId of the participant's process, when it has one. */
  readonly processRef?: string;
}

export interface IrMessageFlow {
  readonly id: string;
  /** Element or participant id. */
  readonly source: string;
  readonly target: string;
  readonly message?: string;
}

// ---- Diagnostics -------------------------------------------------------------------------------

/** A static diagnostic from a producer or validator. `code` is stable and documented; message text is not. */
export interface IrDiagnostic {
  readonly code: string;
  readonly severity: 'error' | 'warning';
  readonly message: string;
  /** The source element id or IR path the diagnostic is about. */
  readonly element?: string;
}
