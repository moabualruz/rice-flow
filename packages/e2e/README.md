# @moabualruz/rice-flow-e2e

End-to-end compatibility harness for plan unit U19 (gates G5 and G6 in
[the plan](../../docs/plans/full-bpmn-dmn-camunda-plan.md)). It runs real BPMN, DMN, Camunda 7 and Camunda 8 models
through the unified server on a real Temporal dev server and PostgreSQL, and OpenSearch for the second search backend.
It is private and never published.

## Run

```
npm run build
npm run e2e                                  # every scenario on both search backends
npm run e2e -- --backend postgres --only c8  # one backend, scenarios whose id is c8 or starts with c8.
npm run e2e -- --self-check                  # also run the G6 scenarios straight against the Temporal dev server
npm run e2e -- --list                        # the planned scenario runs
```

Each comma-separated part of `--only` must match a scenario id or a prefix ending at a dot boundary. An empty or
unmatched part exits 2 before setup, including with `--list`.

Each run gets a unique id (`rice-flow-e2e-<time>-<random>`). Its containers and network carry that name and the label
`rice-flow.e2e.run=<id>`, publish only on `127.0.0.1`, and are removed at the end (`--keep` leaves them). Cleanup filters
containers by label and removes the run network by name. It tries both removals even if one fails. Resources already
gone count as removed. Other cleanup errors name the run and turn a pass into exit 2. A failed or blocked scenario
keeps exit 1. The Docker context is `desktop-linux` unless
`RICE_FLOW_E2E_DOCKER_CONTEXT` names another one. Reports go to `packages/e2e/reports/<id>.{json,md}`; the process exits 1
when any scenario does not pass. A blocked scenario (no server yet) counts as not passing.

`npm run gate` runs only the harness unit tests (`test/harness.test.ts`, no Docker). Once U11, U12, U15 and U16 land, the
gate calls this harness for G5 and G6.

## Server launch contract

The harness finds the server in this order:

1. `RICE_FLOW_E2E_HTTP_URL`, `RICE_FLOW_E2E_GRPC_ADDRESS`, `RICE_FLOW_E2E_ADMIN_KEY` and `RICE_FLOW_E2E_READER_KEY` name
   a server started elsewhere. `RICE_FLOW_E2E_SEARCH_BACKEND` says which backend it runs; the default is `postgres`.
2. `@moabualruz/rice-flow-api` exports `startUnifiedServer` (U16, `packages/api/src/serve.ts`). The harness maps its
   `UnifiedServerOptions` (`src/server.ts`) onto that config: API keys as sha256 digests with their principals, the
   Temporal HTTP and gRPC upstreams, and listen ports (0 means ephemeral, on `0.0.0.0` so the CLI and UI containers reach
   it through `host.docker.internal`). It passes `store`, `search` (`postgres`, or `opensearch` with a URL) and
   `workers: true` alongside for the `/v2` wiring (U15, U12), and normalizes the result to `httpUrl` and `grpcAddress`.
   The harness starts it once per search backend.

Otherwise every scenario reports `blocked` with the reason.

## Scenarios

| Group | Gate | What runs |
| --- | --- | --- |
| `c8.*` | G5 | The Apache-2.0 Camunda 8 client `@camunda8/orchestration-cluster-api` 10.3.0 (the SDK line for Camunda 8.10), with strict request and response validation: topology, deployment, jobs (direct and job worker), incidents, BPMN errors, message correlation (waiting, buffered, synchronous, message start), signal broadcast, user tasks, timers, gateways, call activity, decision evaluation, business rule tasks, cancellation, a Camunda 7 model and problem details |
| `search.*` | G5 | Paging (offset and cursor), sort, advanced filters and full-text `$like` over variables, user tasks and incidents, once per search backend (PostgreSQL and OpenSearch) |
| `golden.*` | G5 | Byte-level replay of the Camunda 8.10 golden fixtures, once per search backend |
| `temporal.*` | G6 | Temporal SDK client and worker, Temporal CLI, Temporal UI, every `/api/v1` proto HTTP binding, auth refusals, and a `/v2` instance seen as workflow `pi-<key>` |

Each scenario names the plan units it needs (`Needs` column of the report). Models are owned fixtures in
`fixtures/models` (Apache-2.0, written for this harness).

### Golden fixtures (byte-level compatibility)

The owner ruled byte-level Camunda 8 compatibility (ADR 0001). The U15 and U16 recorder writes one JSON file per scenario
to `packages/api/test/golden/camunda/` (`RICE_FLOW_E2E_GOLDEN_DIR` overrides it) in the format `rice-flow-golden-exchange/1`
(`src/golden.ts`): ordered exchanges, each with the request, the recorded status, the headers to compare and the exact
body text. Values that differ per run are `{{name}}` placeholders bound by a capture (an RFC 6901 pointer into our response
and a pattern: `key`, `dateTime`, `uuid` or `any`); everything else is compared byte for byte, and later requests reuse
captured values. `settleMs` retries an eventually consistent exchange. With no fixtures recorded, `golden.fixtures` fails.

### Self-check

`--self-check` runs the SDK, CLI, UI and route scenarios directly against the Temporal dev server. They pass there, which
proves the scenarios, the route inventory and the route-miss classifier on upstream Temporal; a failure through the gateway
is then a gateway difference.

## Pins and sources

All accessed 2026-11-30.

- Images: `temporalio/temporal:1.10.0` (dev server and CLI), `temporalio/ui:2.56.1`, `postgres:15.20-alpine`,
  `opensearchproject/opensearch:2.19.7` (`src/config.ts`).
- Temporal HTTP route inventory: `fixtures/temporal/http-routes.json`, method, path and operationId of the 228 bindings in
  `openapi/openapiv2.json` of temporalio/api v1.64.3 (commit `7a01ad04a0220c824dca78b24896336aeb84622a`, file sha256
  `badd333f...4238a`, MIT): https://github.com/temporalio/api/blob/7a01ad04a0220c824dca78b24896336aeb84622a/openapi/openapiv2.json .
  The 114 `/api/v1` bindings are probed; the 114 unprefixed twins reach the same RPCs and are outside the gateway surface.
- Camunda 8 client (Apache-2.0): https://github.com/camunda/orchestration-cluster-api-js ; npm
  https://www.npmjs.com/package/@camunda8/orchestration-cluster-api (10.x targets Camunda 8.10).
- Camunda 8 REST advanced search filters (`$like`, `$in`, cursor paging):
  https://docs.camunda.io/docs/apis-tools/orchestration-cluster-api-rest/orchestration-cluster-api-rest-overview/
- Temporal TypeScript SDK 1.24.0 (the repository pin), CLI dev server and UI: https://github.com/temporalio/sdk-typescript ,
  https://github.com/temporalio/cli , https://github.com/temporalio/ui
- OpenSearch single-node with the security plugin disabled:
  https://docs.opensearch.org/latest/install-and-configure/install-opensearch/docker/
