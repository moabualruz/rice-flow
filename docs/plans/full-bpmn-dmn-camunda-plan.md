# Plan: full BPMN 2.0, full DMN 1.5, Camunda ingest and a unified Camunda-compatible and Temporal-native API

State: completed (verified on `main` at `ad10d35` with workspace build-order fix in `package.json`). Decision record: [ADR 0001](../adr/0001-full-bpmn-dmn-and-camunda-compatible-api-on-temporal.md).
Date: 2026-11-30.

## Goal and finish line

rice-flow executes any BPMN 2.0.2 process and any DMN 1.5 model, ingests and exports Camunda 7 and Camunda 8 models,
and serves one API that is Camunda 8 Orchestration Cluster REST compatible and exposes the whole Temporal WorkflowService
and OperatorService surface, all on Temporal. Done means every acceptance gate below is green in `npm run gate` (or a
named gate script it calls) and the existing bounded packages are byte-identical in behavior and identity.

| Gate | Pass condition |
| --- | --- |
| G1 DMN TCK | Every compliance level 2 and 3 test of the pinned DMN TCK passes; unsupported, skipped or erroring counts as failure |
| G2 BPMN interchange | Every MIWG reference model imports and exports round trip with no semantic diff beyond documented vendor-data losses, and every one of its 39 processes compiles to the IR and runs (ADR 0001 ruling 2026-12-01) |
| G3 BPMN execution | Every case of the owned execution corpus produces its expected trace, on the pure reducer and on a Temporal test server |
| G4 Camunda ingest | Every license-cleared Camunda 7 and Camunda 8 fixture converts, runs and exports; lossy conversions report, never drop |
| G5 Camunda API | Apache-licensed Camunda 8 clients run their end-to-end scenarios against `/v2` |
| G6 Temporal API | The Temporal CLI, an SDK client and worker, and Temporal UI work through the gateway; every proto HTTP route answers |
| G7 Replay and upgrade | The recorded history corpus replays on each release; pinned versioning and migration scenarios pass |
| G8 Coexistence | Existing package tests, identity strings and the bounded profile are unchanged; the portability check covers new portable packages |

Acceptance evidence recorded on `main` (`npm run gate`, `npm run test:store-backends`, `npm run e2e`):

- G1 DMN TCK: 34/34 harness tests (`@moabualruz/rice-flow-dmn-tck`), 2404/2404 FEEL slice cases (`@moabualruz/rice-flow-feel`, 21/21 suites), and 3437/3437 compliance level 2 and 3 DMN cases (`@moabualruz/rice-flow-dmn`, 6/6 suites).
- G2 BPMN interchange: 22/22 MIWG reference models (39 processes) round-trip (`@moabualruz/rice-flow-interchange` 149/149, `@moabualruz/rice-flow-bpmn` 51/51) and compile and run on Temporal (`@moabualruz/rice-flow-bpmn-temporal` `test:temporal` 23/23).
- G3 BPMN execution: 98/98 corpus cases in `packages/bpmn-corpus/corpus/reducer-passing.json` (`@moabualruz/rice-flow-bpmn-runtime` 111/111, `@moabualruz/rice-flow-bpmn-corpus` 30/30).
- G4 Camunda ingest: 345/345 tests (`@moabualruz/rice-flow-camunda`).
- G5 Camunda API & G6 Temporal API: 217/217 unit/conformance tests (`@moabualruz/rice-flow-api`; 96/102 in-scope `/v2` endpoints served with 6 `/cluster/v2/*` endpoints deferred, `/rice-flow/v1/*` real ports wired via `createRiceFlowPorts`, 114 `/api/v1/*` HTTP bindings and 138 Temporal gRPC RPCs verified), 149/149 live store backend tests (`npm run test:store-backends` across PostgreSQL and OpenSearch), and 37/37 live scenarios in `npm run e2e` (including `golden.fixtures` on both `postgres` and `opensearch`).
- G7 Replay and upgrade: 27 recorded histories in `packages/bpmn-temporal/test/histories/` replayed plus pinned Worker Deployment Versioning and migration suites.
- G8 Coexistence: bounded packages unchanged (`@moabualruz/rice-flow-model` 50/50, `@moabualruz/rice-flow-decision-engine` 52/52, `@moabualruz/rice-flow-workflow-engine` 11/11) and `scripts/*.test.mjs` coexistence and portability guards green (14/14).

## Package layout

See ADR 0001 section 1. New packages: `feel`, `dmn`, `interchange`, `bpmn`, `bpmn-runtime`, `bpmn-temporal`, `camunda`,
`store`, `runtime-services`, `api`. Each is an npm workspace with its own build, typecheck and tests wired into the root
`build`, `test` and gate in dependency order. Portable packages (`feel`, `dmn`, `bpmn`, `bpmn-runtime`, the workflow entry of
`bpmn-temporal`) join the import-closure portability test.

## Interface contracts

These sketches are the contracts units build against from day one. A unit that needs a change to one opens a small PR
that edits this section and the owning package's types together; consumers then follow.

### C1 FEEL (`rice-flow-feel`)

```ts
export type FeelValue =
  | null | boolean | string | FeelNumber | FeelDate | FeelTime | FeelDateTime
  | FeelDaysTimeDuration | FeelYearsMonthsDuration | FeelRange | FeelList | FeelContext | FeelFunction;
export interface FeelNumber { readonly kind: 'number'; readonly decimal: string } // IEEE 754 decimal128 semantics
export interface FeelEnvironment {
  readonly variables: FeelContext;
  readonly now: FeelDateTime;                 // injected; workflow time inside Temporal
  readonly externalFunctions?: ExternalFunctionRegistry; // e.g. fixed java.lang subset
  readonly limits: { readonly maxSteps: number; readonly maxListLength: number; readonly maxDepth: number };
}
export interface FeelProgram { readonly ast: unknown; readonly source: string; readonly evaluator: EvaluatorIdentity }
export interface FeelEvaluator {
  readonly identity: EvaluatorIdentity;                      // { id, version, implementationDigest }
  compileExpression(source: string, names: readonly string[]): FeelProgram | FeelDiagnostics;
  compileUnaryTests(source: string, names: readonly string[]): FeelProgram | FeelDiagnostics;
  evaluate(program: FeelProgram, env: FeelEnvironment, input?: FeelValue): FeelResult; // { value, warnings }
}
export function toJson(value: FeelValue): Json; export function fromJson(json: Json): FeelValue;
```

Programs are serializable (the IR stores them). Evaluation is pure and deterministic; it never reads host time, locale or
random state.

### C10 JUEL (`rice-flow-juel`)

Owner decision 2026-12-01: every expression language a BPMN model uses runs, and Camunda 7 JUEL is executed as JUEL,
never refused. `packages/juel` is portable (no rice-flow runtime dependency, no Node built-ins, DOM or host globals) and
is consumed by the BPMN compiler (U05, U06) and the Camunda converters (U14).

```ts
export interface JuelProgram { readonly kind: 'juel'; readonly source: string; readonly ast: JuelNode /* JSON */;
  readonly expectedType: 'object' | 'string' | 'boolean' | 'long' | 'double';
  readonly identifiers: readonly string[]; readonly functions: readonly string[]; readonly literal: boolean;
  readonly evaluator: EvaluatorIdentity }
export interface JuelResolver { resolve(name: string): JuelValue | undefined }   // engine objects and beans
export interface JuelHostObject { readonly type: string; get(property: string): JuelHostResult;
  invoke(method: string, args: readonly JuelValue[]): JuelHostResult }      // execution, task, beans; may report effects
export interface JuelEnvironment { readonly variables: { readonly [name: string]: Json }; readonly resolver?: JuelResolver;
  readonly functions?: JuelFunctionRegistry; readonly limits: { maxSteps: number; maxDepth: number; maxStringLength: number } }
export type JuelResult = { ok: true; value: Json; effects: readonly JuelEffect[] } | { ok: false; failure: { code: string; message: string } };
export interface JuelEvaluator {
  readonly identity: EvaluatorIdentity;
  compileExpression(source: string, options?: { expectedType?: JuelProgram['expectedType'] }): JuelProgram | JuelDiagnostics;
  evaluate(program: JuelProgram, env: JuelEnvironment): JuelResult;
  toFeel(program: JuelProgram): string | undefined;                           // exact translation only; an optimization
}
```

Coercion follows EL 2.2 section 1.18; Java String, Collection, Map and Number methods on values come from one fixed, tested
table; `execution.setVariable` and similar host calls return effects the engine applies. An unknown identifier, function
or method is a runtime failure with a stable code, which the engine raises as an incident. How an IR expression records
its language (FEEL, JUEL or XPath) belongs to U05 and U06. The IR stores `IrJuelProgram` (`kind`, `source`, `ast`, an
optional `expectedType`, `evaluator`): `toIrJuelProgram` drops the fields derivable from the AST, and `evaluate` accepts
either form. `compileJuelCollection` compiles a Camunda 7 `camunda:list` or `camunda:map` parameter with JUEL entries to
one program whose root is a rice-flow `list` or `map` node (EL 2.2 has no collection literal); it evaluates to a JSON
array or object.

### C2 DMN (`rice-flow-dmn`)

```ts
export interface DmnDefinitions { /* typed DMN 1.5 model: decisions, inputData, BKMs, decision services,
  itemDefinitions, imports, each boxed expression kind; produced by rice-flow-interchange */ }
export interface CompiledDmn { readonly sha256: string; readonly namespace: string; readonly evaluator: EvaluatorIdentity }
export interface DmnEvaluator {
  compile(defs: DmnDefinitions, imports: readonly DmnDefinitions[]): CompiledDmn | DmnDiagnostics;
  evaluateDecision(model: CompiledDmn, decision: string, input: FeelContext, env: Omit<FeelEnvironment, 'variables'>): DmnResult;
  evaluateService(model: CompiledDmn, service: string, input: FeelContext, env: Omit<FeelEnvironment, 'variables'>): DmnResult;
}
export interface DmnResult {
  readonly outputs: Readonly<Record<string, FeelValue>>;
  readonly decisions: readonly { id: string; result: FeelValue; matchedRules: readonly string[]; errors: readonly string[] }[];
}
```

### C3 BPMN IR (`rice-flow-bpmn`, schema id `rice-flow.bpmn-ir/1`)

```ts
export interface BpmnIr {
  readonly schema: 'rice-flow.bpmn-ir/1';
  readonly sha256: string;                    // canonical JSON hash, excluding sha256
  readonly bpmnProcessId: string;
  readonly feel: EvaluatorIdentity;
  readonly elements: readonly IrElement[];    // flat, indexed by stable id
  readonly flows: readonly IrFlow[];          // { id, source, target, condition?: FeelProgram, isDefault }
  readonly scopes: readonly IrScope[];        // process, subprocess, event subprocess, transaction, MI body
  readonly messages: readonly IrMessage[]; readonly signals: readonly IrSignal[];
  readonly errors: readonly IrError[]; readonly escalations: readonly IrEscalation[];
  readonly collaboration?: IrCollaboration;   // participants, message flows
  readonly source: { readonly format: 'bpmn' | 'camunda7' | 'camunda8'; readonly resourceSha256: string };
}
export type IrElement =
  | { kind: 'startEvent' | 'endEvent' | 'intermediateCatch' | 'intermediateThrow' | 'boundaryEvent'; id: string; scope: string;
      event: IrEventDefinition; interrupting?: boolean; attachedTo?: string }
  | { kind: 'task'; id: string; scope: string; taskType: 'service' | 'send' | 'receive' | 'user' | 'manual' | 'script'
      | 'businessRule' | 'none'; binding?: JobBinding | UserTaskBinding | DecisionBinding | FeelScript; io: IoMapping;
      loop?: LoopSpec; compensation?: string; async?: { before: boolean; after: boolean } }
  | { kind: 'gateway'; id: string; scope: string; gatewayType: 'exclusive' | 'parallel' | 'inclusive' | 'complex' | 'eventBased';
      activation?: FeelProgram; instantiate?: boolean; default?: string }
  | { kind: 'subProcess'; id: string; scope: string; inner: string; triggeredByEvent: boolean; transaction: boolean; loop?: LoopSpec }
  | { kind: 'callActivity'; id: string; scope: string; called: FeelProgram | string; binding: 'latest' | 'deployment' | 'version';
      propagate: IoMapping; loop?: LoopSpec };
export interface JobBinding { readonly mode: 'job' | 'native'; readonly type: FeelProgram | string; readonly retries: number;
  readonly headers: Readonly<Record<string, string>>; readonly taskQueue?: string }
```

The supporting types the Camunda units (U13, U14) produce and the engines consume. An `IrExpression` is a precompiled FEEL
program or a static literal; Camunda 8 writes FEEL with a leading `=`, anything else is a static value.

```ts
export type IrExpression = FeelProgram | string;
export interface IoMapping { readonly inputs: readonly IoParameter[]; readonly outputs: readonly IoParameter[];
  readonly propagateAll?: { readonly toChild: boolean; readonly toParent: boolean } } // call activity variable propagation
export interface IoParameter { readonly target: string; readonly source?: IrExpression } // no source maps null
export type ResourceBinding = { readonly mode: 'latest' | 'deployment' } | { readonly mode: 'versionTag'; readonly versionTag: string }
  | { readonly mode: 'version'; readonly version: number };
export interface FormReference { readonly kind: 'formId' | 'formKey' | 'externalReference'; readonly value: IrExpression;
  readonly binding?: ResourceBinding }
export interface UserTaskBinding { readonly form?: FormReference; readonly assignee?: IrExpression;
  readonly candidateUsers?: IrExpression; readonly candidateGroups?: IrExpression; readonly dueDate?: IrExpression;
  readonly followUpDate?: IrExpression; readonly priority?: IrExpression; readonly headers: Readonly<Record<string, string>> }
export interface DecisionBinding { readonly decisionId: IrExpression; readonly resultVariable: string; readonly binding: ResourceBinding }
export interface FeelScript { readonly expression: FeelProgram; readonly resultVariable: string }
export type LoopSpec =
  | { readonly kind: 'multiInstance'; readonly sequential: boolean; readonly cardinality?: FeelProgram;
      readonly inputCollection?: FeelProgram; readonly inputElement?: string; readonly outputCollection?: string;
      readonly outputElement?: FeelProgram; readonly completionCondition?: FeelProgram }
  | { readonly kind: 'standard'; readonly condition?: FeelProgram; readonly testBefore: boolean; readonly maximum?: number };
export interface IrListener { readonly event: 'start' | 'end' | 'creating' | 'assigning' | 'updating' | 'completing' | 'canceling';
  readonly job: JobBinding }
```

Every `IrElement` may also carry `listeners?: readonly IrListener[]` (execution and user task listeners, run as jobs) and
`extensions?: Readonly<Record<string, Json>>` (vendor data the engine does not execute, such as `zeebe:properties` or a
version tag, kept so export is lossless). `JobBinding.retries` accepts `number | FeelProgram` (Camunda 8 allows a FEEL
retries expression). A `callActivity` binding also accepts `{ mode: 'versionTag'; versionTag }` as in `ResourceBinding`.
The IR itself also carries optional process `listeners` and `extensions`; messages, signals, errors and escalations carry
optional `extensions`; and a subprocess (an ad hoc subprocess run as a Camunda 8 agent job) carries an optional `binding:
JobBinding`. The Camunda units overlay these from their fragments, so no vendor data is lost on the way to the IR. Sequence flows carry optional `extensions`, and events and gateways carry the optional `async` that activities
already have (Camunda 7 `asyncBefore` and `asyncAfter`).

`IrEventDefinition` covers none, message (name, correlation key program), signal, timer (date, duration or cycle program),
error (code), escalation (code), compensation (activity ref, waitForCompletion), conditional (condition program, variable
filter), link (name), cancel and terminate, plus multiple and parallel multiple sets.

Landed in `packages/bpmn/src/ir.ts` (the authority; the sketches above summarize it), with every supporting type above.
Refinements: every task binding carries a `kind` discriminant (`job`, `userTask`, `decision`, `feelScript`) so the union
narrows; `callActivity.binding` is a `ResourceBinding`; a multi-instance `LoopSpec` adds `body` (the id of its
`multiInstanceBody` scope) and `behavior` (`all` for Camunda models); elements carry an optional `name`; events may carry
`io` and a `JobBinding`; activities add `isForCompensation` (present only when true); subprocesses add `adHoc`, `io` and
`async`; activities add `startQuantity` and `completionQuantity` (omitted when 1); receive tasks add `message` and
`instantiate`; gateways add `eventGatewayType`; flows carry their `scope`; timers are
`{ kind, value: IrExpression }`; the IR adds `dataObjects`, `dataStores`, `name` and `versionTag`. Canonical form: every
table and id list sorted by id, optional fields omitted, scope ids are the process id, the subprocess id or
`<activityId>#body`. Producers seal with `sealIr` and check with `validateIr` (schema in
`packages/bpmn/schema/bpmn-ir.schema.json`). `compileBpmn` takes the language of undeclared expressions from
`defaultExpressionLanguage` (BPMN default XPath); the execution corpus declares FEEL, so its runner needs no default, and
Camunda 8 producers pass FEEL.

Expression languages (ADR 0001 ruling 2026-12-01; landed with `rice-flow-xpath` and the `rice-flow-juel` compiler seam). Additive, so existing IR hashes
stay: `FeelProgram` is unchanged (U01 owns it); every expression slot widens from `FeelProgram` to
`IrProgram = FeelProgram | IrXPathProgram | IrJuelProgram | IrUnevaluableProgram`, discriminated by `kind`. `IrXPathProgram { kind: 'xpath'; source;
namespaces: Record<prefix, uri>; result: 'boolean' | 'value'; ast: Json; evaluator }` (plus `IrUnevaluableProgram { kind:
'unevaluable'; source; language; reason }` for a body valid in no language) carries the in-scope namespace bindings
because the XML is gone at runtime; `IrJuelProgram` is re-exported from the C10 contract of `rice-flow-juel` (U14). The IR pins one
evaluator identity per language used (`BpmnIr.evaluators`, omitted when only FEEL). `compileBpmn` takes per-language
compilers by injection (`languages: { xpath?, juel? }`, like `feel`), so `bpmn` imports no evaluator. Compile-time
rewrites with no IR change: a DMN MODEL `literalExpression` body unwraps to its declared language (other boxed kinds are unevaluable); a body that fails in its declared language and has the Camunda 8 `=` form is FEEL, and the `${...}` form is
JUEL. Runtime: `byLanguage({ feel, xpath?, juel? })` in `bpmn-runtime` is the one dispatcher behind `env.feel` (an unevaluable
program or a missing evaluator fails, which the engine raises as an incident), so U07 and U11 do not switch on `kind`. The BPMN XPath extension functions (`bpmn:getDataObject` and the rest of the spec's
table) resolve against the variable scope; the JSON to XPath value mapping is documented with the evaluator. Empty timers
and empty conditions follow the ADR 0001 coordinator defaults: an empty timer compiles to a timer event that never fires
(`IrTimer.kind` and `value` become optional; no value means never; an empty conditional event condition likewise). A cron timeCycle compiles to `{ kind: 'cycle', value, syntax: 'cron' }`; the cron grammar (and, from U07, parse and
next occurrence) lives in `packages/bpmn/src/cron.ts`, the one module the compiler, the engine and the Temporal adapter share with a warning, and an empty condition compiles to no condition with
a warning. G2 runs are proven by the reducer corpus and by U11 running the 39 MIWG processes on a Temporal dev server.

### C4 Token engine (`rice-flow-bpmn-runtime`)

```ts
export interface EngineState { /* tokens, element instance tree, variable scopes, subscriptions, compensation log,
  incidents, key block, dedupe window, sequence; JSON serializable for continue-as-new */ }
export type EngineEvent =
  | { type: 'start'; variables: Json; startEvent?: string; key: KeyBlock }
  | { type: 'jobCompleted' | 'jobFailed' | 'jobError'; jobKey: string; payload: Json }
  | { type: 'timerFired'; timerId: string } | { type: 'message'; subscriptionId: string; messageKey: string; variables: Json }
  | { type: 'signal'; name: string; variables: Json } | { type: 'childCompleted' | 'childFailed'; childKey: string; payload: Json }
  | { type: 'decisionEvaluated'; requestId: string; result: Json } | { type: 'userTaskCompleted'; userTaskKey: string; variables: Json }
  | { type: 'setVariables'; scopeKey: string; variables: Json; local?: boolean } | { type: 'cancel' }
  | { type: 'modify'; plan: ModificationPlan } | { type: 'migrate'; plan: MigrationPlan; target: BpmnIr }
  | { type: 'resolveIncident'; incidentKey: string } | { type: 'keys'; key: KeyBlock }; // every event may carry inputId?: string
export type EngineCommand =
  | { type: 'scheduleJob'; job: JobRequest } | { type: 'cancelJob'; jobKey: string }
  | { type: 'startTimer'; timerId: string; at: string } | { type: 'cancelTimer'; timerId: string }
  | { type: 'openSubscription' | 'closeSubscription'; subscription: Subscription }
  | { type: 'startChild' | 'cancelChild'; child: ChildRequest } | { type: 'evaluateDecision'; request: DecisionRequest }
  | { type: 'createUserTask' | 'cancelUserTask'; task: UserTaskRequest } | { type: 'throwSignal' | 'publishMessage'; payload: Json }
  | { type: 'project'; records: readonly ProjectionRecord[] } | { type: 'raiseIncident'; incident: Incident }
  | { type: 'complete'; variables: Json } | { type: 'terminate' } | { type: 'requestKeys'; count: number };
export function step(ir: BpmnIr, state: EngineState, event: EngineEvent, env: { now: string; feel: ExpressionEvaluator }):
  { state: EngineState; commands: readonly EngineCommand[] };
```

As built (U07): `env.feel` is an `ExpressionEvaluator` (JSON variables in, JSON value or failure out) that
`fromFeelEvaluator(evaluator, codec)` builds from a C1 `FeelEvaluator`, so engine state never holds FEEL values. A seen
`inputId` makes a step a no-op. The engine asks for keys with `requestKeys` and receives them as a `keys` event. As built
(U08): `start` takes an optional `processInstanceKey`, so a call activity child keeps the key its parent allocated. `start` also takes per-deployment `options`
(`terminateEndEvent`, ADR 0001 ruling), kept in state for the life of the instance. The `activateElements` event
(`{ elementInstanceKey, elements, variables? }`) selects activities of a running ad hoc subprocess; `adHocProblems` gives
the refusal reasons for the update validator. As built (U17): `ModificationPlan` holds `activate`, `move` and `terminate`
instructions (Camunda 8 `/v2` shapes; `VariableInstruction`, `AncestorScope`), and `modificationProblems(ir, state, plan)`
and `migrationProblems(source, state, plan, target)` give the refusal reasons for the `modify` and `migrate` update
validators; a plan with problems is refused whole and the reducer ignores it. Migration emits `migrated` records for
element instances, jobs, user tasks, incidents, timers and subscriptions.
Each taken sequence flow is a projection
record (`valueType: sequenceFlow`, intent `taken`, a fresh key, the flow id as `elementId`, the source element instance, the
scope, `{ sourceElementId, targetElementId, takenAt }`) for the store's sequence flow and history projections (C6). Payload
shapes and the full type definitions are in `packages/bpmn-runtime/src/types.ts` and its README.

### C5 Execution trace (conformance corpus)

```ts
export interface ExecutionCase { id: string; clause: string; title: string; bpmn: string; calledBpmn?: readonly string[];
  dmn?: readonly string[]; clock: string; tags?: readonly string[]; inputs: readonly CorpusInput[];
  expected: readonly TraceEntry[]; source: { origin: string; license: 'Apache-2.0' | 'MIT'; path?: string; modified?: string } }
export type TraceEntry = { element: string; transition: 'activated' | 'completed' | 'terminated' | 'compensated'
  | 'errorThrown' | 'escalated'; instance: number } | { command: EngineCommand['type']; match: Json }
  | { unordered: readonly (readonly TraceEntry[])[] };
export interface CorpusSubject { name: string; run(testCase: LoadedCase): SubjectResult | Promise<SubjectResult> }
```

The corpus lives in its own package, `packages/bpmn-corpus` (`rice-flow-bpmn-corpus`), a test-only package whose
format, loader, matcher and runner depend on no engine. Its reducer subject compiles each case with `bpmn` and runs it on
`bpmn-runtime`; a ratchet in the gate (`corpus/reducer-passing.json`, a list of passing case ids that only grows) makes
engine changes keep or extend conformance. `bpmn-temporal` and the end-to-end harness plug in their own subjects. Inputs are
`CorpusInput`, not raw `EngineEvent`: they name BPMN elements (and messages by name and correlation key) and each subject
resolves the engine-generated job, timer and subscription ids from the commands it has seen. Subjects report element
transitions and commands normalized to `{ command, element, ...fields }`. `instance` is a per-element label bound one to
one to the engine's activation count; `unordered` marks orders the specification leaves open. Tags default from the clause
registry (`core` U07; `scopes`, `compensation`, `transaction`, `multi-instance` U08). The package README holds the full
matching rules, trace conventions and normalized command fields.

Corpus models are plain BPMN 2.0 that the IR compiler (U05) and the reducer (U07, U08) must accept as follows:
`definitions/@expressionLanguage` is FEEL and conditions are bare FEEL (no leading `=`); timer definitions are ISO 8601
literals (`PT1H`, a date, `R/PT24H`); service and business rule tasks without a binding are jobs whose type is the element id (3
retries, no headers), a non-FEEL script task's job type is `script:<scriptFormat>`, a user task without a binding is a
plain user task, and a send task with a message publishes it; loop and multi-instance
expressions read `loopCounter` (1 based) and `numberOfInstances`, `numberOfActiveInstances`, `numberOfCompletedInstances`,
`numberOfTerminatedInstances`; a complex gateway's activation condition reads `activationCount` (tokens on its incoming
flows) and each incoming flow id as that gate's count, its outgoing conditions `waitingForStart`; process variables are the data context for data objects and data associations. In traces,
the process is an element, a loop or multi-instance activity reports its outer instance under the same id (activated
first, completed last), converging gateways report only when they fire, boundary and event sub-process start events only
when triggered, and link throw and catch events report like other flow nodes. A case may set
`format: camunda8` (ingested by `rice-flow-camunda` first). The `activateElements` input selects ad-hoc sub-process
activities (owner ruling 2026-12-01: ad-hoc sub-processes are supported); C4 needs a matching engine event. A case may set `options`; the first is
`terminateEndEvent` (owner ruling 2026-12-01): `complete` by default (Camunda 8: the process, or the sub-process, completes
after its other work is terminated) or `terminate` per deployment (BPMN 2.0.2 clause 13.5.6: the process is abnormally
terminated). The engine and the Temporal adapter carry the option per deployment; the corpus covers both modes.

### C6 Store (`rice-flow-store`)

Settled in `packages/store/src` (types are the contract; this sketch summarizes them):

```ts
export interface ProjectionStore {
  apply(records: readonly ProjectionRecord[], context: ApplyContext): Promise<ApplyResult>; // one instance; atomic; idempotent on sequence
  write(rows: readonly RowWrite[]): Promise<void>;                  // definitions, forms, deployments, decision instances
  search(entity: Entity, query: SearchQuery, options?: { text?: TextQuery; tenantIds?: string[] }): Promise<SearchPage>;
  query<E extends Entity>(entity: E, query: NormalizedQuery): Promise<BackendPage<E>>; // rice-flow native surfaces
  rank<E extends Entity>(entity: E, query: RankedTextQuery): Promise<RankedHit<E>[]>;  // relevance ranked text search
  get<E extends Entity>(entity: E, key: string): Promise<EntityRow<E> | undefined>;
  latestVersion(entity, id, tenantId): Promise<EntityRow | undefined>; // primary read, never a lagging index
  reserveStart(definitionKey, instanceKey): Promise<void>;
  reservedDefinition(instanceKey): Promise<Key | undefined>;
  drainDefinition(key, onlyIfDraining?: boolean): Promise<void>;
  readClock(): Promise<SharedClock>;
  setClock(pinnedAtMs: number | null): Promise<SharedClock>;
  decision(key): Promise<StoredDecision | undefined>;
  commitDecision(answer, rows): Promise<StoredDecision>;
  allocateKeys(count: number, operationId?: string): Promise<KeyBlock>; // bpmn-runtime KeyBlock [start, end); idempotent per id
}
export interface JobTable { insert(job: JobInsert): Promise<JobRow>; claim(type, worker, max, leaseMs, waitMs, options?): Promise<JobRow[]>;
  resolve(jobKey, outcome: JobOutcome): Promise<JobRow>; get(jobKey); pendingOutcomes(limit);
  acknowledgeOutcome(outcomeId, handedToken); releaseToken(jobKey, token) }
export interface CorrelationTable { publish(message): Promise<PublishResult>; correlate(message): Promise<CorrelateResult | undefined>;
  subscribe(sub: Subscription): Promise<MessageRow | Delivery | undefined>; unsubscribe(id); acknowledge(deliveryId): Promise<Delivery | undefined>;
  reject(deliveryId): Promise<Delivery | undefined>; replaceStartSubscriptions(bpmnProcessId, tenantId, starts);
  signalTargets(name, tenantId, signalKey?); releaseStart(processInstanceKey): Promise<Delivery | undefined>; sweep(): Promise<SweepResult> }
export interface SearchBackend { search(entity, query: NormalizedQuery): Promise<BackendPage>; get(entity, key) }
```

- `SearchQuery` is the Camunda `/v2` search body (`filter` with exact values, advanced operators and `$or`, `sort`, `page`
  with `from`/`limit` or `after`/`before`); `SearchPage` is `{ items, page: { totalItems, hasMoreTotalItems, startCursor,
  endCursor } }`. The store compiles Camunda filters (including `isLatestVersion`, variable filters, candidate group and
  user, tags and the process instance element and incident filters) to one normalized query that every search backend
  implements; `/v2` handlers pass the body through. Entity field schemas (`ENTITIES`) list the response fields in
  Camunda order.
- Search is pluggable: PostgreSQL is the default backend, OpenSearch an adapter, memory the reference; all pass one
  contract suite. PostgreSQL uses tsvector and GIN with language configurations, pg_trgm, unaccent, fuzzystrmatch,
  btree_gin and rum when available; ParadeDB `pg_search` is optional.
- `apply` takes bpmn-runtime's `ProjectionRecord` (value type and intent, U07 owns it) for one instance plus an
  `ApplyContext` from the Temporal adapter (batch time, tenant, definition key, id and version, parent, root and business
  keys); the store projects records to Camunda rows (`core/project.ts`). Cancellation closes a job or records its key
  until registration. Other job, subscription and timer records only advance the mark. Unknown pairs are counted.
  `KeyBlock` and the base `Subscription` are bpmn-runtime's types.
- Jobs keep Camunda pull semantics: claims with `SKIP LOCKED`, Camunda 8.10 job leasing (lease tokens fence stale
  commands), retries with back-off and fail variables, the zero-retry incident state, signed 32-bit priorities, and pending
  outcomes (own ids) the broker acknowledges after the Temporal async completion call. A task token carries exactly one
  outcome. Later outcomes wait for the next activity. Disconnect cleanup checks the activation id even without
  leasing. A job update applies retries, timeout and priority together or leaves the row unchanged.
- Projection rows change only under their own process instance; global entities take a null instance.
- Correlation follows Zeebe publish semantics: buffer while the time to live lasts, deliver at most once per process,
  one delivery per subscription at a time (interrupting subscriptions are consumed, non-interrupting ones reopen),
  correlate reports a new instance first, acknowledged deliveries with reject to re-route or re-buffer, message start uniqueness per correlation key, lease
  based redelivery through `sweep`. A repeating subscription acknowledges even the first buffered message.
  History deletion is refused until the keyed start is released. Signal retries reuse the original recipients and starts.
- A start holds its active definition until the first instance projection. Deletion and completion check reservations
  and running instances in the primary store under the same definition lock. Repeated deletion checks again.
- Clock changes advance a shared revision. Starts and updates carry it so delayed changes cannot undo a newer reset.

Entities: process definition, decision definition, decision requirements, form, process instance, element instance,
variable, job, user task, incident, message subscription, decision instance, deployment. Both a PostgreSQL and an
in-memory implementation pass one shared contract test suite.

### C7 Runtime services (`rice-flow-runtime-services`)

Job broker activity (`rf.job`), async completion, lease expiry and retry or incident handoff; correlation router
(`publish`, `correlate`, buffer TTL); signal broadcaster; deployment service (`deploy(resources) -> DeploymentResult`:
parse, convert, compile, hash, version, store, create or update timer start Schedules); decision activity
(`rf.decision`); projection local activity (`rf.project`).

### C8 Workflow surface (`rice-flow-bpmn-temporal`)

Workflow type `bpmnProcessInstance(input: { definitionKey, irSha256, processDefinitionVersion, variables, startEvent?, keyBlock,
tenantId?, businessId?, parent?, resumed? })`. The process instance key is `keyBlock.start` and the workflow id `pi-<keyBlock.start>`.
Updates: `deliverMessage` (rejects when the subscription is closed, so the router re-buffers; sent with update-with-start
for a message start event, where the message is the start and its variables join the start event), `completeUserTask`,
`setVariables`, `modify`, `migrate` (refused with the engine's `migrationProblems`; an accepted plan continues as new on the
target definition), `resolveIncident`. Signals: `broadcastSignal`, `cancel`, and `childFinished` (a child instance reports
its end to the parent's current run, which survives the parent's continue-as-new). Queries: `elementInstances`,
`variables`, `tokens`, `state`. Input deduplication is the engine's (`inputId` on every event, window in engine state).
Patch ids under `rice-flow.bpmn.*`. Search attributes (within the self-hosted SQL limit of 10 Keyword):
`RfProcessDefinitionKey`, `RfBpmnProcessId`, `RfTenantId`, `RfParentProcessInstanceKey`. Timer start Schedules start the
launcher workflow `bpmnTimerStart`, which allocates a key block and starts `pi-<keyBlock.start>`.

Activities the workflow calls by name (`BpmnInstanceActivities` in `bpmn-temporal`; runtime services import these shapes):
`rf.loadDefinition` (refuses a hash mismatch); `rf.job` (job request plus instance context: tenant, definition key and
version, root instance, business id; async completion, idempotent on `jobKey`, a rescheduled job rebinds only the task
token); `rf.decision` (decision id, variables, workflow time and instance context; returns the evaluation key, output or
failure from the first committed evaluation of the request); `rf.project` (local activity: the engine's records with the store's `ApplyContext`, opened subscriptions with
their instance context and closed subscription ids; returns the buffered messages interrupting subscriptions drained, which the
workflow applies as message events); `rf.prepareChild` (called definition, version and the child's key block);
`rf.allocateInstance` and `rf.allocateKeys` (`{ start, end }` blocks; the engine's `requestKeys`); `rf.broadcastSignal`;
`rf.publishMessage`.

### C9 API (`rice-flow-api`)

Routes: `/v2/*` Camunda-compatible, `/api/v1/*` Temporal HTTP generated from pinned `temporalio/api` bindings, gRPC proxy for
`WorkflowService` and `OperatorService`, `/rice-flow/v1/*`. One auth middleware producing `Principal { subject, roles,
namespaces, tenants }`; one error shape per surface (Camunda problem detail for `/v2`, `google.rpc.Status` JSON for
`/api/v1`); one composed OpenAPI 3.1 document served at `/openapi.json`.

Launch contract: `startUnifiedServer` in `rice-flow-api` (`packages/api/src/serve.ts`, owned by U16). The U19 harness maps
onto it and passes `store`, `search` (`postgres`, or `opensearch` with a URL) and `workers: true` alongside, which the `/v2`
wiring (U15, U12) consumes; see `UnifiedServerOptions` in `packages/e2e/src/server.ts`.
Golden fixtures for byte-level `/v2` compatibility use the `rice-flow-golden-exchange/1` format in
`packages/e2e/src/golden.ts` and live in `packages/api/test/golden/camunda/`; the U19 harness replays them on both search
backends.

### Shared types and their owners

Types that cross units live in the owning unit's package from its first commit (as types only, before any behavior), so
dependents compile against them immediately.

| Type | Owning unit and package | Used by |
| --- | --- | --- |
| `FeelValue`, `FeelProgram`, `FeelEvaluator`, `EvaluatorIdentity` | U01, `feel` | U04, U05, U07, U13, U14 |
| `JuelProgram`, `JuelEvaluator`, `JuelResolver`, `JuelHostObject`, `JuelEnvironment` | U14, `juel` | U05, U06, U07, U11, U13 |
| `DmnDefinitions` | U03, `interchange`, type-only entry `@moabualruz/rice-flow-interchange/dmn/types` (types re-exported by `dmn`; `interchange` depends on no standards package) | U04, U12, U13, U14 |
| `BpmnIr` and every `Ir*` type, `JobBinding`, `IoMapping`, `LoopSpec` | U05, `bpmn` | U06, U07, U08, U11, U13, U14, U17 |
| `EngineState`, `EngineEvent`, `EngineCommand`, `KeyBlock`, `Subscription`, `JobRequest`, `ChildRequest`, `DecisionRequest`, `UserTaskRequest`, `ProjectionRecord`, `Incident`, `ModificationPlan`, `MigrationPlan` | U07, `bpmn-runtime` | U08, U09, U10, U11, U12, U17 |
| `ExecutionCase`, `TraceEntry`, `CorpusInput`, `CorpusSubject` | U09, `bpmn-corpus` | U07, U08, U11, U19 |
| `ProjectionStore`, `JobTable`, `CorrelationTable`, `SearchQuery`, `SearchPage` | U10, `store` | U11, U12, U15 |
| `Principal`, route table, error mapping | U16, `api` | U15, U19 |

Shared package scaffolding: U03 creates `packages/interchange` (U06 adds the BPMN half); U13 creates `packages/camunda`
(U14 adds the Camunda 7 half); U16 creates `packages/api` and its gateway core (U15 adds `/v2`).

## Work units

Start now means the unit can begin today against the contracts above with fakes; Depends lists what its acceptance needs.

| Unit | Scope | Contract it owns | Depends on | Start now |
| --- | --- | --- | --- | --- |
| U01 FEEL engine | `packages/feel`: gap analysis of `feelin` 8.2.2 against the FEEL TCK slice; adopt or fork per ADR rule; decimal128 numbers, temporal and duration semantics, ranges, all built-ins, `java` external function registry, limits | C1 | none | Yes |
| U02 DMN TCK harness | Vendor the pinned TCK with license and attribution; TypeScript runner for `testCases.xsd`; report (pass, fail, unsupported as fail); gate script; FEEL-only slice for U01 | runner API | none | Yes |
| U03 DMN 1.5 interchange | `packages/interchange` DMN half: DMN 1.4 and 1.5 moddle descriptors over `dmn-moddle`, typed `DmnDefinitions` mapping, write back, upstream offer | `DmnDefinitions` | none | Yes |
| U04 DMN evaluator | `packages/dmn`: DRG, every boxed expression, all hit policies and aggregations, BKM, decision services, item definition constraints, imports | C2 | U01 (real FEEL for G1), U03, U02 | Yes (against `feelin` behind C1) |
| U05 BPMN IR and compiler | `packages/bpmn`: IR schema and types, compiler from `bpmn-moddle` trees, FEEL precompile, static validation and diagnostics, canonical hash | C3 | U01 interface only | Yes |
| U06 BPMN interchange and MIWG | `packages/interchange` BPMN half: moddle parse and write, MIWG corpus vendoring (CC-BY attribution), round-trip gate G2 | parse API | U05 | Yes |
| U07 Token engine core | `packages/bpmn-runtime`: tokens, sequence flow, all five gateways (inclusive join reachability, complex activation), tasks, start and end events, timers, messages, signals, conditional and link events, IO mappings, data objects | C4 | U05 types | Yes |
| U08 Token engine scopes | Same package: embedded, event and transaction subprocesses, boundary events (interrupting and not), error, escalation, cancel, terminate, compensation, multi-instance and standard loop, call activity commands | C4 extensions | U07 first milestone (state shape) | After U07 M1 |
| U09 Execution corpus | `packages/bpmn-corpus`: owned spec-clause corpus in the C5 format; license-cleared fixtures from `bpmn-elements` (MIT) and Camunda 7, Operaton, Flowable and Activiti tests (Apache-2.0) with provenance; runner against the reducer | C5 | none | Yes |
| U10 Store | `packages/store`: PostgreSQL schema and migrations, in-memory implementation, shared contract tests, search query translation (filter, sort, from/limit and cursor paging), key allocation, job and correlation tables | C6 | none | Yes |
| U11 Temporal adapter | `packages/bpmn-temporal`: workflow, handlers, command execution, child workflows, continue-as-new with handler drain, worker deployment versioning setup, replay corpus recording | C8 | U07 (C4), U10 and U12 interfaces | Yes (against a fake reducer) |
| U12 Runtime services | `packages/runtime-services`: job broker with async completion, correlation router, signal broadcaster, deployment service, timer start Schedules, decision and projection activities | C7 | U10 interfaces, U04 and U05 for real deploys | Yes |
| U13 Camunda 8 ingest and export | `packages/camunda` zeebe half: every `zeebe:*` element to IR, FEEL `=` expressions, forms and deployment bundle, export to Camunda 8 BPMN | C3 producer | U05 | Yes |
| U14 Camunda 7 ingest and export | `packages/camunda` camunda half: every `camunda:*` element, JUEL to FEEL translator, delegate and script conversion to jobs, `processes.xml` archives, export where equivalent | C3 producer | U05 | Yes |
| U15 Camunda-compatible API | `packages/api` `/v2`: clean-room OpenAPI from docs; deployments, process definitions and instances (create, cancel, migrate, modify), jobs, messages, signals, user tasks, variables, incidents, decisions, expression evaluation, search, clock, topology | C9 `/v2` | U16 M1 (gateway skeleton: package, auth middleware, route registration), U10, U12 interfaces | Route inventory and handlers against fakes now; wiring after U16 M1 |
| U16 Temporal-native API and gateway core | `packages/api` core: auth and roles, namespace and tenant mapping, gRPC proxy for both services, authenticated `/api/v1` proxy to the Temporal frontend HTTP API with a route and role table generated from pinned `temporalio/api` bindings, error mapping, composed OpenAPI, proto bump diff tool; M1 is the gateway skeleton U15 builds on | C9 core | none | Yes |
| U17 Versioning and migration | Definition versioning rules, instance migration and modification plans (validation and application), replay gate G7, [upgrade runbook for worker deployments](../runbooks/worker-deployment-upgrade.md) | migration plan types | U08, U11 | After U11 M1 |
| U18 Profile coexistence | New `rice-flow-standard-v1` profile document and tests; portability test extension; guard that bounded identity strings and outputs are unchanged (G8); optional exporter from the bounded canonical model to the IR | profile | none | Yes |
| U19 End-to-end compatibility | Harness running Apache-licensed Camunda 8 clients, Temporal CLI, SDK and UI against the server on a Temporal dev server and PostgreSQL; G5 and G6 | e2e harness | U11, U12, U15, U16 for green | Yes (harness and scenarios) |

Start now: U01, U02, U03, U04, U05, U06, U07, U09, U10, U11, U12, U13, U14, U15, U16, U18, U19 (17 units; U15 wires into
the gateway after U16 M1). Start after a milestone: U08 (after U07 M1, the state shape) and U17 (after U11 M1, the workflow
running a linear process).

### Dependency graph

```
U01 FEEL -> U04 DMN <- U03 DMN interchange          U02 TCK harness -> gates U01, U04
U01 -> U05 IR -> U06 BPMN interchange
           U05 -> U07 core -> U08 scopes -> U17 migration
           U05 -> U13 Camunda 8, U14 Camunda 7
U10 store -> U12 runtime services -> U11 Temporal adapter <- U07
U16 gateway core -> U15 Camunda API (shares core)    U09 corpus -> gates U07, U08, U11
U11, U12, U15, U16 -> U19 end to end                 U18 coexistence: independent
```

### Acceptance tests per unit

| Unit | Acceptance |
| --- | --- |
| U01 | FEEL slice of the TCK 100 percent; owned edge suite (decimal, temporal, DST, null and error propagation); determinism test (same input, same output across runs and hosts); portability closure test |
| U02 | Runner reproduces the published pass count of a known engine result file format; refuses a missing or altered corpus; counts unsupported as failure (mutation test) |
| U03 | Every TCK `.dmn` file parses to `DmnDefinitions` and writes back with no semantic diff |
| U04 | G1 green: every compliance level 2 and 3 test; differential run against `dmn-elements` and Floken with every divergence explained |
| U05 | Every MIWG and corpus model compiles (the MIWG through every expression language, ADR 0001 ruling 2026-12-01); IR hash stable across runs; schema validation of every emitted IR |
| U06 | G2 green |
| U07 | Every corpus case tagged core is listed in the ratchet `packages/bpmn-corpus/corpus/reducer-passing.json` (the only corpus gate, ruling 2026-12-02), so it produces its expected trace on the pure reducer; property tests (token conservation at parallel joins, inclusive join never deadlocks on reachable tokens) |
| U08 | Every corpus case tagged scopes, compensation, transaction, multi-instance or adhoc is listed in the ratchet `packages/bpmn-corpus/corpus/reducer-passing.json` |
| U09 | Every case carries clause, provenance and license; runner reports per clause; no unlicensed fixture (provenance check) |
| U10 | Shared contract suite green on both implementations; concurrent claim and correlation races (no double claim, no lost or duplicate delivery) |
| U11 | G3 on a Temporal test server; continue-as-new under load preserves traces; replay of recorded histories; history stays below limits for a 100,000-step instance |
| U12 | Job lease expiry, retry to incident, BPMN error, early, duplicate and late messages, message start uniqueness, timer start schedule replace on redeploy |
| U13 | Camunda 8 fixtures (license-cleared, owned) convert, run and export; each `zeebe:*` element has a test |
| U14 | Camunda 7 fixtures (Apache-2.0 Camunda 7 and Operaton) convert, run and export; JUEL translation table tested; delegates become jobs |
| U15 | Clean-room route inventory test against the documented endpoint list; contract tests per route; G5 scenarios green with U19 |
| U16 | Every HTTP binding in the pinned protos answers with the upstream shape; gRPC proxy passes the Temporal CLI and SDK smoke; role checks on admin RPCs; proto bump diff reviewed |
| U17 | Migration and modification scenarios; pinned versioning rollout with old and new builds; G7 |
| U18 | G8 green; existing package tests unchanged |
| U19 | G5 and G6 green |

## Conformance, persistence, versioning and coexistence

These follow ADR 0001 sections 8, 9, 12 and 1; this plan does not restate them. Coexistence in one line: new packages
and a new profile beside the untouched bounded ones, and consumers opt in.

## Open owner decisions

The ADR's table lists each decision with the default that applies until the owner rules. No unit is blocked on them.
