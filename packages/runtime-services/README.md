# @moabualruz/rice-flow-runtime-services

Runtime services of the BPMN engine on Temporal (plan contract C7, ADR 0001 sections 3 to 8). Not portable: they run in
API servers and activity workers, never in the workflow sandbox.

## Services

- `createJobBroker`: `register` is the `rf.job` body (job row plus the activity's task token, then async completion);
  `activate` answers `POST /v2/jobs/activation` with Camunda activated jobs (long poll, `fetchVariable`, tenants, job
  leasing); `complete`, `fail` and `throwError` resolve the row; `pumpOutcomes` hands pending outcomes to Temporal and
  acknowledges them. An outcome whose acknowledgement failed goes out again with the same `outcomeId`, and the workflow
  counts it once. Calls during a pass share one subsequent pass. The broker continues past failed handovers and
  delays each retry locally for 500 ms, doubling to at most 30 seconds. `retryOutcomes` rejects when a handover
  failed. Failures with retries left stay with the broker. The last failure reaches the workflow, which raises
  the JOB_NO_RETRIES incident. A disconnect releases only the activation made for that request.
- `createConditionalEvaluationService`: evaluates a specified definition or follows search cursors to find the latest
  active version of each process. With an `operationId`, it saves all matching starts and their keys before sending
  the first start. Retrying the same request reuses that list, even when empty or only partly sent.
- `createMessageRouter`: `publish`, `correlate` (the new instance first in the response) and `broadcastSignal`; deliveries
  go through the `deliverMessage` Update or update-with-start of `pi-<key>`; a rejection re-routes or re-buffers; `sweep`
  expires messages and redelivers deliveries whose lease ran out. A signal retry uses the original subscriptions and start events.
- `createProjectionActivity` (`rf.project`): applies engine records, opens and closes subscriptions, returns buffered
  messages for interrupting catches and releases keyed starts on completion. Repeating catches use background
  deliveries so each acknowledgment can reserve the next buffered message. A canceled job stays
  unavailable even when its registration reaches the broker later.
- `createDeploymentService`: compiles BPMN (plain and Camunda 8), DMN and forms, versions them as Camunda does (unchanged
  content keeps its version and key), stores them all or nothing, and replaces start subscriptions and timer start
  Schedules of each changed process. `loadDefinition` serves `rf.loadDefinition` and refuses a hash mismatch.
- `createInstanceActivities`: `rf.allocateInstance` and `rf.allocateKeys` (half-open key blocks; the instance key is
  the block's first key), `rf.prepareChild` (latest, version, versionTag and deployment bindings) and `rf.broadcastSignal`
  and `rf.publishMessage` for an instance's own throws. Retrying a publication with the same operation id preserves
  its original result, including a duplicate, even after the message expires.
- `createResourceService`: forms by key, the start form of a process and the form of a user task (linked forms only;
  embedded and external forms answer no form), generic resources (RPA scripts) with their content, and resource
  deletion: forms, resources and decision requirements go at once; a process definition drains while starts are reserved or instances run,
  then goes. Repeated deletion checks for remaining users again. The highest active version owns the start events. `deleteHistory` waits for the batch
  operation service. The projection activity resolves a user task's form id to the deployed form key.
- `createStatisticsService`: the Camunda statistics endpoints (element, wait state, per definition, per version,
  message subscription, incident and job statistics) over the store's exact grouped counts. Job statistics read a
  `jobEvent` entity the job table writes on every created, completed, failed and error transition. Choices the
  documentation leaves open are marked PROVISIONAL in the source until the golden recordings settle them.
- `createDerivedSearchService`: correlated message subscriptions (a store entity the correlation table writes on every
  correlation), variable names per process definition, a user task's local and effective variables (the innermost scope
  wins across all pages), and element instance wait states (jobs, messages and user tasks; timer, signal and condition
  waits need rows the store does not keep yet). Wait states follow the element instance sort across all pages.
  The default is ascending element instance key. Totals count all matches before paging. Wait states and variable
  names take `page.from` and `page.limit` and reject `page.after` and `page.before`.
- `createHistoryService`: sequence flow history includes every taken flow in ascending flow key order.
- `createDecisionActivity` (`rf.decision`): evaluates through the injected DMN evaluator (C2) and writes decision
  instance rows. A retry returns the first committed result and keeps that version of the definition.
  For a repeated rule id, the matched rule index is the first position in the table.
- `createRuntimeServices` wires all of them; `./temporal` holds the Temporal ports (`createTemporalGateway`,
  `createTemporalCompletion`, `createTemporalSchedules`) and `createRuntimeActivities` for the worker. Wire names, Schedule ids and the timer start Schedule upsert come from
  rice-flow-bpmn-temporal.

## Tests

`npm test` runs the acceptance scenarios on the memory store with recording fakes of the Temporal ports: lease expiry,
retry to incident, BPMN error, early, duplicate and late messages, rejected and lost deliveries, message start uniqueness,
correlate, signal broadcast, versioning, and timer start Schedule replacement on redeploy.

## Sources

Provenance: Camunda 8 response shapes (field names and order, filter and sort fields, enum values, the cursor format)
come from the public documentation and, by owner decision, the type definitions of the Apache-2.0
`@camunda8/orchestration-cluster-api` 10.3.0 (https://github.com/camunda/orchestration-cluster-api-js); see NOTICE. Every
shape is confirmed against the responses recorded from a real Camunda 8.10 run (`packages/api/test/fixtures/camunda-8.10`).

- Camunda 8 job workers, messages and signals: https://docs.camunda.io/docs/components/concepts/job-workers/ ,
  https://docs.camunda.io/docs/components/concepts/messages/ , https://docs.camunda.io/docs/components/concepts/signals/
- Temporal async activity completion, updates, update-with-start and Schedules:
  https://docs.temporal.io/develop/typescript/asynchronous-activity-completion ,
  https://docs.temporal.io/develop/typescript/message-passing , https://docs.temporal.io/develop/typescript/schedules
