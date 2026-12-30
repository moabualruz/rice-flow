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
  partition 1 of the Camunda key layout). Variable previews keep at most 8191 UTF-16 units and end before a split
  surrogate pair. Truncated rows keep the complete serialized value in `fullValue`.
  `conditionalPlan` keeps the first list of matching starts and their key blocks on the evaluation key record.
  An empty list is a saved result. Removing the key record also removes the plan.
  For `rank`, `limit` defaults to 10 and `from` to 0. Both must be non-negative safe integers.
  Equal scores use the entity key in ascending order before paging. Decision instance keys compare as text.
  Every backend rejects other values with `invalid-query` before running the search.
  `commitDecision` stores the first answer, definition version and history together. `readClock` and `setClock` share a
  revision across servers. `reserveStart` protects the definition until the first instance row replaces the reservation.
  `drainDefinition` checks reservations and active or suspended instances in the primary store. A deleted process
  instance keeps its high-water mark, so records of a deleted instance that arrive again stay skipped; the marker lives
  as long as the schema, one per deleted instance.
- `JobTable`: idempotent insert, leased claims with long polling, complete, fail with retries and back-off, BPMN error,
  cancel, retry, timeout and priority updates, and pending outcomes the job broker acknowledges after the Temporal async
  completion call. Projection closes canceled jobs. Migration 7 stores a cancellation until a late insert arrives.
  Every claim gets an internal id so a disconnect releases only that activation. A single update applies retries,
  timeout and priority together. A timeout requires an active lease.
  A task token carries exactly one outcome; later outcomes of a job wait for its next activity.
- `CorrelationTable`: Zeebe publish semantics with a time to live buffer, at most one delivery per process, correlate,
  acknowledged deliveries with reject to re-route or re-buffer, message start uniqueness per correlation key, start
  subscription replacement on redeploy, signal targets and lease based redelivery. A signal key fixes the target list for retries.
  A publication operation id keeps the original message key and duplicate result after expiry. A retry routes no
  deliveries. A new operation can publish the same message id once the buffered message expires.
  Repeating subscriptions reserve the first buffered message for acknowledgment. History deletion returns
  `invalid-state` until `releaseStart` releases the key and reserves any waiting start.
- `aggregate` (grouped counts with an exact distinct count, a latest date and fixed time buckets): every search backend
  implements it exactly (PostgreSQL `GROUP BY`, OpenSearch paged composite buckets, never approximate cardinality).
- `jobEvent`: one row per job transition, written by the job table; the source of job statistics.
- `SearchBackend`: the pluggable search interface. Entity field schemas (`ENTITIES`) are the single source for every
  backend and list Camunda response fields in documented order (`toCamundaItem`).

Implementations: `./memory` (`createMemoryStore`, the reference), `./postgres` (`createPostgresStore`, the default
primary store and search backend) and `./opensearch` (`createOpenSearchBackend`, a search backend behind the PostgreSQL
primary). All three run the same contract suite (`test/contract.mjs`).

## PostgreSQL

`createPostgresStore({ connectionString | pool, connectTimeoutMs, schema, textLanguage, ranking, clock })` migrates its schema (default
`rice_flow`) under an advisory lock and keeps every table in it. Rows live in one `rf_entity` table (JSONB plus generated
text columns), including jobs. Messages, subscriptions, deliveries and start rows have their own tables. Correlation is serialized
per `(tenant, name, correlationKey)` with transaction-scoped advisory locks, job claims use `FOR UPDATE SKIP LOCKED`, and
keys come from a one-row counter on a separate connection pool.

A pool the store opens waits at most `connectTimeoutMs` (default 30,000) for a connection, also while all of them are in use,
and the server ends a transaction that does nothing for 60 seconds. `idle_in_transaction_session_timeout` in the connection
string changes that limit. Statements have no limit, because a migration may take long. A pool you pass in keeps its own settings.

A claim writes all selected jobs together. Their leases start at the same store clock reading after selection.
Instance filters use the stored instance key where available. A combined index supports equality followed by numeric
key order. Definition writers lock each id and tenant group before writing, read its highest version from the version
index and update only flags that changed.

Search extensions, each proven used by `test/postgres.test.mjs` (EXPLAIN plans on a disposable server):

| Extension | License | Use |
| --- | --- | --- |
| built-in text search | PostgreSQL | `search_tsv` (simple) and `search_tsv_lang` (stemming, `textLanguage`, default `english`) with GIN indexes; `match`, `prefix` |
| unaccent | PostgreSQL | `rf_fold` folds every stored text column and query |
| pg_trgm | PostgreSQL | `substring` through a trigram GIN index; similarity scoring for `rank` in fuzzy and substring modes |
| fuzzystrmatch | PostgreSQL | `fuzzy` (Levenshtein, OpenSearch AUTO edit budget) and `phonetic` (Soundex codes in an indexed array) |
| btree_gin | PostgreSQL | the entity column shares each GIN index with the text columns |
| rum | PostgreSQL License | optional, enabled when present: `rank` reads by distance through the RUM index, keeps ties at the page boundary and orders by distance and key |
| pg_search (ParadeDB) | AGPL-3.0 | optional, enabled when present: `rank` uses BM25. Not bundled |

ParadeDB `pg_search` is AGPL-3.0. Distributing it with this Apache-2.0 package or its image would put the combined work
under AGPL terms, so the store never bundles it: the migrations enable it only when an operator has installed it, and the
test suite proves the BM25 path against the upstream ParadeDB image without redistributing it.

`postgres/Dockerfile` builds the server image the tests use: the official PostgreSQL 17 image plus `postgresql-17-rum`
from the PGDG repository, with an init script that creates the extensions in `template1` (rum is not a trusted
extension). The backend suites (`npm run test:store-backends` at the root; `test/postgres.test.mjs`, `test/opensearch.test.mjs`)
start uniquely named containers (`test/support/containers.mjs`), fail when no Docker engine is reachable, and remove the
containers on exit. They are separate from `npm test`, so a gate on a workstation never starts containers; run them for
every change to this package. `RICE_FLOW_DOCKER_SSH` runs the containers on another host over ssh with
`RICE_FLOW_DOCKER_BIND` as the published address, `RICE_FLOW_DOCKER_CONTEXT` selects the Docker context, and
`RICE_FLOW_TEST_PG_URL` and `RICE_FLOW_TEST_OPENSEARCH_URL` reuse existing servers.

## OpenSearch

`createPostgresStore({ ..., search: createOpenSearchBackend({ node, indexPrefix }) })` keeps PostgreSQL as the system of
record and serves `search`, `query` and `rank` from OpenSearch (`get` stays on PostgreSQL). Every row change writes an
outbox row in the same transaction; `syncSearch` drains the outbox in id order and indexes each document with its newest
outbox id as an external version, so a slower concurrent drain never overwrites a newer document. `searchSync: 'immediate'`
(default) tries to index and refresh after each write transaction. PostgreSQL records a pending refresh in `rf_meta`
when it removes indexed rows. Only a refresh without a failed shard clears that record. The next drain retries a
failed refresh even without new rows or after a restart. With `'manual'` the caller controls indexing and refresh.

On HTTP 413 the backend halves the batch in order. A document still too large on its own stays pending, like an
individual refusal in a complete bulk reply. The drain processes later rows, reports the failure and leaves retry
to the next drain. An incomplete reply, timeout or cancellation leaves the unconfirmed batch pending.

`createOpenSearchBackend` accepts `requestTimeoutMs` (default 30,000) for each request including the response body,
and an optional `signal` to cancel requests. The unified server accepts the same timeout in `search.requestTimeoutMs`.
Pass an abort signal to `syncSearch(signal)` to cancel one drain. Stopping the server pump cancels its active drain.

XML, resource content, full variable values and job tokens stay in the stored row only. OpenSearch ignores keyword
values longer than 8191 characters to stay within the UTF-8 term limit. Those values remain in the row but cannot
participate in keyword filters, sorting or grouping. Opening the backend updates existing mappings in place.
Existing documents retain their old terms until rewritten or reindexed.

The adapter speaks the REST API with `fetch` (no client dependency). One index per entity with strict mappings: keys as
`long` with a keyword copy, strings as `keyword` (code point order), variable values with a numeric copy. Text search reads
per-field words, folded text and Soundex codes the adapter derives in TypeScript with the same functions as the reference,
within the keyword limit. `language: 'english'` uses an analyzed field with the English stemmer. Cross-entity
filters run as two phases (a composite aggregation of join values, then a terms filter, capped at 65536 values), and
keyset paging compiles to range clauses because `search_after` cannot express null sort values. Tested against
`opensearchproject/opensearch:2.19.8` (Apache-2.0) in a disposable container (`test/opensearch.test.mjs`).

## Camunda search semantics

`camunda.ts` compiles `filter`, `sort` and `page` to one normalized query (`query.ts`). Exact values and the advanced
operators `$eq`, `$neq`, `$exists`, `$in`, `$notIn`, `$like` (`*`, `?`, backslash escape), `$gt`, `$gte`, `$lt` and
`$lte`, plus `$or`. Missing values never satisfy positive conditions and always satisfy `$neq` and `$notIn`. Strings
compare by code point and numeric keys by number. Every sort ends with the entity key ascending. Nulls sort last.
Dates compare by instant. Filters, sort keys, cursors, groups and distinct counts discard digits beyond milliseconds.
Date groups and latest dates use UTC with three fractional digits, for example `2026-01-01T00:00:00.123Z`.
Rows keep the original spelling.
A date in a filter or cursor is a day of the calendar, a time and an offset (`Z` or, for example, `+02:00`); others are
refused. A row may hold a date without an offset, because a process model can supply one, for example as a due date.
Cursors are the standard Base64 of the JSON sort values. Where the documentation is silent these choices live in that one
module and follow the golden fixtures recorded against Camunda 8.10 (ADR 0001 byte-level ruling).

An empty `$or` is no condition, as in Camunda. An empty `$in` matches nothing. An empty `$notIn` excludes nothing. Fields combine by AND. An empty filter
matches every row. The filter has no `$and` operator.
A substring that becomes empty after normalization matches nothing in search and ranking. Punctuation stays literal.

## Sources

Provenance: Camunda 8 response shapes (field names and order, filter and sort fields, enum values, the cursor format)
come from the public documentation and, by owner decision, the type definitions of the Apache-2.0
`@camunda8/orchestration-cluster-api` 10.3.0 (https://github.com/camunda/orchestration-cluster-api-js); see NOTICE. Every
shape is confirmed against the responses recorded from a real Camunda 8.10 run (`packages/api/test/fixtures/camunda-8.10`).

- Camunda 8 Orchestration Cluster REST API, data fetching and advanced search filters:
  https://docs.camunda.io/docs/apis-tools/orchestration-cluster-api-rest/orchestration-cluster-api-rest-data-fetching/
- Camunda 8 messages (publication, correlation, time to live, message start uniqueness):
  https://docs.camunda.io/docs/components/concepts/messages/
- Camunda 8 job workers (activation, timeouts, retries, back-off, BPMN errors):
  https://docs.camunda.io/docs/components/concepts/job-workers/
- PostgreSQL `SELECT ... FOR UPDATE SKIP LOCKED`: https://www.postgresql.org/docs/current/sql-select.html#SQL-FOR-UPDATE-SHARE
- OpenSearch REST API, bulk external versioning, composite aggregations: https://docs.opensearch.org/latest/api-reference/ ,
  https://docs.opensearch.org/latest/api-reference/document-apis/bulk/ ,
  https://docs.opensearch.org/latest/aggregations/bucket/composite/
- RUM: https://github.com/postgrespro/rum ; ParadeDB pg_search (AGPL-3.0): https://github.com/paradedb/paradedb
- PostgreSQL text search, pg_trgm, unaccent, fuzzystrmatch, btree_gin: https://www.postgresql.org/docs/current/textsearch.html ,
  https://www.postgresql.org/docs/current/pgtrgm.html , https://www.postgresql.org/docs/current/unaccent.html ,
  https://www.postgresql.org/docs/current/fuzzystrmatch.html , https://www.postgresql.org/docs/current/btree-gin.html
