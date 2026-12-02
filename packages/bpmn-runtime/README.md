# @moabualruz/rice-flow-bpmn-runtime

The deterministic BPMN 2.0 token engine of the rice-flow standards family (ADR 0001 section 4, plan contract C4): a pure
reducer from engine state and an event to the next state and the commands an adapter must run.

```ts
import { step, initialState } from '@moabualruz/rice-flow-bpmn-runtime';

let { state, commands } = step(ir, initialState(), { type: 'start', variables: { amount: 5 }, key: { start: '2251799813685248', end: '2251799813785248' } }, env);
// commands: scheduleJob, startTimer, openSubscription, ... and one `project` batch of projection records
({ state, commands } = step(ir, state, { type: 'jobCompleted', jobKey, payload: { variables: { paid: true } } }, env));
```

- **Pure and portable.** No Node built-ins, host globals, host time, randomness or locale. Keys come only from the key block
  in state, time only from `env.now`, FEEL only from `env.feel`. The input state is never mutated. The package declares its
  portable entry (`riceFlow.portable`), so the workspace portability check and `test/portability.test.mjs` guard it.
- **JSON state.** `EngineState` survives a JSON round trip at every step, so the Temporal adapter can carry it across
  continue-as-new.
- **IR in, commands out.** It interprets `rice-flow.bpmn-ir/1` (`rice-flow-bpmn`) and never sees XML.

## Contract notes (C4)

Additions to the plan's C4 sketch, recorded in the plan:

- `env.feel` is an `ExpressionEvaluator` (JSON variables in, JSON value or failure out). `fromFeelEvaluator(evaluator, codec)`
  adapts a contract C1 `FeelEvaluator` once the FEEL package supplies its JSON codec.
- Every event may carry `inputId`; a seen id (window of 2,000) makes the step a no-op, so redelivered inputs are idempotent.
- Key blocks: the first key of the `start` block is the process instance key (or `start.processInstanceKey` when given). Below 256 remaining keys the engine emits
  `requestKeys`; the adapter answers with a `keys` event. An exhausted block throws `EngineFault('KEY_BLOCK_EXHAUSTED')`:
  supply a block and retry the input.
- `setVariables` takes `local` (default false: set in the innermost scope that defines the variable, else the root).
- Payloads: `jobCompleted { variables? }`, `jobFailed { retries, errorMessage?, retryBackoffMs? }`,
  `jobError { errorCode, errorMessage?, variables? }`, `decisionEvaluated { value } | { error }`,
  `childCompleted { variables? }`, `childFailed { errorCode?, errorMessage?, variables? }`.
- `canDeliver(state, subscriptionId)` backs the `deliverMessage` update validator; `tokens`, `elementInstances` and
  `visibleVariables` back the queries.

## Semantics

| Area | Behavior |
| --- | --- |
| Ordering | A FIFO work queue; instances are created synchronously when a token enters an element, so scope completion never runs ahead of a token in flight |
| Exclusive gateway | Outgoing flows in IR order; the first true condition, else the default flow, else a `CONDITION_ERROR` incident (resolution re-evaluates) |
| Parallel gateway | Forks every flow; joins when every incoming flow holds a token, consuming one per flow |
| Inclusive gateway | Forks every true condition (default when none); joins when no token in the scope can still reach an empty incoming flow without passing through the gateway (upstream reachability) |
| Complex gateway | Fires when `activation` holds, with `activationCount` (tokens present on incoming flows) in scope; absorbs the rest of the wave; resets when no token can still reach a flow that has not delivered |
| Event-based gateway | Arms every target catch event or receive task; the first to fire wins and the rest close in the same step |
| Timers | ISO 8601 date, duration or repeating interval `R[n]/[start/]duration`; a date-time without an offset is UTC; a cron cycle (`syntax: 'cron'`, or any value `isCron` accepts: 5 to 7 fields, Unix, Spring or Quartz, with `?`, `L`, `W` and `#`) repeats at its next occurrences in UTC, computed by the shared cron module of `rice-flow-bpmn` |
| Messages and signals | Subscriptions open as commands; a correlation key evaluates when the subscription opens; one signal reaches every matching subscription |
| Conditional events | Evaluated on entry; afterwards they fire on a false to true transition after any variable change |
| Link events | A throw continues at its catch (`target` from the IR, else by name in the same scope) |
| Variables | Zeebe propagation: input mappings create locals; outputs (or, without outputs, the result variables) set the innermost scope that defines each name, else the root |
| Expression context | Every evaluation gets the visible variables and, as `local`, the evaluating scope's own variables, so JUEL `getVariableLocal` reads only the local scope (#43) |
| Jobs | `scheduleJob`; failure with retries left schedules again; at zero an incident; resolution schedules again with at least one retry; a BPMN error is thrown at the task |
| Incidents | Every expression or binding failure becomes an incident carrying a retry action, never a thrown step |
| Sequence flows | Each traversal is projected (`valueType: 'sequenceFlow'`, intent `taken`): a fresh key, the flow id as `elementId`, the source element instance, the flow scope instance and `{ sourceElementId, targetElementId, takenAt }`, for Camunda sequence flow and history queries |
| Unbound tasks | A plain BPMN service, send, script or business rule task without a binding is a job typed by its element id; a send task with a message publishes it |
| Terminate end | Ends every other token of its scope, then completes. Default (Camunda 8): its scope then completes, so at the process level the instance ends `completed`. With `options.terminateEndEvent: 'terminate'` on `start` (per deployment, fixed for the instance; BPMN 2.0.2 clause 13.5.6): the scope is `terminated`, at the process level with the `terminate` command (ADR 0001 ruling) |

### Scopes (`src/scopes.ts`, unit U08)

| Area | Behavior |
| --- | --- |
| Subprocesses | An embedded or transaction subprocess opens a scope instance (data objects, event subprocess starts), then starts at its none start event or, without one, at every flow node without incoming flows; it completes when its last inner token ends |
| Event subprocesses | Timer, message, signal and conditional starts are armed on the enclosing scope instance; error and escalation starts are found when thrown. Interrupting: every other token of the scope ends and its other event subprocess starts close. Non-interrupting: the trigger stays open (a timer cycle re-arms) |
| Boundary events | Armed when the activity (or its loop body) activates and closed when it ends. Interrupting: the activity is terminated first. Non-interrupting: the activity keeps running and the trigger stays open |
| Error | Innermost catch wins: at each level event subprocesses of the scope come before boundary events of the activity, and a matching code before a catch-all. A job or child error reports `errorThrown` and the activity is terminated by the catch; an error end event reports `errorThrown` and completes. Uncaught: an `UNHANDLED_ERROR_EVENT` incident |
| Escalation | Same search; non-interrupting catches let the throw continue; an uncaught escalation just completes |
| Compensation | Completed activities with a handler enter the log; a completed subprocess or loop body without its own handler stands for its inner entries. A compensation throw runs the handlers one at a time in reverse completion order (boundary event `activated` and `completed`, handler, then `compensated` on the compensated activity) and completes after the last when it waits. A subprocess holding a compensation event subprocess is compensated by running that event subprocess |
| Transaction | A cancel end event ends the other tokens of the transaction, compensates it, completes, then the transaction is `terminated` and its cancel boundary fires |
| Loops | Multi-instance (parallel or sequential; collection or cardinality; `inputElement`, `outputCollection`, `outputElement`; completion condition with `numberOfInstances`, `numberOfActiveInstances`, `numberOfCompletedInstances`, `numberOfTerminatedInstances`, `loopCounter`) and standard loops (pre- or post-tested, `maximum`) run inner instances under a body instance of the same element id; boundary events attach to the body; a multi-instance marker with neither a collection nor a cardinality runs one instance |
| Call activity | `startChild` with the called process id, its binding and the variables (all visible ones unless `propagateAll.toChild` is false, plus mapped inputs); on completion all child variables merge unless `propagateAll.toParent` is false, then output mappings apply. A child failure with an error code is a BPMN error at the call activity. A started child keeps the key its parent allocated (`start.processInstanceKey`) |
| Ad hoc subprocess | Owner ruling 2026-12-01. On entry the `activeElements` expression (a list of element ids, Camunda 8) starts those activities. An `activateElements` event selects more: any inner flow node without incoming flows, repeatable, inner flows still ordering what follows; `adHocProblems` explains a refusal (unknown or non-selectable element, an empty selection, sequential ordering with more than one element or with an activity still running, a completion condition that already held), and a refused selection changes nothing. After each inner completion the `completionCondition` is evaluated; once it holds, `cancelRemainingInstances` terminates what still runs, else the subprocess waits for it. Without a condition the subprocess completes once something was activated and nothing inside runs |

### Known gaps

- An error uncaught at a child's process level becomes an incident in the child; it reaches the parent only when the
  adapter reports `childFailed` with the error code.
- `async` before and after are not modeled: every step is already durable in Temporal history.
- Exclusive gateway conditions are evaluated in IR flow order, and the canonical IR sorts flows by id, so document order
  is not preserved.

## Tests

- `test/corpus.test.mjs`: the corpus gate is the U09 ratchet (`rice-flow-bpmn-corpus` `corpus/reducer-passing.json`); this test
  checks that every case tagged `core`, `scopes`, `compensation`, `transaction` or `multi-instance` is listed there. An engine
  change adds the ids it makes pass to the ratchet in the same change. `test/corpus/subject.mjs` runs the corpus on the
  reducer (BPMN XML through `bpmn-moddle` and the `rice-flow-bpmn` compiler, FEEL on `feelin`) until U09 merges it into the
  corpus package. Print the per-clause
  report with `node --import tsx test/corpus-report.mjs [tag ...]`.
- `test/scopes.test.mjs`: owned scope cases (`test/corpus/scope-cases.mjs`) for behavior the shared corpus does not cover.
- `test/core.test.mjs`: the core execution cases (`test/corpus/core-cases.mjs`, contract C5 format, tag `core`, each with
  its BPMN 2.0.2 clause and provenance) on the pure reducer, through `test/corpus/runner.mjs`.
- `test/properties.test.mjs`: seeded property tests; token conservation at parallel joins, inclusive joins never deadlocking
  over 400 random acyclic models, determinism, no input mutation, JSON round trip at every step.
- `test/engine.test.mjs`: dedupe, key blocks, variables, data objects, modification, migration, timers, views.
- Test IR is built by `test/support/ir.mjs`, sealed with `sealIr` and rejected unless `validateIr` passes. Expressions run
  on a small test evaluator (`test/support/feel.mjs`) until the FEEL engine lands.

## Sources

Accessed 2026-11-30.

- OMG BPMN 2.0.2, chapter 13 (execution semantics: sequence flow, gateways including inclusive join and complex gateway,
  events) and chapter 10: https://www.omg.org/spec/BPMN/2.0.2
- Camunda 8 variable scopes, propagation and input and output mappings: https://docs.camunda.io/docs/components/concepts/variables/
- Camunda 8 inclusive gateway join and event-based gateway behavior: https://docs.camunda.io/docs/components/modeler/bpmn/inclusive-gateways/ ;
  https://docs.camunda.io/docs/components/modeler/bpmn/event-based-gateways/
- Camunda 8 timer events (ISO 8601 date, duration, cycle): https://docs.camunda.io/docs/components/modeler/bpmn/timer-events/
- Camunda 8 incidents and job retries: https://docs.camunda.io/docs/components/concepts/incidents/
- Temporal execution limits (why the state is compact and inputs carry ids): https://docs.temporal.io/workflow-execution/limits
- bpmn-lean-experiment (MIT), a pure kernel over a compiled IL on Temporal, a design reference only:
  https://github.com/mbackschat/bpmn-lean-experiment
