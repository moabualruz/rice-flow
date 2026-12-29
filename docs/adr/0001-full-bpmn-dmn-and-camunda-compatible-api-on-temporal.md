---
status: accepted
date: 2026-11-30
---

# Full BPMN 2.0, full DMN 1.5 and a unified Camunda-compatible and Temporal-native API, alongside the bounded profile

## Context

rice-flow today ships one bounded profile (`rice-flow-bounded-v1`): a canonical workflow model (`rice-flow.workflow-model/1`)
interpreted inside Temporal by `@moabualruz/rice-flow-workflow-engine`, and an owned decision evaluator in
`@moabualruz/rice-flow-decision-engine` that handles UNIQUE and FIRST tables over typed values and no general FEEL. The
profile excludes BPMN interchange and token semantics on purpose (`wf.x.standard-interchange` in
`packages/model/profile/rice-flow-bounded-v1.json`). Existing consumers (the authoring editors in rice-ui, and the origin
product recorded in `docs/ORIGIN.md`) depend on that profile, its identity strings and its replay-compatible Temporal patch
ids.

The owner now requires full standards, not subsets:

1. Full BPMN 2.0.2 execution semantics: process and collaboration; exclusive, parallel, inclusive, complex and event-based
   gateways; every event type (start, intermediate catch and throw, boundary interrupting and non-interrupting, end) with
   message, signal, timer, error, escalation, compensation, conditional, link, cancel and terminate definitions; embedded
   subprocess, event subprocess, transaction subprocess and call activity; standard loop and multi-instance; data objects,
   data stores and IO; token semantics.
2. Full DMN 1.5 with complete FEEL: all hit policies and aggregations, every boxed expression, business knowledge models,
   decision services, item definitions and imports, passing the whole official DMN TCK.
3. Camunda 7 (`camunda:*`, JUEL) and Camunda 8 (`zeebe:*`, FEEL) ingestors and converters: job types, task definitions, IO
   mappings, form references and deployment artifact formats, with export where sensible.
4. One unified API: Camunda 8 Orchestration Cluster REST compatible process, job, message, signal, user task, variable,
   incident, decision and search endpoints mapped onto Temporal, plus the full Temporal WorkflowService and OperatorService
   surface (gRPC and the HTTP/JSON gateway) passed through or wrapped under the same auth, versioning and OpenAPI.

Research for this decision was done on 2026-11-30 against primary sources (registries, repositories, specifications and
official docs, cited in [Sources](#sources)), building on the origin product's earlier engine survey (recorded in its own
repository, not public), which rejected adopting a whole BPMN engine and measured Floken failing a pinned DMN TCK gate.

## Decision

Status `accepted` covers the scope (set by the owner directive) and the architecture below. The decisions listed under
[Open owner decisions](#open-owner-decisions-defaults-in-force-until-ruled) run on their stated defaults until the owner
rules; a ruling that differs amends this record.

### 1. Build a standards engine family beside the bounded engines; never change the bounded ones

New packages join the npm workspace. The three existing packages, the bounded profile, its schema ids, evaluator identity,
release format and Temporal patch ids are untouched. The new capability has its own profile (`rice-flow-standard-v1`),
its own IR schema id (`rice-flow.bpmn-ir/1`), its own evaluator identities and its own Temporal workflow type and patch id
namespace (`rice-flow.bpmn.*`). The bounded exclusion `wf.x.standard-interchange` stays true for the bounded profile: it
describes that profile, not the repository.

| Package (proposed name) | Role | Portable (runs in the Temporal workflow sandbox) |
| --- | --- | --- |
| `packages/feel` (`rice-flow-feel`) | Complete FEEL (DMN 1.5 chapter 10): parser, decimal numbers, temporal values, ranges, contexts, functions, unary tests | Yes |
| `packages/dmn` (`rice-flow-dmn`) | Full DMN 1.5 evaluator: DRG, every boxed expression, all hit policies, BKM, decision services, item definitions, imports | Yes (also runs in activities) |
| `packages/interchange` (`rice-flow-interchange`) | XML read and write: `bpmn-moddle`, a DMN 1.5 moddle descriptor, `camunda-*` and `zeebe-*` descriptors, MIWG round trip | No (deploy time only) |
| `packages/bpmn` (`rice-flow-bpmn`) | The compiled BPMN IR, its compiler from the moddle tree, static validation and diagnostics | Yes |
| `packages/bpmn-runtime` (`rice-flow-bpmn-runtime`) | Deterministic token engine: a pure reducer from state and event to state and commands | Yes |
| `packages/bpmn-temporal` (`rice-flow-bpmn-temporal`) | Temporal adapter: one workflow per process instance, handlers, child workflows, continue-as-new, activities | Workflow entry yes; activities no |
| `packages/camunda` (`rice-flow-camunda`) | Camunda 7 and 8 ingest to the IR and export back; JUEL to FEEL translation; deployment bundle formats | No |
| `packages/store` (`rice-flow-store`) | Projection, search, key allocation, job, message buffer and subscription store; PostgreSQL and in-memory implementations | No |
| `packages/runtime-services` (`rice-flow-runtime-services`) | Job broker, message correlation router, signal broadcaster, timer start schedules, deployment service | No |
| `packages/api` (`rice-flow-api`) | The unified API server: Camunda-compatible `/v2`, Temporal HTTP `/api/v1`, Temporal gRPC proxy, rice-flow `/rice-flow/v1`, one OpenAPI document | No |

The dependency direction is strictly downward: `feel` has no rice-flow dependency; `dmn` depends on `feel`; `bpmn`
depends on `feel` for expression compilation; `bpmn-runtime` depends on `bpmn` and `feel`; `bpmn-temporal` depends on
`bpmn-runtime`, `dmn` and `@temporalio/workflow`; `interchange` and `camunda` depend on `bpmn` and `dmn` types;
`store`, `runtime-services` and `api` sit on top. No new package is a dependency of `rice-flow-model`,
`rice-flow-decision-engine` or `rice-flow-workflow-engine`, so their pinned closures and the model's portability check stay
as they are.

### 2. Adopt, adapt or own: per building block

| Building block | Disposition | Reason |
| --- | --- | --- |
| `bpmn-moddle` 10.3.1, `moddle` 8.2.1, `moddle-xml` 12.3.2 (MIT, bpmn-io, maintained) | Adopt, pinned, deploy time only | Best maintained BPMN 2.0 metamodel; pure JS; used outside the workflow sandbox, so its runtime does not touch determinism |
| `dmn-moddle` 12.2.1 (MIT) | Adapt: add DMN 1.4 and 1.5 descriptors (boxed conditional, filter, iterator, `typeConstraint`, 1.5 namespaces), offer upstream | Upstream reads and writes DMN 1.3 only; the TCK corpus is entirely DMN 1.5 |
| `zeebe-bpmn-moddle` 2.0.0, `camunda-bpmn-moddle` 8.0.2, `camunda-dmn-moddle` 1.3.1 (MIT, Camunda) | Adopt, pinned | The authoritative descriptors of the `zeebe:*` and `camunda:*` extension elements |
| `feelin` 8.2.2 (MIT, maintained; 1903 of 2053 FEEL TCK tests pass, 100 pending, 50 failing in its own report) | Adapt: start behind the owned `FeelEvaluator` interface; fork into `packages/feel` with notice preserved if the gap analysis (plan unit U01) shows architectural gaps such as binary floating point numbers or duration and range equality; upstream every fix that fits. **Ruled 2026-12-01: fork.** U01 found the gaps (binary numbers, a temporal range capped near year 275760, no JSON-storable compiled form, no limits, host clock reads); `packages/feel` is a fork of `feelin` at a pinned upstream commit with its MIT license and attribution, closing them inside the fork (decimal.js numbers, the full FEEL year range, a JSON compiled form, step, size and depth limits, an injected clock) and kept mergeable with upstream through a documented three-way sync | The best maintained TypeScript FEEL; full FEEL needs decimal arithmetic and exact temporal semantics that a JS-number engine cannot add without a structural change |
| `lezer-feel` 3.0.1 (MIT) | Adopt as the grammar if U01 forks `feelin`. **Ruled 2026-12-01:** forked inside `packages/feel` with its MIT license, because 3.0.1 does not parse the `range<T>` and `context<>` types the TCK uses | Same grammar `feelin` uses; editors (feel-editor, feel-lint) already share it |
| `dmn-elements` 0.4.1 (MIT on npm; no license file detected by GitHub; CL2 126/126, CL3 3028/3415 in its README) | Development-only differential oracle, like Floken today | Built on `feelin`; useful oracle, but its license file is unconfirmed and full TCK needs our own FEEL |
| Floken `@floken-io/dmn` 0.0.4 and `@floken-io/feel` 0.0.5 (Apache-2.0 text; GitHub reports NOASSERTION) | Remains a development-only oracle | Failed the origin product's pinned TCK and timing gate (null ordering, `not(...)`, 620 to 760 ms tables) |
| `bpmn-elements` 18.1.2 (MIT, isomorphic) | Reference and differential oracle for token semantics; not adopted as the runtime | Its event-emitter and broker execution model does not map cleanly to a pure reducer whose commands become Temporal commands; its tests are a licensed MIT fixture source |
| `bpmn-engine` 26.0.6 (MIT) | Not adopted | Imports `node:vm`, `node:events`, `node:module`; cannot run in the Temporal workflow sandbox |
| `bpmn-server` (MIT) | Not adopted | Runs model scripts through `Function(...)` and a Python child process; bundled DMN mishandles PRIORITY and other policies (origin survey) |
| Temporal TypeScript SDK and `temporalio/api` v1.64.3 (MIT) | Adopt | The execution substrate and the source of truth for the native API surface. The new packages use the repository's single SDK pin (`@temporalio/workflow` 1.24.0 today, as in the workflow engine); moving to the current 1.27.0 is its own change that replays both engines' history corpora. The two engines register on separate task queues and may run in separate workers |
| Existing BPMN-on-Temporal projects | Design references only (see [Sources](#sources)) | None found that is a maintained, permissively licensed, full-coverage TypeScript engine |

### 3. Parse at deploy time, interpret a hash-pinned IR in the workflow

XML never reaches the workflow. Deployment parses BPMN and DMN with the moddle stack, converts Camunda extensions,
compiles to the IR (`rice-flow.bpmn-ir/1`: flat element tables with stable ids, scope tree, precompiled FEEL ASTs, event
definitions, IO mappings, job bindings), validates it, computes a canonical sha256 and stores it immutably as a process
definition version. A process instance workflow receives the definition key and hash and loads the IR once through an
activity that verifies the hash; continue-as-new carries the same reference. The IR compiler, not the runtime, rejects
anything unexecutable with a stable diagnostic code.

### 4. One Temporal workflow per process instance; tokens live in workflow state

- **Workflow.** `bpmnProcessInstance` owns one process instance: the token set, element instance tree, variable scopes,
  open subscriptions, compensation log, and incident set. The workflow id is `pi-<processInstanceKey>`. The pure reducer in
  `bpmn-runtime` takes `(state, event)` and returns `(state, commands)`; the adapter turns commands into Temporal calls and
  feeds results back as events. The reducer is tested without Temporal.
- **Signals, updates and queries.** External inputs that need an answer (complete job, correlate message with result,
  complete user task, modify, migrate, resolve incident, set variables) are Temporal Updates with a validator, so the caller
  learns acceptance or rejection. Message delivery is also an Update, so the workflow can reject a message whose
  subscription closed concurrently (for example an event-based gateway whose timer won) and the router re-buffers it
  instead of losing it. Fire-and-forget inputs (BPMN signal broadcast, cancel) are Signals. Every input is deduplicated by
  an input id kept in workflow state. Because a run allows 2,000 updates in total, the update count is one of the
  continue-as-new triggers. Queries return the element instance tree, variables and
  tokens for operators.
- **Gateways and events.** Inclusive gateway joins use the standard upstream-token reachability rule computed over the IR
  graph. Complex gateway activation conditions are FEEL. Event-based gateways race the armed catch events inside one
  workflow task. Link events are compile-time edges. Conditional events re-evaluate after each variable change in their
  scope. Timers are Temporal timers created from ISO 8601 date, duration or cycle; timer start events are Temporal
  Schedules created by deployment.
- **Scopes.** Embedded and event subprocesses, transaction subprocess (cancel end event triggers compensation then the
  cancel boundary), error, escalation and compensation propagation are reducer logic inside the same workflow. A terminate
  end event ends every other token of its scope; the scope then completes (Camunda 8, the default) or, under a
  per-deployment option, is abnormally terminated (BPMN 2.0.2 clause 13.5.6; see the ruling below).
- **Call activity** starts a child workflow (`pi-<childKey>`) with a parent close policy derived from BPMN semantics
  (terminate the child when the parent scope is cancelled). **Multi-instance** runs inline up to a bound recorded in the
  profile; above it, or for nested call activities, it fans out to child workflows in batches.
- **History limits.** The workflow continues as new when `continueAsNewSuggested` is set or a profile bound is reached,
  after all update and signal handlers finish, carrying the serialized reducer state, the dedupe window and the definition
  reference. Temporal's per-execution limits (51,200 events or 50 MB of history, 10,000 signals, 2,000 total updates,
  2,000 pending activities, children and signals) are therefore never reached by a long-running instance; profile bounds
  on inline multi-instance width and open subscriptions keep each run under the pending-operation limit. This mirrors the
  bounded continue-as-new state of the bpmn-lean-experiment kernel, the closest existing design.
- **Time.** FEEL `now()` and `today()` and timer anchors read workflow time (`Date.now()` in the sandbox), never host time.
  The Camunda `/v2/clock` endpoint maps to Temporal's test or time-skipping facilities only in non-production namespaces.

### 5. Expressions in the workflow, decisions in an activity

FEEL runs inside the workflow (gateway conditions, IO mappings, timer expressions, correlation keys): it is pure and fast,
and the evaluator identity is pinned in the IR, so upgrading the FEEL package is a new worker deployment version, never a
change under a running instance. Business rule tasks and the `/v2/decision-definitions/evaluation` endpoint run DMN in an
activity whose result is recorded in history: decision evaluation can be CPU heavy, belongs in a killable worker as the
bounded engine already does, and a recorded result keeps replay independent of later evaluator fixes. The first committed answer, definition
version and history belong to one request. Later attempts return that same answer.

### 6. Jobs are Temporal activities completed asynchronously; native activities are a second path

A service, send, script (non-FEEL), or business rule task bound to a Camunda job type schedules a Temporal activity on the
job broker's task queue. The broker activity writes a job row (type, variables, custom headers, retries, deadline,
task token) and returns through async completion. `POST /v2/jobs/activation` long-polls the job table with a leased
`SKIP LOCKED` claim; completion, failure (with retries and backoff) and BPMN error resolve the task token through
Temporal's async completion client. A job timeout expires the lease and makes the job activatable again; when retries
reach zero the workflow raises an incident and waits for `/v2/incidents/{key}/resolution`. This keeps Camunda's pull
semantics while Temporal records every attempt. A task definition can instead bind a native Temporal activity type and
task queue (`rice-flow:native` binding) for workers written with a Temporal SDK; both paths produce the same events in
the reducer.

### 7. Message correlation, signals and starts go through a router backed by the store

BPMN correlates by message name and correlation key with time-to-live buffering; Temporal needs a workflow id. The
workflow registers and removes subscriptions (name, key, element instance) through its projection writes; the router
holds subscriptions and buffered messages in one transactional store and serializes per `(name, correlationKey)`.
Publishing either delivers to a subscriber through the acknowledged `deliverMessage` Update (a rejection puts the message
back in the buffer) or buffers until the TTL expires; opening a subscription drains a matching buffered message in the same
transaction. Repeating catches reserve that message for acknowledgment before taking the next one.
Message start events keep the `pi-<processInstanceKey>` workflow id: the router enforces Camunda's
one-active-instance-per-correlation-key rule with an active-key row written in the same store transaction that allocates the
new key. History deletion waits until the key has been released and any waiting start has been reserved.
A retriable signal broadcast records both the open subscriptions and the matching start events before delivery. Retries
reuse that selection. A single correlation workflow (the bpmn-lean-experiment population ingress) was considered
and rejected: it serializes all correlation through one execution and its history limits, while the store already needs
the subscription table for search.

### 8. Persistence and search: PostgreSQL projections fed idempotently from the workflow

Temporal visibility cannot answer variable, incident, user task, job or element instance searches, so the API reads a
projection store. Default: PostgreSQL (JSONB plus indexes) behind a `ProjectionStore` interface with an in-memory
implementation for tests. The workflow emits projection records from a local activity at the end of each workflow task,
each carrying `(processInstanceKey, sequence)`; the store upserts idempotently and ignores stale sequences, so retries and
replays cannot duplicate or reorder. A reconciler rebuilds an instance's projection from its Temporal history on demand.
Keys are 64-bit decimal strings as in Camunda (`^-?[0-9]+$`): the API allocates the process instance key; the workflow
derives element instance, job and user task keys deterministically from a key block carried in its state.

### 9. Versioning and migration

- **Definitions.** Each deployment yields immutable versions keyed by `(bpmnProcessId, version)` and content hash; a new
  instance uses the latest version unless a version or key is given; running instances stay on theirs.
- **Interpreter code.** Workers use Temporal Worker Deployment Versioning with pinned workflows, so a new reducer or FEEL
  release runs new instances while old ones finish on the old build; `patched()` (under `rice-flow.bpmn.*` ids) covers only
  emergency fixes to a live build. Every release replays a recorded history corpus before rollout.
- **Instance migration and modification.** `/v2/process-instances/{key}/migration` and `/modification` are Updates the
  workflow applies at a safe point after validating an element mapping plan; continue-as-new then rebases the instance on the
  target definition.

### 10. One unified API with three compatible surfaces and one auth, versioning and OpenAPI layer

| Surface | Path or port | Source of truth | Implementation |
| --- | --- | --- | --- |
| Camunda-compatible orchestration | `/v2/...` | Camunda 8.10 Orchestration Cluster REST API docs (clean-room; see below) | Mapped onto Temporal, the store and runtime services |
| Temporal HTTP API | `/api/v1/...` | `google.api.http` bindings in `temporalio/api` `workflowservice/v1/service.proto` and `operatorservice/v1/service.proto`, and its `openapi/openapiv3.yaml` (MIT); served upstream by the Temporal frontend's grpc-gateway HTTP API server (`service/frontend/http_api_server.go`) | Authenticated reverse proxy to the Temporal frontend's own HTTP API, so payload JSON shorthand (`openapi/payload_description.txt`, `noPayloadShorthand`) and error shapes are upstream's exactly; the route and role table is generated from the pinned protos and refuses routes outside it |
| Temporal gRPC | separate port | `temporal.api.workflowservice.v1.WorkflowService` (123 RPCs at v1.64.3) and `temporal.api.operatorservice.v1.OperatorService` (15 RPCs) | Transparent gRPC proxy with an auth interceptor, so Temporal SDK clients and workers, `temporal` CLI and Temporal UI work unchanged |
| rice-flow native | `/rice-flow/v1/...` | Owned OpenAPI | IR inspection, conformance reports, migration plan validation, conversion (Camunda 7 to 8, export) |

The Temporal surface covers everything Temporal provides: workflow start, signal, signal-with-start, query, update
(including update-with-start through ExecuteMultiOperation), cancel, terminate, reset, pause and unpause, describe,
history (forward and reverse), list and count with visibility queries; schedules (create, describe, update, patch, list,
matching times, delete); batch operations; namespaces (register, describe, update, list, deprecate, and the operator
delete, soft delete and restore); task queues and their configuration; worker versioning (build id rules and Worker
Deployments and versions); workers (list, describe, heartbeat config); custom search attributes (operator add, remove,
list); Nexus endpoints (operator CRUD) and standalone Nexus operations; and standalone activity executions, activity
pause, unpause, reset and options. The worker RPCs Temporal does not expose over HTTP (poll and respond calls, deletion,
some search attribute calls) stay gRPC only, exactly as upstream. The route and RPC inventory is generated from the pinned
proto revision, so a `temporalio/api` bump is a reviewed, diffed change.

Cross-cutting rules for all four surfaces: one OIDC bearer token or API key layer whose claims map to Temporal namespace
roles (reader, writer, admin) and to Camunda-style permissions; destructive and cluster operations (terminate, reset,
batch, namespace delete, search attribute removal, remote clusters) require the admin role; a Camunda tenant maps to a
Temporal namespace by default; one composed OpenAPI 3.1 document whose Temporal part is generated from the pinned
`openapiv3.yaml` and whose Camunda part is authored clean-room; surface versions are the path prefixes (`/v2`, `/api/v1`,
`/rice-flow/v1`) plus a gateway release version in a response header.

**Camunda license boundary.** The Camunda 8 REST spec (`zeebe/gateway-protocol/src/main/proto/v2/rest-api.yaml`) is under
the Camunda License 1.0, which allows only non-production use and forbids sublicensing. rice-flow therefore neither
vendors nor generates from it. The compatible surface is written clean-room from the public documentation, with
compatibility proven by running Apache-licensed Camunda clients against our server. The Camunda 7 REST OpenAPI and engine
test corpus are Apache-2.0 and may be vendored with notice.

### 11. Camunda 7 and 8 ingest and export

The `camunda` package converts both dialects to the IR: `zeebe:taskDefinition` (type, retries), `zeebe:ioMapping`,
`zeebe:taskHeaders`, `zeebe:calledElement`, `zeebe:calledDecision`, `zeebe:formDefinition` and `zeebe:userTask`,
`zeebe:subscription` correlation keys, `zeebe:script`, `zeebe:loopCharacteristics`, and FEEL `=` expressions; and
`camunda:class`, `delegateExpression`, `expression`, `type="external"` and `topic`, `camunda:inputOutput`,
`camunda:asyncBefore` and `asyncAfter`, `camunda:formKey` and `formRef`, `camunda:candidateUsers` and `candidateGroups`,
listeners, `camunda:in` and `out`, and JUEL `${...}` expressions. Deployment bundles accept `.bpmn`, `.dmn`, `.form`
(Camunda Forms JSON) and generic resources as the `/v2/deployments` multipart upload does, and Camunda 7 multipart
deployments and `META-INF/processes.xml` archives. Export writes Camunda 8 BPMN (with `zeebe:*`) from the IR, and Camunda 7
BPMN where every construct has an equivalent; anything lossy is reported, never dropped silently.

Java delegates (`camunda:class`, `delegateExpression`) cannot run in TypeScript: by default they convert to job types named
after the class or expression so an external worker can implement them. JUEL expressions are executed as JUEL (ruled
2026-12-01, see Open owner decisions): the shared `rice-flow-juel` package parses and evaluates Jakarta EL 2.2, and a FEEL
translation is used only where it is exact. Script tasks in JavaScript, Groovy or other
languages become jobs of type `script:<language>` for an external worker; rice-flow never executes model-embedded code
in-process.

### 12. Conformance strategy

- **DMN and FEEL.** The official DMN TCK (Apache-2.0 file at the repository root) is vendored at a pinned commit with its
  license and the existing `vendor-corpus --verify` pattern. Target: every compliance level 2 and 3 test passes; the
  runner counts unsupported, skipped and erroring tests as failures and never treats a missing corpus as a pass. Both TCK
  gates (the FEEL slice and G1) use the harness `expected` error flag at 100 percent: an `errorResult` node must report an
  error, and an extra error on another node with the right value does not fail it (owner ruling 2026-12-01; the corpus
  pins opposite error flags on the same expressions, so the `strict` flag cannot reach 100 percent). The only
  non-TypeScript dependency is `0076-feel-external-java`: by default rice-flow implements the FEEL `java` external function
  kind through a fixed registry of the `java.lang` static methods that test uses, so the whole corpus runs. The
  `non-compliant` folder is run and reported, not gated.
- **BPMN interchange.** The BPMN MIWG reference models (CC-BY 3.0, vendored with attribution) must import, compile and
  export round trip without semantic loss.
- **BPMN execution.** No vendor-neutral BPMN execution test suite exists; the BPMN 2.0.2 conformance classes have no
  published tests. rice-flow keeps an owned execution corpus organized by spec clause, each case a BPMN file plus input
  events and the expected token and event trace, extended with license-cleared fixtures from MIT `bpmn-elements` tests and
  Apache-2.0 Camunda 7, Operaton, Flowable and Activiti engine tests. Camunda 8 (Zeebe) test models are Camunda License
  and are not copied.
- **API compatibility.** The Camunda 8 client libraries that are Apache-licensed and the official Temporal SDKs, CLI and UI
  run end to end against the unified server.

## Consequences

- Existing consumers keep working byte for byte: no identity string, schema, profile, evaluator digest or patch id of the
  bounded packages changes. The new packages publish separately and consumers opt in.
- rice-flow grows from three to thirteen packages and takes on a PostgreSQL dependency for the API tier; the portable
  packages stay free of Node built-ins and host globals, enforced by the same import-closure test the model package uses.
- Full BPMN and DMN make rice-flow responsible for semantics the bounded profile refused (arbitrary gateways, compensation,
  general FEEL). The safety rules carry over: no model-embedded code runs in-process, every expression is FEEL evaluated by
  an owned, pinned evaluator, and resource limits bound evaluation.
- The Camunda-compatible surface is a re-implementation from documentation; behavior differences are bugs found by client
  tests, not guaranteed absent.

## Open owner decisions (defaults in force until ruled)

Rows marked Ruled record the owner ruling, which replaces the default.

| Decision | Default |
| --- | --- |
| Clean-room re-implementation of the Camunda 8 API shape (paths and field names) given the Camunda License 1.0 on the spec | Proceed clean-room from public docs; never copy or generate from the spec |
| DMN TCK README mentions a Creative Commons share-alike license while the repository holds an Apache-2.0 file | Vendor under the Apache-2.0 file with attribution; ask the working group to confirm |
| `0076-feel-external-java` requires Java static method invocation | Emulate the fixed `java.lang` subset the test uses |
| Full JUEL and Java delegates in Camunda 7 models | Ruled 2026-12-01: every expression language a model uses runs. JUEL is executed as JUEL by the shared portable `rice-flow-juel` evaluator (plan contract C10) and never refused; a FEEL translation is an optimization used only where it is exact. Engine objects and beans resolve through an injected resolver. Java delegate classes and bean delegate expressions on service tasks still convert to jobs for external workers |
| Non-FEEL script tasks | Convert to `script:<language>` jobs for external workers; never execute in-process |
| Tenant mapping | One Temporal namespace per Camunda tenant |
| Projection store | Ruled 2026-11-30: search is pluggable. A search interface with PostgreSQL as the default implementation and an OpenSearch adapter |
| Fork `feelin` or depend on it | Ruled 2026-12-01: fork `feelin` (and `lezer-feel`) into `packages/feel`; no separate owned FEEL engine ships |
| Camunda API target version | 8.10 (current stable); the clean-room surface tracks the documented stable line |
| Gate G2 and the expression languages of imported BPMN models (the MIWG reference models carry XPath, JUEL, DMN MODEL wrapped and Camunda 8 `=` expressions, and empty timers and conditions) | Ruled 2026-12-01: support them all. Every MIWG process compiles and runs: G2 is 39 of 39 processes compiling plus a clean round trip, with only documented vendor-data losses. Expressions keep their language: XPath (BPMN default `expressionLanguage`) is evaluated by a maintained MIT or Apache-2.0 XPath evaluator that runs in the workflow sandbox (adopted, else built); JUEL comes from the shared `rice-flow-juel` package (U14 owns it); DMN MODEL `literalExpression` bodies unwrap to their declared language; a Camunda 8 `=` body is FEEL. Empty timers and conditions get spec-defined semantics. Nothing the specification allows is refused |
| Empty timer event definition (a `timeDate`, `timeDuration` or `timeCycle` with an empty body, or none) | Coordinator default 2026-12-01, the owner may revisit: it compiles and never fires (an untriggered catch event), in executable and non-executable processes alike; deployment emits a warning with a stable code. Instances still run through other paths, boundary siblings and event-based gateway branches |
| Empty condition expression | Coordinator default 2026-12-01, the owner may revisit: treated as no condition, so the flow is always taken, with a warning diagnostic; an exclusive gateway keeps its first-match and default-flow rules |
| Who proves that the MIWG processes run (G2) | Coordinator default 2026-12-01: both the execution corpus through the reducer and the U11 Temporal suite running all 39 MIWG processes on a dev server; G2 is green only when both pass |
| Exposure of Temporal worker RPCs and admin RPCs through the gateway | Worker RPCs on the gRPC port only; admin RPCs require the admin role |
| A Camunda 7 compatible REST surface (`/engine-rest`: deployment, process definition start, external task fetch and lock, message, signal, task, history). Its OpenAPI is Apache-2.0 and could be vendored, unlike the Camunda 8 spec | Ruled 2026-11-30: no Camunda 7 REST API. Camunda 7 models are ingested and run; their clients move to `/v2` |
| Ad-hoc sub-process (clause 13.1 lists the Ad-Hoc Process as non-operational) | Ruled 2026-12-01: supported (full standards). The engine implements clause 13.3.5 (selection of enabled activities, repeat and skip, inner sequence flows, `completionCondition` after each inner completion, `cancelRemainingInstances`, `Parallel` and `Sequential` ordering) and Camunda 8 behavior (`zeebe:adHoc activeElementsCollection` on entry, completion when every activated element has completed absent a condition, the element activation API). The execution corpus covers both |
| Terminate end event outcome (BPMN 2.0.2 clause 13.5.6 says the process is abnormally terminated; Camunda 8 completes it after terminating its work) | Ruled 2026-12-01: configurable per deployment. Default: Camunda 8 behavior, the process (or sub-process) completes and the parent continues. Option `terminateEndEvent: terminate`: the specification behavior, the process is terminated. The execution corpus covers both modes |
| TCK error flag for the FEEL slice and G1 | Ruled 2026-12-01: the `expected` mode at 100 percent; `strict` stays reported, not gated (`packages/dmn-tck/test/error-flag.test.mjs` pins the contradictory pairs) |
| Byte-level Camunda 8 compatibility versus a documented subset of behavior differences (for example element instance key values, error detail text, eventual consistency of search) | Ruled 2026-11-30: byte-level compatibility. Responses are identical down to field names and order, error codes and texts, problem detail shapes, key formats, pagination and search semantics and HTTP status codes. The surface stays a clean-room rebuild from the public docs; where the docs are silent, behavior observed on a real Camunda 8.10 run (a disposable non-production container) is recorded as golden fixtures, and a byte-level conformance harness compares responses against them |
| Sources for the clean-room Camunda 8 surface beyond the rendered docs | Ruled 2026-12-01: the Apache-2.0 Camunda SDK (`@camunda8/orchestration-cluster-api`) is an allowed source for request and response shapes, with NOTICE attribution. The Camunda-licensed REST spec stays off limits, endpoint inventories come from the rendered HTML docs only (never the docs site JavaScript), and recordings from a real Camunda 8.10 run remain the byte-level authority |
| Terminate end event semantics: Camunda 8 ends the instance (or subprocess) completed after ending every other token; BPMN 2.0.2 clause 13.5.6 says the scope is abnormally terminated | Ruled 2026-12-01: configurable per deployment. The default follows Camunda 8 (the instance ends completed, byte-level on the API); a deployment option (`terminateEndEvent: 'terminate'`, engine option fixed at instance start) follows clause 13.5.6 (the scope ends terminated). Each execution corpus case names its mode (`options.terminateEndEvent`, default `complete`) |

## Links

- Plan: [Full BPMN, DMN and Camunda-compatible API plan](../plans/full-bpmn-dmn-camunda-plan.md).
- Origin and identity strings: [docs/ORIGIN.md](../ORIGIN.md).
- Bounded profile exclusion this decision leaves in place: `wf.x.standard-interchange` in
  `packages/model/profile/rice-flow-bounded-v1.json`.

## Sources

All accessed 2026-11-30.

Standards and conformance:
- OMG BPMN 2.0.2: https://www.omg.org/spec/BPMN/2.0.2
- OMG DMN 1.5: https://www.omg.org/spec/DMN/1.5
- DMN TCK repository (pinned candidate `22f109c37cb55d5ac9bc84feaa1bb51b156f76ba`): https://github.com/dmn-tck/tck ; license file
  https://github.com/dmn-tck/tck/blob/master/LICENSE-ASL-2.0.txt ; runner schema
  https://github.com/dmn-tck/tck/blob/master/TestCases/testCases.xsd
- DMN TCK results (3407 tests; Trisotech 3407, jDMN 3391, Drools 3388, Camunda DMN-Scala 2850): https://dmn-tck.github.io/tck/
- BPMN MIWG test suite (CC-BY 3.0): https://github.com/bpmn-miwg/bpmn-miwg-test-suite ; tools (MIT):
  https://github.com/bpmn-miwg/bpmn-miwg-tools

Libraries:
- bpmn-moddle: https://github.com/bpmn-io/bpmn-moddle ; dmn-moddle (DMN 1.3): https://github.com/bpmn-io/dmn-moddle ;
  moddle: https://github.com/bpmn-io/moddle ; moddle-xml: https://github.com/bpmn-io/moddle-xml
- zeebe-bpmn-moddle: https://github.com/camunda/zeebe-bpmn-moddle ; camunda-bpmn-moddle:
  https://github.com/camunda/camunda-bpmn-moddle ; camunda-dmn-moddle: https://github.com/camunda/camunda-dmn-moddle
- feelin (TCK report `docs/tck-results.json` at `26913952c3d517e10588da610f8c1d90b44a82dc`): https://github.com/nikku/feelin ;
  https://github.com/nikku/feelin/blob/main/docs/DMN_TCK.md
- lezer-feel: https://github.com/nikku/lezer-feel ; feel-lint: https://github.com/bpmn-io/feel-lint ; feelers:
  https://github.com/bpmn-io/feelers
- js-feel (stale since 2020): https://github.com/EdgeVerve/feel ; dmn-eval-js: https://github.com/HBTGmbH/dmn-eval-js
- dmn-elements: https://github.com/zerodep/dmn-elements
- Floken: https://github.com/floken-io/floken-dmn
- bpmn-elements: https://github.com/paed01/bpmn-elements ; bpmn-engine: https://github.com/paed01/bpmn-engine
- Camunda Forms JSON schema: https://github.com/bpmn-io/form-js/tree/develop/packages/form-json-schema
- npm registry metadata: https://registry.npmjs.org/

Camunda APIs and licensing:
- Camunda 8 REST spec location: https://github.com/camunda/camunda/tree/main/zeebe/gateway-protocol/src/main/proto/v2
- Camunda License 1.0: https://github.com/camunda/camunda/blob/main/licenses/CAMUNDA-LICENSE-1.0.txt ; Apache-licensed
  components list: https://github.com/camunda/camunda/blob/main/README.md
- Camunda 8 Orchestration Cluster REST API docs: https://docs.camunda.io/docs/apis-tools/orchestration-cluster-api-rest/orchestration-cluster-api-rest-overview/
- Camunda releases: https://github.com/camunda/camunda/releases
- Camunda 7 REST OpenAPI (Apache-2.0, archived): https://github.com/camunda/camunda-bpm-platform/tree/master/engine-rest/engine-rest-openapi ;
  docs: https://docs.camunda.org/rest/camunda-bpm-platform/7.24/
- Camunda 7 Community Edition end of life: https://camunda.com/platform-7/ ;
  https://forum.camunda.io/t/camunda-automation-platform-7-24-released/65415
- Operaton (Apache-2.0 Camunda 7 fork): https://github.com/operaton/operaton
- Flowable: https://github.com/flowable/flowable-engine ; Activiti: https://github.com/Activiti/Activiti

Temporal:
- temporalio/api (MIT; pinned `v1.64.3`, `7a01ad04a0220c824dca78b24896336aeb84622a`): https://github.com/temporalio/api ;
  WorkflowService: https://github.com/temporalio/api/blob/7a01ad04a0220c824dca78b24896336aeb84622a/temporal/api/workflowservice/v1/service.proto ;
  OperatorService: https://github.com/temporalio/api/blob/7a01ad04a0220c824dca78b24896336aeb84622a/temporal/api/operatorservice/v1/service.proto ;
  OpenAPI: https://github.com/temporalio/api/tree/7a01ad04a0220c824dca78b24896336aeb84622a/openapi
- Temporal server (MIT; latest v1.32.2): https://github.com/temporalio/temporal ; its HTTP API server (grpc-gateway forwarding
  through the gRPC interceptors, payload shorthand and `noPayloadShorthand`):
  https://github.com/temporalio/temporal/blob/6d085822273f4336796e6959c73ab1d14a23eb77/service/frontend/http_api_server.go ;
  payload JSON description: https://github.com/temporalio/api/blob/7a01ad04a0220c824dca78b24896336aeb84622a/openapi/payload_description.txt
- TypeScript SDK releases (1.27.0, 2026-11-25): https://github.com/temporalio/sdk-typescript/releases
- Execution limits (51,200 events or 50 MB history; 10,000 signals; 10 in-flight and 2,000 total updates; 2,000 pending
  activities, children and signals; 2 MB payload): https://docs.temporal.io/workflow-execution/limits
- Message passing (signals, queries, updates, update-with-start): https://docs.temporal.io/develop/typescript/message-passing ;
  https://temporal.io/blog/fast-apis-with-durable-execution-using-temporal-update-with-start
- Continue-as-new: https://docs.temporal.io/develop/typescript/continue-as-new
- Worker Deployment Versioning (GA 2026-03-30): https://docs.temporal.io/production-deployment/worker-deployments/worker-versioning ;
  https://temporal.io/blog/ga-worker-versioning-public-preview-upgrade-on-continue-as-new
- Search attributes (self-hosted SQL visibility: 10 Keyword, 3 KeywordList per namespace): https://docs.temporal.io/search-attribute ;
  list filter syntax: https://docs.temporal.io/list-filter
- Official DSL interpreter samples: https://github.com/temporalio/samples-typescript/tree/main/dsl-interpreter ;
  https://github.com/temporalio/samples-go/tree/main/dsl ; community guidance:
  https://community.temporal.io/t/implementing-dsl-workflows/3413

Existing BPMN and declarative engines on Temporal (design references):
- bpmn-lean-experiment (MIT, TypeScript, experimental): pure kernel over a compiled IL, one workflow per instance, a
  population ingress workflow for correlation, updates and update-with-start, bounded continue-as-new state:
  https://github.com/mbackschat/bpmn-lean-experiment ;
  https://github.com/mbackschat/bpmn-lean-experiment/blob/main/docs/kernel/ARCHITECTURE-SPEC.md
- woocoos/workflow (AGPL-3.0, Go, stale since 2023; not reusable): https://github.com/woocoos/workflow
- bitovi/temporal-bpmn-tool (no license; linear demo): https://github.com/bitovi/temporal-bpmn-tool
- fluxnova-temporal-lab (Apache-2.0; Camunda 7 fork bridging external tasks to Temporal): https://github.com/finos-hack/fluxnova-temporal-lab
- zigflow (Apache-2.0, Go; Serverless Workflow compiled to Temporal with continue-as-new and schedules): https://github.com/zigflow/zigflow
