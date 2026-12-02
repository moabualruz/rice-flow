# @moabualruz/rice-flow-bpmn-corpus

The owned BPMN 2.0.2 execution conformance corpus (plan unit U09, contract C5 in
[the plan](../../docs/plans/full-bpmn-dmn-camunda-plan.md)). No vendor-neutral BPMN execution suite exists (ADR 0001
section 12), so each case is a BPMN model, a list of inputs and the expected element and command trace, filed under the
BPMN 2.0.2 clause it exercises. The package also holds the trace matcher and a runner that reports per clause for any
engine: the pure reducer (U07, U08), the Temporal adapter (U11) and the end-to-end harness (U19) each plug in a subject.

The corpus is a test fixture in a private workspace package (never published). Its format, loader, matcher and runner
(`src/`) have no runtime dependency and no dependency on any engine. Only the reducer subject (`tools/reducer-subject.mjs`)
and its ratchet test import the BPMN compiler and the token engine from their sources.

## Layout

| Path | Content |
| --- | --- |
| `corpus/clauses.json` | Clause registry: id (BPMN 2.0.2 clause number), title, tags, `required` or `owner-question` |
| `corpus/cases/<clause>/<slug>.case.json` | One case (`ExecutionCase`); its model sits beside it |
| `corpus/PROVENANCE.json` | Upstream sources of adapted cases: repository, pinned commit, license, license text, sha256 per vendored file |
| `corpus/upstream/<source>/` | Vendored upstream files, byte for byte, checked against their digests |
| `corpus/licenses/` | License texts of upstream sources |
| `format: camunda8` cases | Camunda 8 models (zeebe extensions, `=` FEEL), ingested by `rice-flow-camunda` before compiling |
| `src/` | Types (`ExecutionCase`, `TraceEntry`, `CorpusInput`, `CorpusSubject`), loader, matcher, runner |

## Running an engine against the corpus

```ts
import { formatReport, runCorpus, type CorpusSubject } from '@moabualruz/rice-flow-bpmn-corpus';

const subject: CorpusSubject = {
  name: 'bpmn-runtime reducer',
  run(testCase) {
    // compile testCase.bpmnPath (and calledBpmnPaths), feed testCase.inputs through step(), translate what happened
    // into observations: element transitions and normalized commands, in emission order.
    return { status: 'ran', observations };
  },
};
const report = await runCorpus(subject, { tags: ['core'] });
if (!report.ok) throw new Error(formatReport(report));
```

Selections take `tags`, `clauses` or `ids`. A selection that matches no case throws. `unsupported`, `error` and a thrown
exception count as failures, so an engine cannot pass by skipping. Tags select the unit that owns the behavior: `core`
(U07), `scopes`, `compensation`, `transaction`, `multi-instance` (U08), and `adhoc` (owner question, see below). A case
inherits its clause's tags unless it sets its own, as the terminate end event case under 13.5.6 does (`scopes`, U08).

`npm run coverage -w @moabualruz/rice-flow-bpmn-corpus` prints case counts per clause and fails when a required clause
has no case. `tools/validate-xsd.sh <xsd-dir>` validates every model against the OMG BPMN 2.0 XML schema (fetched, not
vendored); the gated tests parse every model with `bpmn-moddle` and refuse warnings, unresolved references and
attributes outside the metamodel.

## Subject contract

### Deployment options

A case may set `options`, the deployment options its subject must apply; absent options take their defaults. A subject
that cannot apply an option reports `unsupported` (a failure). Today there is one: `terminateEndEvent`, `complete`
(default, Camunda 8) or `terminate` (BPMN 2.0.2 clause 13.5.6). The terminate cases under 13.5.6 cover both modes at
process level; at sub-process level the corpus covers the default mode only, because the specification does not say how
the parent continues after an abnormally terminated sub-process.

### Inputs

Case inputs never contain engine-generated ids. They name BPMN elements and the subject resolves them:

- `start` (always first): `variables`, optional `startEvent` (default: the none start event).
- `jobCompleted`, `jobFailed` (`retries`), `jobError` (`errorCode`), `timerFired`, `userTaskCompleted`, `decisionEvaluated`,
  `childCompleted`, `childFailed`, `resolveIncident`: name the `element` whose open job, timer, user task, child or incident
  is meant. `instance` picks among that element's open items in creation order (default 1, the oldest open).
- `message`: by `name` and optional `correlationKey`, delivered to the matching open subscription. With
  `expectDelivery: false` the case asserts that no open subscription matches.
- `signal` (`name`), `setVariables` (optional `element` scope, default the process), `cancel`.
- `activateElements` (`element`, `elements`, optional `expectRejected`): select inner activities of an ad-hoc
  sub-process. With `expectRejected: true` the engine must refuse the selection; a subject that sees it accepted reports
  `error`.
- `now` on any input moves the subject clock first. The clock starts at the case `clock`.
- An input the subject cannot resolve is a failure, never a skip: an element with no matching open item, a message with
  no matching subscription, or an `expectDelivery: false` message that does match makes the subject report `error`.

### Observations

A subject reports, in emission order:

- element transitions `{ element, transition, instance }`, where `instance` is the 1-based activation count of that
  element in the case;
- commands normalized to `{ command, element?, ...fields }`. `project` commands are ignored.

| Command | Normalized fields |
| --- | --- |
| `scheduleJob` | `element`, `jobType`, `retries`, `headers`, `variables` (the job's input variables) |
| `cancelJob`, `cancelTimer`, `createUserTask`, `cancelUserTask` | `element` |
| `startTimer` | `element`, `at` (ISO 8601 UTC) |
| `openSubscription`, `closeSubscription` | `element`, `kind` (`message`, `signal`), `name`, `correlationKey` |
| `startChild`, `cancelChild` | `element`, `processId` |
| `evaluateDecision` | `element`, `decisionId` |
| `throwSignal` | `element`, `name` |
| `publishMessage` | `element`, `name`, `correlationKey` |
| `raiseIncident` | `element`, `errorType` |
| `complete` | `variables` (the process variables at completion) |
| `terminate` | none |

## Matching rules

1. The expected trace is split into an element stream and a command stream. Each stream must match in order and in full:
   no missing and no extra entry. The order between a command and an element transition is not compared, because the
   reducer returns state and commands together.
2. `{ "unordered": [[...], [...]] }` lets its branches interleave freely while each branch keeps its order. It marks
   orders the specification leaves open (parallel branches, non-interrupting handlers), never a causal order.
3. A command entry's `match` is a deep subset of the observation: named fields must be equal, others are ignored; arrays
   match element by element.
4. An expected `instance` is a label. The matcher binds each label to one observed instance number per element, one to
   one, so concurrent branches can name instances without fixing which branch reached an element first.

## Trace conventions

These fix the observable behavior every engine reports. They follow BPMN 2.0.2 chapter 13 where it is explicit and pick
one reading where it is not; a reading that turns out wrong is fixed in the corpus, not worked around in an engine.

- The process itself is an element: `activated` first, then `completed` (or `terminated` after a terminate end event, with
  the `terminate` command instead of `complete`).
- Every flow node reports `activated` and `completed`. A converging gateway reports `activated` only when it fires, once
  per firing. A complex gateway's reset (clause 13.4.5) is a firing.
- Boundary events and event sub-process start events appear only when triggered. Subscriptions and timers they need are
  opened (`openSubscription`, `startTimer`, attributed to the catch event) when the attached activity or enclosing scope
  is activated, and closed or cancelled when it ends. Event-based gateway targets are armed the same way when the gateway
  is activated; the gateway completes when one fires, then the winning catch event is activated and completed.
- A consumed subscription is closed (`closeSubscription`); a fired timer needs no `cancelTimer`; a completed job needs no
  `cancelJob`. Conditional events need no command: the engine re-evaluates them after variable changes.
- A terminate end event is `activated`, terminates the other active work of its scope (innermost first), then is
  `completed`. What follows is a deployment option (owner ruling 2026-12-01): by default (Camunda 8) the process, or the
  sub-process, completes and the parent continues; with `terminateEndEvent: terminate` (clause 13.5.6, "abnormally
  terminated") the process is `terminated` with the `terminate` command.
- An interrupted activity reports `terminated` after its children, then the interrupting handler runs. An interrupting
  boundary event: attached activity `terminated`, then the boundary event `activated` and `completed`.
- A BPMN error reported by a job: the task reports `errorThrown`, then `terminated`. Throw events (error, escalation,
  compensation, cancel, signal and message end or intermediate events) report `activated`, their effect (`errorThrown`,
  `escalated`, or a command), then `completed`.
- Compensation: the compensation boundary event is `activated` and `completed`, the handler runs, then the compensated
  activity reports `compensated`; a waiting throw event completes after its handlers.
- Loops and multi-instance activities report the outer instance and each inner instance under the same element id; the
  outer instance is activated first and completed last.
- With every condition false and no default flow, an exclusive or inclusive gateway raises an incident
  (`raiseIncident`) and stays active; `resolveIncident` re-evaluates it.
- A job failing with no retries left raises an incident on its activity; `resolveIncident` schedules the job again.
- `cancel` terminates the active work innermost first, then the process (`terminated`, `terminate` command). Interrupting
  a call activity cancels its child (`cancelChild`); a child failing with an error code reports `errorThrown` on the call
  activity, then `terminated`, and the error propagates from there.
- Decision evaluation (`evaluateDecision`, `decisionEvaluated`) has no case yet: plain BPMN cannot bind a business rule
  task to a DMN decision, so it arrives with the Camunda 8 cases (`zeebe:calledDecision`).

### Model conventions

- Plain BPMN 2.0 with no vendor extensions. `definitions/@expressionLanguage` is FEEL
  (`https://www.omg.org/spec/DMN/20191111/FEEL/`); conditions and other expressions are bare FEEL.
- Timer definitions are ISO 8601 literals (`PT1H`, `2026-03-01T09:00:00Z`, `R/PT24H`), as Camunda 7 and 8 read them.
- Loop and multi-instance expressions use the BPMN instance attribute names `loopCounter`, `numberOfInstances`,
  `numberOfActiveInstances`, `numberOfCompletedInstances` and `numberOfTerminatedInstances` (tables 10.27 and 10.30).
  `loopCounter` is 1 based: it is 1 during and right after the first iteration or inner instance, so a post-tested
  `loopCounter < 3` runs three iterations.
- Link throw and catch events are flow nodes in the trace: the throw event is activated and completed, then the catch
  event (resolved at compile time, ADR 0001 section 4).
- A complex gateway activation condition reads `activationCount`, the number of tokens on its incoming flows, and each
  incoming sequence flow id as that gate's own count; outgoing conditions may read `waitingForStart` (clause 13.4.5).
- Process variables are the data context: data objects and data inputs and outputs are names in their scope.
- Plain service and business rule tasks without a binding are jobs whose type is the element id (3 retries, no headers);
  a non-FEEL script task's job type is `script:<scriptFormat>` (ADR 0001 section 11); a user task without a binding is a
  plain user task. A send task with a message publishes it.

## Provenance and licenses

Owned cases are Apache-2.0 (`"origin": "owned"`). Adapted cases name a `PROVENANCE.json` source key, the upstream `path`
and a `modified` note; the upstream file is vendored under `corpus/upstream/<source>/` and must match its sha256. Allowed
upstream licenses are MIT and Apache-2.0 only. Camunda 8 (Zeebe) test models are under the Camunda License and are never
copied (ADR 0001 sections 10 and 12). Clause numbers and titles are cited; specification text is not copied.

Adapted sources so far (the root `NOTICE` carries their attribution):

| Source key | Repository and pinned commit | License | Cases |
| --- | --- | --- | --- |
| `bpmn-elements` | https://github.com/paed01/bpmn-elements at `b4cfa1eaaeb055d8cdd94f636dbabd0ab759c784` | MIT | 4 |
| `operaton` | https://github.com/operaton/operaton at `5785c1d6b527060a8ef65ec52180b628461f6f62` | Apache-2.0 (with NOTICE) | 7 |

To add one: record the source in `PROVENANCE.json` (repository, commit, license, license text, NOTICE when the project
has one), fetch the pinned commit into an empty temporary directory, run
`node --import tsx tools/vendor-upstream.mjs --source <key> --from <checkout> <path>...`, then write the adapted model
and case beside the owned ones with `origin`, `path` and `modified`. Adaptation keeps element ids and structure, rewrites
JUEL or JavaScript expressions as FEEL, removes vendor extensions and diagram interchange, and changes semantics only
where the note says so. Fixtures that the specification forbids are not adapted: for example the Operaton inclusive
gateway merge tests put conditions on start event outgoing flows, which BPMN 2.0.2 does not allow.

## Ad-hoc sub-processes

Owner ruling 2026-12-01 (ADR 0001): ad-hoc sub-processes are supported, although clause 13.1 lists the Ad-Hoc Process
as non-operational. The cases under 13.3.5 (tags `scopes`, `adhoc`; U08) cover the specification semantics (selection of
enabled activities, repeat and skip, inner sequence flows, `completionCondition` after each inner completion,
`cancelRemainingInstances`, `Parallel` and `Sequential` ordering) and Camunda 8 behavior (`format: camunda8`: the
`zeebe:adHoc activeElementsCollection` selected on entry, completion when every activated element has completed absent a
condition, and activation through the API). Selection is the `activateElements` input; `expectRejected` asserts that the
engine refuses a selection (sequential ordering with an activity running, or after the completion condition held).

## MIWG execution smoke (G2)

Coordinator ruling 2026-12-01: G2 is green only when the MIWG processes run, both here on the reducer and in the U11
Temporal suite. `tools/miwg-smoke.mjs` reads the BPMN MIWG reference models in place from U06's vendored copy
(`packages/interchange/test/miwg/corpus`, CC-BY 3.0 with its attribution there; nothing is copied into this corpus),
compiles every process, starts it (with per-process start variables from `corpus/miwg-variables.json` where conditions read
them) and drives it until it ends or goes idle: jobs and user tasks complete, timers fire,
open subscriptions receive their trigger, children complete. An incident, an engine fault or 500 steps without an end is a
failure. `test/miwg-smoke.test.mjs` gates it: every process passes except those pinned in `corpus/miwg-blocked.json`
with an allowed blocker: `juel` until `rice-flow-juel` (U14), `xpath` until `rice-flow-xpath` reaches main, or
`engine:#<n>` naming an open engine issue (U07, U08). The pinned list only shrinks: a pinned process that runs cleanly
fails the test until it is removed. `node --import tsx tools/miwg-smoke.mjs --pin` rewrites the list: an
engine or compiler gap is classified by the reviewed `ENGINE_ISSUES` table (each entry names its open issue, checked with
`gh`), and any failure that matches no blocker is refused.

## Running the reducer

After `npm run build`, `npm run reducer-report -w @moabualruz/rice-flow-bpmn-corpus` runs the whole corpus against the
pure reducer through the BPMN compiler (`tools/reducer-subject.mjs`, FEEL from feelin until `rice-flow-feel` ships) and
prints the per-clause report. `-- --pin` adds the passing cases of a full run to `corpus/reducer-passing.json`. `-- --tags core` narrows it; `-- --default-bindings` adds the plain-task bindings the
compiler does not apply yet, to show the engine's behavior beyond them.

The gate is the ratchet `test/reducer-ratchet.test.mjs`, run by `npm run gate`: every case id in
`corpus/reducer-passing.json` must pass on the reducer, and a case that passes without being listed fails the test until
it is added. The list only grows; it records what the engine conforms to. An engine change that makes cases pass adds
their ids in the same change (U05, U07, U08); one that breaks a listed case fails the gate. Coordinator ruling 2026-12-02: this
ratchet is the only corpus gate on the reducer. Unit acceptance is measured against it: U07 is done when every case
tagged `core` is listed, U08 when every case tagged `scopes`, `compensation`, `transaction`, `multi-instance` or `adhoc`
is. New cases may land ahead of the engine; they stay unlisted until it passes them.

## Running the reducer

After `npm run build`, `npm run reducer-report -w @moabualruz/rice-flow-bpmn-corpus` runs the whole corpus against the
pure reducer through the BPMN compiler (`tools/reducer-subject.mjs`, FEEL from feelin until `rice-flow-feel` ships) and
prints the per-clause report. `-- --tags core` narrows it; `-- --default-bindings` adds the plain-task bindings the
compiler does not apply yet, to show the engine's behavior beyond them. The report is not part of the gate.

## Sources

Accessed 2026-11-30.

- OMG BPMN 2.0.2, chapter 13 (execution semantics) and chapter 10 (process, events, compensation, data):
  https://www.omg.org/spec/BPMN/2.0.2
- ADR 0001 and the plan in `docs/`.
- `bpmn-moddle` 10.3.1 (MIT), used by the tests to parse every model: https://github.com/bpmn-io/bpmn-moddle
- bpmn-elements tests (MIT): https://github.com/paed01/bpmn-elements/tree/b4cfa1eaaeb055d8cdd94f636dbabd0ab759c784/test/resources
- Operaton engine tests (Apache-2.0):
  https://github.com/operaton/operaton/tree/5785c1d6b527060a8ef65ec52180b628461f6f62/engine/src/test/resources/org/operaton/bpm/engine/test/bpmn
- OMG BPMN 2.0 XML schema (for `tools/validate-xsd.sh`): https://www.omg.org/spec/BPMN/20100501/
