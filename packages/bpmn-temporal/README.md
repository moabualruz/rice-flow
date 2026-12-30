# @moabualruz/rice-flow-bpmn-temporal

Temporal adapter for the rice-flow BPMN token engine (`rice-flow-bpmn-runtime`; plan unit U11, contract C8 in
[the plan](../../docs/plans/full-bpmn-dmn-camunda-plan.md), decisions in
[ADR 0001](../../docs/adr/0001-full-bpmn-dmn-and-camunda-compatible-api-on-temporal.md) sections 4 to 9).

## Entries

- `./workflows` (deterministic bundle entry: official workflow APIs and portable packages only): `createBpmnProcessInstance({ feel })`
  binds the FEEL evaluator of the build once and returns the `bpmnProcessInstance` workflow; `bpmnTimerStart` is the timer start
  launcher; the update, signal and query definitions and the `rice-flow.bpmn.*` patch id registry.
- `.` (Node): activity contracts (`BpmnInstanceActivities`), `processInstanceStartOptions`, `bpmnWorkerDeploymentOptions`
  and the timer start Schedule helpers (`timerStartSpec`, `timerStartScheduleOptions`, `upsertTimerStartSchedule`).

A worker's workflows module:

```ts
import { createBpmnProcessInstance } from '@moabualruz/rice-flow-bpmn-temporal/workflows';
export { bpmnTimerStart } from '@moabualruz/rice-flow-bpmn-temporal/workflows';
export const bpmnProcessInstance = createBpmnProcessInstance({ feel });
```

## How one process instance runs

- One workflow per instance. The process instance key is `keyBlock.start` (the engine derives every other key from
  the block) and the workflow id `pi-<key>`. A single loop owns the engine state: handlers validate against it and
  enqueue engine events; the loop calls `step`, executes the commands and feeds results back as events. When the key
  block runs low the engine asks for more (`requestKeys`, answered by `rf.allocateKeys`); an event that needs more keys
  than are left waits for the refill. A step that throws on an update rejects that update; on any other event it fails
  the workflow task, which Temporal retries until a fixed build resumes it.
- Inputs that need an answer are Updates with validators (`deliverMessage`, `completeUserTask`, `setVariables`,
  `modify`, `migrate`, `resolveIncident`). An Update is acknowledged after its step ran and its projection batch was
  written. `deliverMessage` is refused when its subscription is not open, also when it closed while the message was
  queued, so the router buffers the message again. Broadcast and cancel are Signals; a Temporal cancellation request is
  the same BPMN cancel. Every input carries an `inputId`; the engine deduplicates (its window travels in engine state).
  A message start event arrives as update-with-start: the message is the start, its variables join the start event.
- Jobs (`mode: 'job'`) are the `rf.job` activity on the broker's task queue, completed asynchronously with the task
  token (`CompleteAsyncError`, then `client.activity.complete`). Native jobs (`mode: 'native'`) call the named activity
  type on its own task queue, for workers written with any Temporal SDK. For both modes, `jobTimeout` (default 365 days)
  sets both `scheduleToCloseTimeout` and `startToCloseTimeout`. Queue time, attempts and retry delays share one budget.
- Timers are Temporal timers armed from the absolute time the reducer gives. Decisions run in the `rf.decision`
  activity, so the recorded result keeps replay independent of evaluator fixes. Projection records, opened and closed
  subscriptions go to the `rf.project` local activity once per loop turn with the store's apply context; buffered
  messages for interrupting catches come back as message events. Repeating catches use acknowledged deliveries.
  A workflow keeps its latest clock revision across runs and passes it to children. Older revisions cannot undo a reset.
- Call activities and large multi-instance bodies are child workflows started with `ParentClosePolicy.ABANDON`: the
  child reports its end with the `childFinished` signal to the parent's current run, which survives the parent's
  continue-as-new; BPMN cancellation of a child is an explicit cancel, and a parent that ends cancels the children still
  open. A child that fails reports `failed` before it closes. Known gap: a child terminated from outside (`terminate`)
  sends nothing, so a parent that continued as new since starting it keeps waiting; operators resolve that by
  cancelling the parent or by modification.
- A `migrate` Update loads and hash-checks the target IR; once the reducer accepted the plan the loop interprets the
  target and continues as new on the target definition. Open jobs keep their keys and carry the target element
  and process ids so the broker can bind the next activity token.
- The loop checks each queued user task command again before applying it. A closed task returns `UserTaskNotOpen`.
  A claim that disallows replacement returns `UserTaskAlreadyAssigned` if another claim won.
- An effect with no failure event in contract C4 (`rf.decision`, `rf.publishMessage`, `rf.broadcastSignal`) retries
  under the default activity policy; a non-retryable failure fails the workflow instead of being dropped. Before an
  instance closes, those in-flight effects finish.
- Continue-as-new happens when Temporal suggests it or a per-run bound is reached (steps, updates, history events), at
  a quiescent point: no queued event, no short activity in flight, every handler finished. The run carries the engine
  state (timers with their due time, subscriptions, user tasks, incidents, the dedupe window) and the open jobs and
  children. The next run re-arms timers and schedules open jobs again; `rf.job` is idempotent on `jobKey` and only
  replaces the task token. The server refuses to close a run while new events are buffered, so a producer that never
  pauses (for example thousands of signals per second to one instance) delays continue-as-new until it pauses; the
  profile bounds sit below Temporal's hard limits to leave that headroom.
- Timer start events are Temporal Schedules whose action starts `bpmnTimerStart`, which allocates the key and starts
  `pi-<key>`; a Schedule cannot name the workflows it starts.
- Workers use Worker Deployment Versioning with pinned workflows (`bpmnWorkerDeploymentOptions`). When a pinned long-running
  instance continues as new while `workflowInfo().targetWorkerDeploymentVersionChanged` is true, it upgrades onto the
  new current version (`initialVersioningBehavior: 'AUTO_UPGRADE'`, controlled by `upgradeOnContinueAsNew`, default
  `true`) so old builds drain. A patch id under `rice-flow.bpmn.` is only for an emergency fix to a live build and is
  registered in `BPMN_PATCH_IDS`. See the [worker deployment upgrade runbook](../../docs/runbooks/worker-deployment-upgrade.md).
- On child instances (`input.parent !== undefined`), `modify` refuses terminating the last active element (`ModificationRefused`);
  terminate the parent call activity instead.

Expression languages: `bpmnExpressionEvaluator()` (the engine's `env.feel`) and `bpmnCompilerLanguages()` (the compiler's
options) are the one wiring the tests, the runtime services worker (U12) and the end-to-end harness (U19) share: FEEL
(rice-flow-feel), XPath 1.0 (rice-flow-xpath) and JUEL (rice-flow-juel) through the engine's `byLanguage` dispatcher. A
deployment never compiles for an evaluator the worker does not run, and every language a model uses runs.

## Tests

- `npm test`: unit tests (patch id registry, ids, start options, schedule specs). The root `scripts/portability.mjs` check covers the `./workflows` import closure (`riceFlow.portable` in `package.json`).
- `npm test` also replays the append-only recorded histories in `test/histories` (the G7 replay gate); append new
  histories with `RF_RECORD_HISTORIES=1 npm run test:temporal` (optional `RF_HISTORY_RELEASE=<tag>`) after a deliberate
  workflow change without deleting prior releases.
- `npm run test:temporal`: the adapter on a real Temporal dev server (the Temporal CLI dev server that
  `@temporalio/testing` starts), with BPMN models compiled by the U06 parser and the U05 compiler, the real token engine and in-memory
  fakes of the runtime services activities.
- `npm run test:corpus`: the execution corpus (U09) through the adapter on the time-skipping test server, so case
  clocks hold, in chunks (`tools/corpus-chunks.mjs`; `--wrap` prefixes each chunk, for example a host heavy-work queue).
  Outcomes are pinned in `test/corpus-expected.json` (`npm run test:corpus:pin` writes it); a known failure carries its
  reason (`test/corpus-known.mjs`). `npm test` checks the pin against the reducer ratchet: the adapter must not lose a
  case the pure reducer passes. It fails closed when the server cannot start. The root gate runs both.
- `npm run test:temporal:long`: the plan acceptance run, a 100,000-step instance that must stay under the history limits
  (last run: 219 runs, longest run 1,348 events, about 8 minutes). The gate runs the same test at 10,000 steps.

## Sources

Accessed 2026-11-30.

- Message passing, update validators and `allHandlersFinished`: https://docs.temporal.io/develop/typescript/message-passing
- Continue-as-new and `continueAsNewSuggested`: https://docs.temporal.io/develop/typescript/continue-as-new
- Execution limits (51,200 events, 2,000 updates per run, 2,000 pending activities and children):
  https://docs.temporal.io/workflow-execution/limits
- Asynchronous activity completion: https://docs.temporal.io/develop/typescript/asynchronous-activity-completion
- Child workflows and parent close policy: https://docs.temporal.io/develop/typescript/child-workflows ;
  https://docs.temporal.io/parent-close-policy
- Schedules: https://docs.temporal.io/develop/typescript/schedules
- Worker Deployment Versioning: https://docs.temporal.io/production-deployment/worker-deployments/worker-versioning
- Testing with the dev server (`TestWorkflowEnvironment.createLocal`): https://docs.temporal.io/develop/typescript/testing-suite
- Design reference, a pure kernel over a compiled IR with one workflow per instance:
  https://github.com/mbackschat/bpmn-lean-experiment
