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
- Key blocks: the first key of the `start` block is the process instance key. Below 256 remaining keys the engine emits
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
| Timers | ISO 8601 date, duration or repeating interval `R[n]/[start/]duration`; a date-time without an offset is UTC; cron cycles raise an incident |
| Messages and signals | Subscriptions open as commands; a correlation key evaluates when the subscription opens; one signal reaches every matching subscription |
| Conditional events | Evaluated on entry; afterwards they fire on a false to true transition after any variable change |
| Link events | A throw continues at its catch (`target` from the IR, else by name in the same scope) |
| Variables | Zeebe propagation: input mappings create locals; outputs (or, without outputs, the result variables) set the innermost scope that defines each name, else the root |
| Jobs | `scheduleJob`; failure with retries left schedules again; at zero an incident; resolution schedules again with at least one retry; a BPMN error is thrown at the task |
| Incidents | Every expression or binding failure becomes an incident carrying a retry action, never a thrown step |

## Tests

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
