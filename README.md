# rice-flow

Shared workflow and decision engines for the Rice product family: one neutral canonical model, a deterministic
workflow interpreter on the official Temporal TypeScript SDK and an owned bounded decision table evaluator. The
authoring editors (in rice-ui) depend on the model package only; servers and workers add the engines.

| Package | Purpose |
| --- | --- |
| [`@moabualruz/rice-flow-model`](packages/model) | Canonical workflow and decision model: JSON Schemas, the bounded profile format, generated portable validators, bounds and exact value helpers. No platform imports. |
| [`@moabualruz/rice-flow-decision-engine`](packages/decision-engine) | Bounded decision table evaluator (UNIQUE and FIRST, typed values, acyclic decision dependencies) in killable worker threads, DMN 1.5 XML import and export, editor diagnostics. |
| [`@moabualruz/rice-flow-workflow-engine`](packages/workflow-engine) | Bounded workflow interpreter and Temporal workflow functions, history archive, worker upgrade checks and durable messaging. |

Dependency direction: model has no runtime dependencies; decision-engine depends on model and `fast-xml-parser`;
workflow-engine depends on model, decision-engine and `@temporalio/workflow`.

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

No manifest names a registry. `npm run pack -- <model|decision-engine|workflow-engine> <dir>` packs one built package
and prints its sha256 and npm integrity, which a consumer that vendors the tarball records beside it (rice-ui vendors
the model tarball this way). An authorized publish goes only to the private npm-hosted repository the operator names:
`RICE_FLOW_PUBLISH=1 RICE_FLOW_PUBLISH_REGISTRY=<private npm-hosted registry> node scripts/publish.mjs publish <package>`.
The wrapper pins the registry and the `@moabualruz` scope mapping; each package refuses a publish it did not start
(`prepublishOnly`). Credentials stay in the operator environment.

`npm run build` generates the model artifacts and compiles the packages in dependency order. Origin and renames:
[docs/ORIGIN.md](docs/ORIGIN.md). License: Apache-2.0 ([LICENSE](LICENSE), [NOTICE](NOTICE)).
