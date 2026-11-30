# @moabualruz/rice-flow-camunda

Camunda 8 (`zeebe:*`) and Camunda 7 (`camunda:*`) BPMN ingest to the rice-flow BPMN IR (`rice-flow.bpmn-ir/1`) and export
back, per [ADR 0001](../../docs/adr/0001-full-bpmn-dmn-and-camunda-compatible-api-on-temporal.md) section 11 and plan units
U13 and U14. Deploy time only: nothing here runs in a Temporal workflow.

## Model

Ingest reads a dialect into **fragments**: one per BPMN element id, holding exactly the C3 IR fields the extensions and the
dialect's expression language decide (`binding`, `io`, `loop`, `called`, `correlationKey`, `listeners`, `async`,
`conditionalFilter`, base BPMN `expressions` such as conditions and timers, and inert `extensions`). The IR compiler
(`packages/bpmn`) builds the IR from the base BPMN tree and merges each fragment into its element, through the
`BpmnCompile` seam (`compileIngest`). Export is the inverse: `fragmentsFromIr(ir)` and then a dialect writer.

Every lossy step reports a diagnostic with a stable code and `lossy: true`; nothing is dropped silently. FEEL is precompiled
through the injected C1 compiler (`FeelCompiler`), so the IR stores programs and an invalid expression is an error at deploy
time.

## Camunda 8

- `ingestCamunda8(xml, { feel })`: every type of the pinned `zeebe-bpmn-moddle` descriptor is mapped or kept, as listed in
  `CAMUNDA8_COVERAGE` (a test fails when the descriptor gains a type the table does not list). A value with a leading `=` is
  FEEL; anything else is a static literal. Conditions, collection and completion expressions are always FEEL.
- Mapped to IR fields: `taskDefinition` and `taskHeaders` (JobBinding, retries may be FEEL), `ioMapping`, `calledElement`
  (with propagation and binding type), `calledDecision`, `script` (FeelScript), `userTask`, `formDefinition` (form id,
  form key or external reference), `assignmentDefinition`, `taskSchedule`, `priorityDefinition`, `subscription`
  correlation keys, `loopCharacteristics`, `executionListeners` and `taskListeners` (as jobs; 8.6 short event names read
  to the current ones), `conditionalFilter`, the `adHoc` active elements collection, a task definition on a message throw
  or end event (a job on the event), and FEEL message, signal, error and escalation names. Line breaks inside FEEL string
  literals, which Camunda accepts and DMN 1.5 FEEL does not, are escaped (reported as info).
- Kept as inert extension data: `versionTag`, `properties`, embedded `userTaskForm` bodies, `linkedResources`, modeler
  template attributes, `retryCounter`. Kept and reported lossy: `jobPriorityDefinition` (activation ignores priority),
  the `adHoc` output collection and `agentDefinition` (not executed). Modeler configuration metadata is reported and not kept.
- `exportCamunda8(definitions, sourceDialect, fragments)`: removes every existing Camunda extension from the base tree and
  writes the fragments as `zeebe:*` with `modeler:executionPlatform="Camunda Cloud"` and version 8.10.0. Native Temporal
  bindings, task queues, async continuations, numeric version bindings and unknown extension data are reported lossy.
- `readCamunda8Bundle(resources, { feel })`: a `/v2/deployments` style bundle of `.bpmn`, `.dmn`, `.form` (Camunda Forms
  JSON) and other resources; checks unique process, decision and form ids and that `deployment` bindings and embedded form
  keys resolve inside the bundle.

## Status against the plan acceptance

- Convert: `compileCamunda` is the `BpmnCompile` implementation. The packages/bpmn compiler reads standard BPMN only, so it
  rewrites the base expression sites of a fresh copy of the tree to the fragment text (FEEL source, or a literal marked
  non-FEEL), compiles it with `compileBpmn`, overlays every fragment field onto the IR, then seals and validates it. Every
  vendored model converts through it and passes `validateIr`. A message, signal, error or escalation that no process
  references is not in the IR and is reported as info (`ir.unreferenced-root`).
- The IR carries process listeners and extension data, extension data on messages, signals, errors and escalations, and
  a job binding on an ad hoc subprocess (plan C3). `compileIngest` still diffs the compiled IR against the fragments
  (`droppedByCompile`) and reports any field it does not carry as `ir.fragment-dropped`; the corpus tests require none.
- Placement: each zeebe element allowed only on some element types (`PLACEMENT`) is an error elsewhere; an extension the
  reader does not use on an element is reported (`camunda8.extension-ignored`); empty `taskHeaders` and key-less
  `subscription` elements are reported and not written back. A corpus test counts zeebe elements in the source and the
  export independently of the reader and requires a diagnostic for every one that is missing.
- Run: `test/run.test.mjs` runs ten vendored models to completion on the U07 token engine (`rice-flow-bpmn-runtime`)
  through `test/engine-driver.mjs`, which answers jobs, user tasks, decisions, timers and messages the way the Temporal
  adapter would and evaluates FEEL with `feelin` until rice-flow-feel has an evaluator. Four models with subprocesses or
  call activities wait for U08 and are pinned to the engine refusal; the editor test models without a none start event
  are not runnable by design.
- Camunda accepts ISO 8601 designators in lower case (`PT30s`); ingest reads them upper case (info `camunda8.timer-case`).
- Export: round trip (ingest, export, re-ingest gives the same fragments) on the owned fixture and the vendored corpus.

## Fixtures

`test/fixtures/owned` is rice-flow's own (Apache-2.0). Third-party fixtures, their licenses and digests are listed in
`test/fixtures/PROVENANCE.json`; `test/provenance.test.mjs` fails on an unlisted or altered file. Camunda 8 test models
from `camunda/camunda` are under the Camunda License and are not used.

## Dependencies and sources

- `bpmn-moddle` 10.3.1, `zeebe-bpmn-moddle` 2.0.0, `camunda-bpmn-moddle` 8.0.2 (MIT), pinned exactly. The zeebe and
  camunda descriptors both extend flow elements with `modelerTemplate`, so each dialect gets its own moddle instance.
  https://github.com/bpmn-io/bpmn-moddle , https://github.com/camunda/zeebe-bpmn-moddle ,
  https://github.com/camunda/camunda-bpmn-moddle
- `feelin` 8.2.2 (MIT), development only: the test FEEL compiler checks syntax with it. https://github.com/nikku/feelin
- Camunda 8 extension semantics, from the public documentation (accessed 2026-11-30):
  https://docs.camunda.io/docs/components/modeler/bpmn/service-tasks/ ,
  https://docs.camunda.io/docs/components/modeler/bpmn/user-tasks/ ,
  https://docs.camunda.io/docs/components/concepts/variables/#inputoutput-variable-mappings ,
  https://docs.camunda.io/docs/components/modeler/bpmn/call-activities/ ,
  https://docs.camunda.io/docs/components/modeler/bpmn/multi-instance/ ,
  https://docs.camunda.io/docs/components/concepts/execution-listeners/ ,
  https://docs.camunda.io/docs/components/concepts/user-task-listeners/ ,
  https://docs.camunda.io/docs/apis-tools/orchestration-cluster-api-rest/specifications/create-deployment/
