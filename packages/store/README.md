# @moabualruz/rice-flow-store

Projection, search, key allocation, job and message correlation store for the rice-flow standards engines (plan
contract C6, ADR 0001 sections 6 to 8). Not portable: it runs in API servers and activity workers, never in the
workflow sandbox.

## Surface

- `ProjectionStore`: `apply` (bpmn-runtime engine records for one instance plus an `ApplyContext`; atomic, idempotent
  on `(processInstanceKey, sequence)`; projected to Camunda rows by `core/project.ts`), `write` (definitions, forms,
  deployments and decision instances), `search` (the Camunda `/v2`
  search body in, `{ items, page }` out), `query` (a normalized query), `rank` (relevance ranked text search), `get` and
  `allocateKeys` (half-open `[start, end)` blocks of signed 64-bit decimal keys, the bpmn-runtime `KeyBlock`, starting at
  partition 1 of the Camunda key layout).
- `JobTable`: idempotent insert, leased claims with long polling, complete, fail with retries and back-off, BPMN error,
  cancel, retry, timeout and priority updates, and pending outcomes the job broker acknowledges after the Temporal async
  completion call.
- `CorrelationTable`: Zeebe publish semantics with a time to live buffer, at most one delivery per process, correlate,
  acknowledged deliveries with reject to re-route or re-buffer, message start uniqueness per correlation key, start
  subscription replacement on redeploy, signal targets and lease based redelivery.
- `SearchBackend`: the pluggable search interface. Entity field schemas (`ENTITIES`) are the single source for every
  backend and list Camunda response fields in documented order (`toCamundaItem`).

Implementations: `./memory` (`createMemoryStore`, the reference). The PostgreSQL store and the OpenSearch search adapter
follow and run the same contract suite (`test/contract.mjs`).

## Camunda search semantics

`camunda.ts` compiles `filter`, `sort` and `page` to one normalized query (`query.ts`). Exact values and the advanced
operators `$eq`, `$neq`, `$exists`, `$in`, `$notIn`, `$like` (`*`, `?`, backslash escape), `$gt`, `$gte`, `$lt` and
`$lte`, plus `$or`. Missing values never satisfy positive conditions and always satisfy `$neq` and `$notIn`. Strings
compare by code point, keys numerically, dates by instant. Every sort ends with the entity key ascending; nulls sort last.
Cursors are the standard Base64 of the JSON sort values. Where the documentation is silent these choices live in that one
module and follow the golden fixtures recorded against Camunda 8.10 (ADR 0001 byte-level ruling).

## Sources

- Camunda 8 Orchestration Cluster REST API, data fetching and advanced search filters:
  https://docs.camunda.io/docs/apis-tools/orchestration-cluster-api-rest/orchestration-cluster-api-rest-data-fetching/
- Camunda 8 messages (publication, correlation, time to live, message start uniqueness):
  https://docs.camunda.io/docs/components/concepts/messages/
- Camunda 8 job workers (activation, timeouts, retries, back-off, BPMN errors):
  https://docs.camunda.io/docs/components/concepts/job-workers/
- PostgreSQL `SELECT ... FOR UPDATE SKIP LOCKED`: https://www.postgresql.org/docs/current/sql-select.html#SQL-FOR-UPDATE-SHARE
- PostgreSQL text search, pg_trgm, unaccent, fuzzystrmatch, btree_gin: https://www.postgresql.org/docs/current/textsearch.html ,
  https://www.postgresql.org/docs/current/pgtrgm.html , https://www.postgresql.org/docs/current/unaccent.html ,
  https://www.postgresql.org/docs/current/fuzzystrmatch.html , https://www.postgresql.org/docs/current/btree-gin.html
