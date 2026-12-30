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

## Camunda 7

- `ingestCamunda7(xml, { feel, juel? })` reads every type of the pinned `camunda-bpmn-moddle` descriptor into the same
  fragments, as listed in `CAMUNDA7_COVERAGE` (a test fails when the descriptor gains a type the table does not list).
  Placement follows the descriptor's `allowedIn` (`camunda7.extension-misplaced`); an extension element or attribute the
  reader does not use is reported (`camunda7.extension-ignored`, `camunda7.attribute-ignored`, `camunda7.attribute-misplaced`).
- Jobs for external workers (ADR 0001 owner defaults; rice-flow never runs model-embedded code):
  - `camunda:class="C"`: job type `C`.
  - `camunda:delegateExpression="${d}"`: job type `d`, the text inside the expression.
  - `camunda:expression` without a `resultVariable` (a call run for its side effects): a job named by the text inside the
    expression. With a `resultVariable` it is a value expression: a constant is a FEEL script, any other JUEL is carried
    (see JUEL below).
  - `camunda:type="external"` with `camunda:topic="T"`: job type `T`.
  - `camunda:connector` with id `X`: job type `connector:X`; the connector's mappings join the activity mappings, and
    their counts (`extensions.implementation.inputs` and `outputs`) let export put them back inside the connector.
  - Script tasks in any language other than FEEL: job type `script:<language>` with `script`, `resource` and
    `resultVariable` headers. A FEEL script task is a FEEL script.
  - Execution and task listeners follow the same naming (class, expression text, `script:<language>`).
  - `camunda:field` values become job headers. The original implementation kind is kept as `extensions.implementation`,
    so Camunda 7 export restores it.
  - Retries come from the `failedJobRetryTimeCycle` count (`R5/PT5M` gives 5), or the Camunda 7 default of 3.
- Mapped to IR fields: `inputOutput` (text, list and map parameters), `asyncBefore` and `asyncAfter`, `formKey` and
  `formRef` with binding and version, assignee, candidate users and groups, due and follow up dates, priority,
  `decisionRef` (with its binding), `in` and `out` (source, sourceExpression, `variables="all"`, and `businessKey` as the
  Camunda 8.10 business id), the called element binding, `collection` and `elementVariable`, and the conditional event
  variable filter. Signal `in` mappings become the throw event payload (joined to the inputs last; the count is
  `extensions.signalPayload`, so export writes them back on the signal definition only).
- Script parameters (`camunda:script` in an input or output, at any depth of a list or map) are never refused and never
  run: each compiles to an unevaluable program (language: the script format; reason: model-embedded script, never
  executed in process) that raises an incident when the mapping runs (warning `camunda7.script-parameter`); the
  definition is kept in `extensions.parameterDefinitions` for Camunda 7 export.
- Refused with an error: script or resource conditions, CMMN case calls and Java variable mapping delegates. JUEL is
  never refused.
- Kept and reported lossy: generated forms (`formData`, `formProperty`), form handler classes, `initiator`, external task
  error mappings, error and escalation variables, tenant references, `taskPriority` and `jobPriority`, process settings,
  multi-instance body async flags, `exclusive="false"`, and the `take` and `timeout` listener events.
- `exportCamunda7(definitions, sourceDialect, fragments)` writes `camunda:*` with `modeler:executionPlatform="Camunda
  Platform"` 7.24.0. Carried JUEL is written back verbatim; a list or map parameter that still translates to the same FEEL
  is written back as its original definition (`parameter.ts`, shared with ingest); FEEL is written as JUEL when it is a
  name path or a literal (a FEEL string as the constant `${"..."}`); anything else is reported (`camunda7.export-*`).
- `convertCamunda7ToCamunda8(ingest, { feel })` reads the model again with `juelMode: 'translate'`: JUEL becomes FEEL
  through `translateJuel`, each site reported approximate (`camunda7.juel-approximate`), and JUEL with no translation is
  removed (`camunda7.juel-untranslatable`, `camunda7.export-expression-dropped`). It then writes Camunda 8 with
  `exportCamunda8`; Camunda 7 only extension data is reported by that writer.
- Deployments: `readCamunda7Deployment(resources)` (the `/engine-rest/deployment/create` parts) and
  `readCamunda7Archive(bytes)` (`.jar`, `.war`, `.zip` with `META-INF/processes.xml`; declared resources plus a classpath
  scan unless `isScanForProcessDefinitions` is false) run the shared bundle checks (`readBundle`). The descriptor reader
  keeps CDATA literal and decodes decimal and hexadecimal character references. Invalid numeric references fail the read.
  `readZip` checks stored and deflated entries against the central directory CRC-32. Names must be unique and valid
  UTF-8 even when the UTF-8 flag is clear. Zip64 and encrypted archives are refused.

### JUEL

Owner ruling (ADR 0001, 2026-12-01): JUEL is supported and executed, never refused, through `@moabualruz/rice-flow-juel`
(plan C10); its README lists the differences from Java EL. Ingest reads every engine-evaluated JUEL site (conditions,
timers, loop expressions, mappings, topics, user task fields, form, decision and called element references, business keys,
message and signal names, value expressions) through one reader:

- Plain text is a literal. A single literal in `${...}` (string, number, boolean, null) is its exact FEEL literal
  (`juelConstant`); EL and FEEL differ on coercion and null for everything else, so nothing else is translated.
- Any other JUEL compiles to a JUEL program (`IrJuelProgram`, through `juelCompiler`; `options.juel` overrides it) in
  its own IR slot, with the site's expected type: `boolean` for conditions; `string` for names, the topic, assignee,
  candidate users and groups, form key and reference, the called element and decision ids; `long` for priority and loop
  cardinality; `object` for due and follow up dates (a Date or an ISO 8601 string, as Camunda 7 accepts), mappings,
  collections and value expressions. Base BPMN
  expressions (conditions, timers, loop and activation conditions) compile through `compileBpmn` with
  `languages.juel`; the IR pins `evaluators.juel`. JUEL that does not parse compiles to an unevaluable program (warning
  `camunda7.juel-invalid`), which raises an incident when it runs.
- At run time the token engine evaluates JUEL with rice-flow-juel's language evaluator (`byLanguage` in
  rice-flow-bpmn-runtime), with a read-only `execution`.
- A list or map parameter with a non-constant JUEL entry compiles to one JUEL collection program
  (`compileJuelCollection`): each entry is a JUEL template, so plain text stays a literal and `${...}` is evaluated; its
  definition is kept in `extensions.parameterDefinitions` for Camunda 7 export.
- Delegate expressions, listener expressions and field values stay job data for external workers.

### JUEL to FEEL for Camunda 8 conversion (`translateJuel`)

Used only by `convertCamunda7ToCamunda8`, never to execute a Camunda 7 model. Every translation is reported approximate.

| JUEL | FEEL |
| --- | --- |
| `${a}`, `#{a}`, `${a.b}`, `${a['b']}` | `a`, `a.b`, `get value(a, "b-c")` for a key that is not a name |
| `${xs[0]}` (a number literal index) | `xs[1]` (FEEL lists start at 1) |
| `'text'`, `"text"`, numbers, `true`, `false`, `null` | the same literals |
| `+ - * /`, `div`, `%`, `mod`, unary `-` | `+ - * /`, `/`, `modulo(a, b)`, `-` |
| `==` `eq`, `!=` `ne`, `<` `lt`, `>` `gt`, `<=` `le`, `>=` `ge` | `=`, `!=`, `<`, `>`, `<=`, `>=` |
| `&&` `and`, `\|\|` `or`, `!` `not` | `and`, `or`, `not(x)` |
| `empty x` | null, empty string, empty list or empty context |
| `c ? a : b` | `if c then a else b` |
| `.size()`, `.isEmpty()`, `.length()`, `.contains(x)`, `.equals(x)` | `count`, empty check, `string length`, `contains` or `list contains`, `=` |
| `.toUpperCase()`, `.toLowerCase()`, `.startsWith(x)`, `.endsWith(x)`, `.toString()`, `.substring(a[, b])` | `upper case`, `lower case`, `starts with`, `ends with`, `string`, `substring` (positions shifted to 1 based) |
| `now()` | `now()` |
| `Hello ${name}` (composite text) | `"Hello " + string(name)` |

Refused, with a stable code: engine objects (`execution`, `task`, `authenticatedUserId` and the like,
`juel.engine-context`), any other method or call chain (`juel.method-unsupported`), functions (`juel.function-unsupported`),
a computed index that may be a list position or a map key (`juel.index-ambiguous`), names FEEL reserves
(`juel.name-unsupported`) and malformed text (`juel.syntax`).

Semantic notes: JUEL compares `null == null` as true and coerces operands (a string compared with a number becomes a
number); FEEL `=` on values of different types gives null, so a translated condition on mixed types can evaluate to
null where JUEL gave false. JUEL `empty` is true for null, an empty string, an empty collection and an empty map; the
translation tests each case. JUEL `+` is numeric only, while FEEL `+` also joins strings.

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
  are not runnable by design. The driver evaluates every IR program kind through `byLanguage` (FEEL, XPath, JUEL).
- Run, Camunda 7: `test/camunda7-run.test.mjs` pins every vendored Camunda 7 process. Fourteen run to completion, with
  JUEL guards, mappings, collections, assignees and Camunda's `dateTime()` evaluated by rice-flow-juel. The rest are
  pinned to their blocker: call activities (U08); a bean the host supplies through a JUEL resolver, which the test does
  not (`juel.unknown-identifier`); script parameters (an incident by design); a receive task without a message (engine
  core); a Quartz cron `timeCycle`, which needs IR timer cron support (U05/U06). Sequence flow extension data and
  asynchronous continuations on events and gateways are IR fields: nothing a Camunda 7 model carries is dropped.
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
- Camunda 7 semantics, from the public documentation (accessed and checked 2026-12-01):
  https://docs.camunda.org/manual/7.24/reference/bpmn20/custom-extensions/extension-elements/ ,
  https://docs.camunda.org/manual/7.24/reference/bpmn20/custom-extensions/extension-attributes/ ,
  https://docs.camunda.org/manual/7.24/user-guide/process-engine/expression-language/ ,
  https://docs.camunda.org/manual/7.24/user-guide/process-engine/external-tasks/ ,
  https://docs.camunda.org/manual/7.24/reference/bpmn20/tasks/service-task/ ,
  https://docs.camunda.org/manual/7.24/reference/deployment-descriptors/descriptors/processes-xml/ ,
  https://docs.camunda.org/manual/7.24/reference/rest/deployment/post-deployment/ ,
  https://docs.camunda.io/docs/guides/migrating-from-camunda-7/ ; JUEL is Jakarta Expression Language:
  https://jakarta.ee/specifications/expression-language/
- Camunda 8 extension semantics, from the public documentation (accessed 2026-11-30):
  https://docs.camunda.io/docs/components/modeler/bpmn/service-tasks/ ,
  https://docs.camunda.io/docs/components/modeler/bpmn/user-tasks/ ,
  https://docs.camunda.io/docs/components/concepts/variables/#inputoutput-variable-mappings ,
  https://docs.camunda.io/docs/components/modeler/bpmn/call-activities/ ,
  https://docs.camunda.io/docs/components/modeler/bpmn/multi-instance/ ,
  https://docs.camunda.io/docs/components/concepts/execution-listeners/ ,
  https://docs.camunda.io/docs/components/concepts/user-task-listeners/ ,
  https://docs.camunda.io/docs/apis-tools/orchestration-cluster-api-rest/specifications/create-deployment/
