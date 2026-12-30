# rice-flow

Shared workflow and decision engines for the Rice product family: one neutral canonical model, a deterministic
workflow interpreter on the official Temporal TypeScript SDK and an owned bounded decision table evaluator. The
authoring editors (in rice-ui) depend on the model package only; servers and workers add the engines.

| Package | Purpose |
| --- | --- |
| [`@moabualruz/rice-flow-model`](packages/model) | Canonical workflow and decision model: JSON Schemas, the bounded profile format, generated portable validators, bounds and exact value helpers. No platform imports. |
| [`@moabualruz/rice-flow-decision-engine`](packages/decision-engine) | Bounded decision table evaluator (UNIQUE and FIRST, typed values, acyclic decision dependencies) in killable worker threads, DMN 1.5 XML import and export, editor diagnostics. |
| [`@moabualruz/rice-flow-workflow-engine`](packages/workflow-engine) | Bounded workflow interpreter and Temporal workflow functions, history archive, worker upgrade checks and durable messaging. |
| [`@moabualruz/rice-flow-regex`](packages/regex) | Regular expressions for FEEL and JUEL in linear time, with a step limit. |
| [`@moabualruz/rice-flow-feel`](packages/feel) | Complete FEEL (DMN 1.5) with decimal numbers, limits and an injected clock. |
| [`@moabualruz/rice-flow-juel`](packages/juel) | JUEL as Camunda 7 models use it, and its exact translation to FEEL. |
| [`@moabualruz/rice-flow-xpath`](packages/xpath) | XPath expressions for BPMN. |
| [`@moabualruz/rice-flow-interchange`](packages/interchange) | Read and write DMN 1.3 to 1.5 and BPMN 2.0 XML. |
| [`@moabualruz/rice-flow-dmn`](packages/dmn) | Full DMN 1.5 evaluator. |
| [`@moabualruz/rice-flow-bpmn`](packages/bpmn) | The compiled form of a BPMN 2.0 process and its compiler. |
| [`@moabualruz/rice-flow-bpmn-runtime`](packages/bpmn-runtime) | Deterministic BPMN token engine: state and event in, state and commands out. |
| [`@moabualruz/rice-flow-bpmn-temporal`](packages/bpmn-temporal) | The BPMN engine as Temporal workflows. |
| [`@moabualruz/rice-flow-camunda`](packages/camunda) | Import of Camunda 7 and 8 models, and export back. |
| [`@moabualruz/rice-flow-store`](packages/store) | Search and projection store: memory, PostgreSQL, OpenSearch. |
| [`@moabualruz/rice-flow-runtime-services`](packages/runtime-services) | Jobs, messages, signals and deployments of the BPMN engine on Temporal. |
| [`@moabualruz/rice-flow-api`](packages/api) | One gateway: Camunda-compatible REST, Temporal HTTP and gRPC, one login and one OpenAPI document. |

The first three are the bounded engines; the others are the standards engines. Dependency direction: model has no runtime dependencies; decision-engine depends on model and `fast-xml-parser`;
workflow-engine depends on model, decision-engine and `@temporalio/workflow`. `node scripts/publish.mjs list` prints all
packages in the order of their dependencies.

## Using the packages

Node 24, ES modules only. Pin exact versions and take all packages from one release: they pin each other exactly. What a
release contains and what to watch for is in [CHANGELOG.md](CHANGELOG.md). Which package to start from:

- a decision table in your own editor: `model` and `decision-engine`;
- a DMN file: `interchange` (`parseDmn`) and `dmn` (`createDmnEvaluator`);
- a BPMN file without Temporal: `interchange` (`parseBpmn`), `bpmn` (`compileBpmn`) and `bpmn-runtime` (`step`);
- a BPMN server on Temporal: `api` with `runtime-services` and `store`.

`scripts/consumer-check.fixture.mjs` is a small complete example of the second and third.

## Profiles

Every bound and supported construct comes from one profile document. The default is the neutral
`rice-flow-bounded-v1` reference profile. A product generates the model package against its own profile and naming
conventions; see [the model README](packages/model/README.md).

## Development

Node 24 and npm 11 (`mise use node@24`).

```
git config core.hooksPath .githooks   # once per clone: dash check on commit, full gate on push
npm ci
npm run gate                          # dash check, build, typecheck, Biome, private-endpoint guard, all tests
```

## Packing and publishing

No manifest names a registry. `npm run pack -- <package|all> <dir>` packs one built package, or all with a `pack-report.json`,
and prints its sha256 and npm integrity, which a consumer that vendors the tarball records beside it (rice-ui vendors
the model tarball this way). An authorized publish goes only to the private npm-hosted repository the operator names:
`RICE_FLOW_PUBLISH=1 RICE_FLOW_PUBLISH_REGISTRY=<private npm-hosted registry> node scripts/publish.mjs publish <package>`.
The wrapper pins the registry and the `@moabualruz` scope mapping; each package refuses a publish it did not start
(`prepublishOnly`). Credentials stay in the operator environment.

A version on the registry never changes. `npm run check:consumer` installs the packed packages in a new project outside the
workspace, refuses an import that a manifest does not declare, loads every entry point and runs one small FEEL, DMN and BPMN model. With `-- --published <package,...>` it takes the
named packages from the registry, which is the check to run before a release that keeps some versions, and after it for all.
Give `--published` at least one name. An empty name anywhere in the list stops the check before packing with exit code 2.

`npm run build` generates the model artifacts and compiles the packages in dependency order. Origin and renames:
[docs/ORIGIN.md](docs/ORIGIN.md). License: Apache-2.0 ([LICENSE](LICENSE), [NOTICE](NOTICE)).
