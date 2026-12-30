# @moabualruz/rice-flow-api

The rice-flow unified API gateway (ADR 0001 section 10, plan contract C9). One HTTP port serves:

| Surface | Prefix | Error shape |
| --- | --- | --- |
| Camunda-compatible orchestration | `/v2` | RFC 9457 problem detail |
| Temporal HTTP API | `/api/v1` | `google.rpc.Status` JSON |
| rice-flow native | `/rice-flow/v1` | RFC 9457 problem detail |
| Composed OpenAPI 3.1 document | `/openapi.json` (public) | |

The Temporal gRPC services are served on a separate port with the same authenticator.

## Gateway core

- Request JSON must be valid UTF-8 without a leading byte order mark. Invalid bytes give the same HTTP 400 response
  as malformed JSON. Multipart headers, tenant ids, deployment resources read as text and Temporal namespace fields
  also require valid UTF-8.
- The shared JSON reader reports a number that loses precision with HTTP 400 and its path. Whole numbers must match
  the exact integer or the shortest or 17-digit decimal spelling of the parsed double, including in exponent notation.
  Fractions with up to 17 significant digits are accepted unless they underflow to zero.
- `createGateway({ auth, namespaces, modules })` builds the server. Each surface is a `GatewayModule` that contributes
  routes and an OpenAPI fragment; composition refuses duplicate paths, operation ids and component names.
- Auth: one `Authorization: Bearer <credential>` layer. A JWS is verified as an OIDC access token against the configured
  issuer, audience and key set, and its claims (`sub`, `roles`, `namespaces`, `tenants`, names configurable) map to a
  `Principal { subject, roles, namespaces, tenants }`. Any other credential is an API key, matched by sha256 digest. A
  request without a credential is refused unless the configuration names an explicit anonymous principal (development only).
- Roles are ordered `reader` < `writer` < `admin`. A route declares its minimum role and may add resource checks.
- Tenants map to Temporal namespaces (ADR 0001 owner default): `<default>` maps to the default namespace, others to an
  explicit entry or `<prefix><tenantId>`.
- Every response carries `x-rice-flow-gateway-version`.

## Camunda-compatible surface (`/v2`)

`camundaModule({ store, runtime })` serves the Camunda 8.10 Orchestration Cluster REST API. Owner ruling 2026-11-30
(ADR 0001): compatibility is byte-level (field names and order, error codes and texts, problem detail shapes, key
formats, pagination and search semantics, status codes), rebuilt clean-room from the public documentation. The Camunda
REST spec (`rest-api.yaml`, Camunda License 1.0) is never vendored, opened or generated from, and Camunda client code is
not read.

- **Reads** go to the projection store (`@moabualruz/rice-flow-store`): the 11 search endpoints and the documented
  single-entity GETs. `src/camunda/entities.ts` holds each resource's wire field order, sort enum and filter enums;
  `project` renders store rows in that order (absent values as `null`, decision instance process keys as `"-1"`).
  Timestamp filters take a day of the calendar, a time and an offset such as `Z` or `+02:00`. Others return HTTP 400.
- **Commands** call the `CamundaRuntime` port (`src/camunda/runtime.ts`), which the runtime services implement:
  deployments (multipart), process instance create and cancel, job activation, completion, failure, BPMN error and update,
  message publication and correlation, signal broadcast, user task assignment, unassignment, completion and update,
  incident resolution, process instance suspension, resumption, deletion, business id assignment and incident
  resolution, element variables, decision evaluation, the clock, and the definition XML reads. A refused command throws
  `CamundaRejection`; `reasons` holds the engine sentences so every implementation emits identical texts. Without a
  runtime, command endpoints answer 503. With `awaitCompletion`, the gateway waits up to `requestTimeout` milliseconds,
  across multiple timers if needed. Zero or absent means no deadline. A timeout returns 504 and leaves the instance running.
  A start reserves its definition before the workflow starts. History deletion returns `INVALID_STATE` while the instance
  still holds a message start key. Servers share one clock revision for starts, pins and resets.
- **Provenance of shapes:** request and response field names, order and texts come from the HTML docs prose and examples, the Apache-2.0 Camunda SDK types (`@camunda8/orchestration-cluster-api` 10.4.2, attributed in NOTICE; owner ruling 2026-12-01) and the golden recordings, which are the byte-level authority. The Camunda REST spec stays unused. Every optional request property and filter property the gateway binds is backed by a recording (`request-fields`, `request-fields-engine`, `search-filter-fields`), which also supplies the filter enum lists and the filter properties Camunda refuses.
- **Binding** (`src/camunda/body.ts`) reproduces the recorded request binding: strict properties, strict scalar types (no coercion), case-insensitive enums and the
  texts `Failed to read request`, `Request property [x] cannot be parsed` and the enum error that lists the allowed values.
  Validation errors carry the rejection code as the problem title (`INVALID_ARGUMENT`), binding errors the reason phrase
  (`Bad Request`); unknown paths and methods get the Spring texts Camunda answers with.
- Wait state and process definition variable name searches use `page.from` and `page.limit`. Both return HTTP 400
  for `page.after` or `page.before`. Wait states accept `elementInstanceKey`, `processInstanceKey` and `elementId`
  in ascending or descending order. The default is ascending `elementInstanceKey`.
- **Coverage** (`src/camunda/coverage.ts`, `src/camunda/inventory.json`): the documented inventory lists 244 endpoints
  (method, path, group, operation, URL). `tools/camunda-inventory.ts` rebuilds it from the rendered docs.camunda.io HTML pages
  only (sitemap, method badge, endpoint heading, page heading, breadcrumb), never from the site JavaScript bundles; last
  rebuilt 2026-12-01, `--check` fails on drift. Of the 102 in the orchestration groups U15
  owns, 53 are served and 49 are deferred, each with its reason (statistics, batch operations, U17 migration and
  modification, forms and generic resources, derived searches, cluster topology). Identity, administration, backup and
  `/cluster/v2` groups are outside U15. The inventory test fails on an in-scope endpoint that is neither served nor deferred.
- **Tenancy:** searches and GETs are limited to the principal's tenants (an empty list sees nothing); key-addressed
  commands pass a `TenantScope` to the runtime, which must refuse an entity outside it exactly as a missing one; XML reads
  check the definition row's tenant first; job activation long polls abort when the client disconnects.
- A disconnect releases only the caller's activation. Direct and batch updates apply all requested fields together
  per job. If a timeout is requested without an active lease, the whole update fails.
- Queued task commands check the task again as they run. A closed task returns `NOT_FOUND`. A claim with
  `allowOverride: false` on an assigned task returns `INVALID_STATE`.
- **Value rules the engine must produce** (recorded, not rendered by the API): `elementName` falls back to the element id;
  activated job variables come back sorted by name; create returns `variables: {}` unless awaiting completion; job and
  subscription rows use empty strings, not null, for absent texts; date sort cursors encode the ISO string. Instance
  operations: re-sending the same business id is refused with INVALID_STATE (the docs prose says no-op; the recording
  wins); deleting a finished instance twice succeeds both times; a suspended instance shows `state: SUSPENDED` with a
  `suspendedDate`.
- **Known differences (guarded list in `test/camunda-conformance.test.ts`):** three expression-evaluation steps differ only in FEEL warning and parser message wording, which comes from the owned FEEL engine (U01), not FEEL-Scala; the test fails if a listed step starts matching or anything else differs. Topology reports Temporal facts (host, cluster id, version) in Camunda's field order.
- **Known difference:** Camunda accepts any non-negative `page.limit`; the store serves at most 10000 rows per page, so a
  larger limit is clamped.

### Byte-level conformance harness

- `src/camunda/conformance/scenarios.ts` holds self-contained HTTP scenarios (31 today, 496 exchanges, including the U10/U12 scenarios for statistics, call hierarchy, forms, resources and definition deletion). The recorder
  `npx tsx tools/camunda-golden.ts record` starts a disposable, uniquely named `camunda/camunda:8.10.12` container
  (non-production use, H2 secondary storage, unprotected API) on the `desktop-linux` Docker context, records every
  response into `test/fixtures/camunda-8.10/<scenario>.json` and removes the container. Where the documentation is silent,
  these recordings are the reference.
- `test/camunda-conformance.test.ts` replays each scenario against the gateway and compares status, content type and body
  byte for byte after one normalization: keys become `<key:n>` numbered by first appearance (references must still line
  up), cursors are compared on their decoded content, and instants, epoch milliseconds and UUIDs become placeholders.
  Scenarios that need the engine are reported as blocked by name and never counted as passed; today 11 pass and 20 are
  blocked on the token engine on Temporal (U11) and the runtime services (U12).
- `test/camunda-projection.test.ts` loads every recorded GET and search item into a fresh store and requires the
  recorded bytes exactly, cursors included, with no normalization (13 cases).
- `test/camunda-commands.test.ts` drives every command endpoint with a fake runtime that returns the recorded data or
  rejection, and requires the recorded bytes exactly (23 cases).

## rice-flow native surface

`riceFlowModule(options)` serves `/rice-flow/v1`: `GET gateway`, `POST ir/validation` (validates a `rice-flow.bpmn-ir/1`
document with rice-flow-bpmn and returns its canonical sha256), `GET process-definitions/{processDefinitionKey}/ir`,
`POST conversions`, `POST migration-plans/validation` and `GET conformance`. The last four delegate to ports
(`IrSource`, `ModelConverter`, `MigrationPlanner`, `ConformanceSource`) that the deployment service, the Camunda converter,
the migration planner and the gate reports implement; an endpoint without its port answers 501 with a problem detail.

## Temporal surfaces

The Temporal part follows the pinned `temporalio/api` revision `v1.64.3` (`7a01ad04a0220c824dca78b24896336aeb84622a`, MIT),
vendored under `vendor/temporalio-api` with its license and per-file sha256 in `PIN.json`.

- **gRPC** (`createTemporalGrpcProxy`): every WorkflowService (123) and OperatorService (15) RPC plus
  `grpc.health.v1.Health/Check`, proxied as opaque bytes. Headers, trailers, status codes and `grpc-status-details-bin`
  pass through, so SDK typed errors work; deadlines and cancellation propagate; methods outside the inventory are
  `UNIMPLEMENTED`. Worker RPCs (polls and responses) exist only here, exactly as upstream.
- **HTTP** (`temporalHttpModule`): an authenticated reverse proxy to the Temporal frontend HTTP API. Only the `/api/v1`
  bindings of the pinned protos are routed (114 bindings over 106 RPCs); the bare `/namespaces/...` and `/cluster/...`
  twins and every other path are refused with a `google.rpc.Status` 404. Raw path and query are forwarded byte for byte.
- **Authorization** (`src/temporal/access.ts`): each RPC starts at the scope and access level the Temporal server itself
  assigns (`common/api/metadata.go` at `7b43b87af0c18090ca33faa344c68e0f3d47b960`, MIT, generated into
  `src/generated/temporal-server-access.ts`); ADR 0001 raises terminate, reset, batch, deletions, search attribute removal
  and remote clusters to admin, never lowering a level. Cluster reads (`GetSystemInfo`, `GetClusterInfo`,
  `ListNamespaces`, `GetSearchAttributes`) need only authentication. The namespace is read from the request message
  itself (the generated field number of its top-level `namespace`, not always field 1), never from the client-settable
  `temporal-namespace` header; for HTTP it is the `{namespace}` path parameter, or the body for `RegisterNamespace`. A
  request without a namespace reaches upstream (which refuses it) only for a principal with access to every namespace.
- **OpenAPI**: the `/api/v1` operations of the pinned `openapi/openapiv3.yaml` become `generated/temporal-openapi.json`,
  with `Temporal` component and `Temporal_` operation id prefixes. The YAML and `metadata.go` are pinned by sha256 but not
  vendored, because they contain em dashes, which this repository refuses; the generator replaces them with hyphens.
- `startUnifiedServer` starts the HTTP port and the gRPC port with one authenticator. `onError` gets what fails behind the
  requests; a worker that stopped does not start again, so a supervisor should restart the process then.

### Regenerating and bumping the pin

1. `npx tsx tools/temporal-proto-diff.ts --candidate <temporalio/api checkout>`; put its output in the change description.
2. Replace the vendored files and update `PIN.json` (tag, commit, URLs, sha256 of `openapiv3.yaml` and `metadata.go`).
3. `npm run generate:temporal -w @moabualruz/rice-flow-api -- --fetch` regenerates every table and the file hashes.
4. The package test fails until every RPC has an access level and the OpenAPI operations equal the proto bindings.

### Live verification

`npm run smoke:temporal -w @moabualruz/rice-flow-api -- --out report.json` needs Docker and the `temporal` CLI on PATH
(`mise exec temporal@1.10.1 -- ...` works) and fails, never skips, without them. It starts `temporalio/temporal:1.10.1`
`server start-dev` in a uniquely named container (removed at the end), then checks: HTTP parity of every `/api/v1` binding
(identical status and body through the gateway and direct), the CLI through the gRPC proxy (namespace, workflow start,
describe, signal, history, list, count, terminate refused for a writer and allowed for an admin, schedules, task queue,
search attributes, cluster health, no credential refused), and the TypeScript SDK client and worker (activity, query,
update, signal, visibility, and `WorkflowExecutionAlreadyStartedError` on a duplicate start). It is not part of
`npm run gate`, which stays hermetic with in-process fake upstreams.

Last run (2026-11-30, server 1.32.2): every check passed; 158 parity requests were identical; the server answers
`UNIMPLEMENTED` for 7 bindings it does not serve yet (deployment series and workflow rule reads, the time-skipping poll),
identically through the gateway.

## Sources

Accessed 2026-11-30.

- RFC 9457 problem details: https://www.rfc-editor.org/rfc/rfc9457
- grpc-gateway HTTP status mapping (`HTTPStatusFromCode`): https://github.com/grpc-ecosystem/grpc-gateway/blob/main/runtime/errors.go
- google.rpc.Status and codes: https://github.com/googleapis/googleapis/blob/master/google/rpc/code.proto
- jose (JWS verification and JWKS): https://github.com/panva/jose
- Camunda tenant ids: https://docs.camunda.io/docs/components/concepts/multi-tenancy/
- temporalio/api v1.64.3: https://github.com/temporalio/api/tree/7a01ad04a0220c824dca78b24896336aeb84622a
- Temporal server API metadata table: https://github.com/temporalio/temporal/blob/7b43b87af0c18090ca33faa344c68e0f3d47b960/common/api/metadata.go
- Temporal frontend HTTP API server: https://github.com/temporalio/temporal/blob/6d085822273f4336796e6959c73ab1d14a23eb77/service/frontend/http_api_server.go
- grpc-js generic clients and services: https://github.com/grpc/grpc-node/tree/master/packages/grpc-js
- Temporal CLI: https://docs.temporal.io/cli ; TypeScript SDK API keys: https://docs.temporal.io/develop/typescript/temporal-client
- Camunda 8.10 Orchestration Cluster REST API overview: https://docs.camunda.io/docs/apis-tools/orchestration-cluster-api-rest/orchestration-cluster-api-rest-overview/
- Camunda REST data fetching (search, sort, paging): https://docs.camunda.io/docs/apis-tools/orchestration-cluster-api-rest/orchestration-cluster-api-rest-data-fetching/
- Camunda REST authentication: https://docs.camunda.io/docs/apis-tools/orchestration-cluster-api-rest/orchestration-cluster-api-rest-authentication/
- Camunda REST endpoint reference pages (one per endpoint, listed in `src/camunda/inventory.json` under `docs`): https://docs.camunda.io/docs/apis-tools/orchestration-cluster-api-rest/specifications/orchestration-cluster-api/
- Camunda 8.10.12 container image (golden recordings, non-production): https://hub.docker.com/r/camunda/camunda
