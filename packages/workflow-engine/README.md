# @moabualruz/rice-flow-workflow-engine

Deterministic execution of `rice-flow.workflow-model/1` models on the official Temporal TypeScript SDK. The host owns
process composition, task queues, deployment and activity registration; this package owns the bounded interpreter and
the workflow functions. It depends on `@moabualruz/rice-flow-model` for model types, bounds and hashing.

## Entry points

- `.`: portable activity contracts and `workflowEngineProfile` metadata.
- `./workflows`: deterministic bundle entry with the SDK probe and the accepted-operation and payout continuation
  workflows. It imports only official workflow APIs and type-only contracts.
- `./bounded-workflows`: `boundedRecoveryWorkflow` with its signal, update and query definitions
  (`boundedWorkflowInbox`, `boundedWorkflowState`, `boundedWorkflowReceipt`), which runs the interpreter.
- `./interpreter`: `createInterpreter`, `runWorkflowInterpreter`, `validateCheckpoint`, `InterpreterFault` and
  `unavailableInterpreterActivities`. The interpreter executes every supported construct (sequence, action, decision,
  exclusive choice, parallel and join, event wait, timer, repeat, subflow, error and compensation scopes) through
  registered ports, with checkpoints, continue-as-new frames and an activity concurrency bound.
- `./model`: `compileExecution` (validates the bundle, pins model and catalog identity, rejects unbounded route cycles
  and refuses `live` execution unless the profile scope is `live`), `workflowSemanticHash`, `semanticExecutionKey`,
  `digest`, `route`, `releaseKey` and the typed value helpers.
- `./history`: archived history chunks (`splitArchive`, `writeArchivedJson`, `readArchivedJson`), worker upgrade
  compatibility (`checkWorkerUpgrade`, `pinnedWorkerDeployment`) and `hydrateExecutionBundle`.
- `./messaging`: `serializedHandlers` and `validateReceiptRef` for durable signals and updates.

Third-party evaluators, databases, secrets and other I/O stay in ordinary activities, outside the workflow bundle.
`npm test -w @moabualruz/rice-flow-workflow-engine` runs the interpreter suite in process with fake ports; Temporal
server suites stay with the host that runs the worker.
