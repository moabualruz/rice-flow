# AGENTS.md - rice-flow

## Purpose

rice-flow holds the reusable workflow and decision engines and their neutral canonical model. rice-ui stays UI only:
its authoring editors depend on `@moabualruz/rice-flow-model`. The code came from AirFVR (`docs/ORIGIN.md`); AirFVR
keeps its own copies and does not adopt this repository yet.

Packages are npm workspaces under `packages/` (scope `@moabualruz`, each `package.json` describes its package). Beyond
the three below they cover the standards engines (BPMN IR, runtime and Temporal adapter, DMN, FEEL, JUEL, XPath,
regex, interchange, the BPMN corpus and DMN TCK), Camunda ingest and export, the store, runtime services, the unified
API gateway and the end-to-end harness. Design: `docs/adr/`, `docs/plans/`; operations: `docs/runbooks/`.

Packages with their own rules:

- `packages/model` (`@moabualruz/rice-flow-model`): schemas in `schema/model`, the profile in `profile/`, the generator
  `tools/generate.mjs` and its outputs in `generated/` (committed; `npm run check -w @moabualruz/rice-flow-model` fails
  on drift). Source must stay portable: no Node built-ins, DOM, React Native or Effect imports, no host globals
  (`test/profile.test.mjs` enforces the import closure).
- `packages/decision-engine` (`@moabualruz/rice-flow-decision-engine`): the owned bounded-table evaluator, worker pool,
  DMN interchange and editor diagnostics. Its runtime closure is pinned (`test/compatibility.test.mjs` plus root
  `overrides`); a dependency bump updates both in the same change. Floken is a development-only differential oracle.
- `packages/workflow-engine` (`@moabualruz/rice-flow-workflow-engine`): Temporal SDK workflows and the bounded
  interpreter. `/workflows` and `/bounded-workflows` are deterministic bundle entries: official workflow APIs and
  type-only contracts only.

## Rules

- Neutral names only. No names of the owning products (AirFVR, CuraOS and the like) in code, schemas, ids or docs; a
  product profile lives in that product, or here only as a test fixture (`packages/model/test/fixtures`).
  `docs/ORIGIN.md` and `NOTICE` record the origin. Standards and compatibility targets (BPMN, DMN, Camunda, Temporal)
  are named as such.
- Changing an identity string (schema id, profile id, evaluator id, release format, Temporal patch id) changes stored
  hashes or replay compatibility. Record it in the change description and in `docs/ORIGIN.md` while pre-release.
- No em or en dashes anywhere (`scripts/check-no-dashes.sh`, vendored from agent-dry: `rice-agent vendor --check .`).
- No Python. Tooling is Node (ES modules) or Bash.
- No private endpoints, hostnames, vault paths or home paths (`scripts/check-private-endpoints.mjs`).
- Pin exact versions for runtime dependencies; the lockfile resolves from `registry.npmjs.org` (`.npmrc`).
- Start work in a `wt` worktree on a branch from fast-forwarded `main` and land it through a pull request.

## Commands

- `npm ci`, then `npm run gate` (the merge gate, `scripts/gate.mjs`): dash check, build, typecheck, Biome,
  private-endpoint guard, tests, then the Temporal dev server suite (`npm run test:temporal`).
- `npm run build`: generate the model artifacts, then compile every package in the dependency order the root
  `package.json` `build` script lists.
- CI (`.github/workflows/ci.yml`) runs on every pull request and push to `main`: `gate` is `npm run gate`, `stores` is
  `npm run test:store-backends` (PostgreSQL and OpenSearch in containers), which the gate leaves out because it needs Docker,
  and `consumer` is `npm run check:consumer` (the packed packages in a project of their own). Not in CI, run them by hand when you touch
  their subject: `test:corpus`, `test:temporal:long`, the DMN TCK gate and `npm run e2e`.
- Decision conformance tooling: `packages/decision-engine/test/tck` (`run-gate.mjs`, `mutation-check.mjs`,
  `vendor-corpus.mjs --verify`).

Enable hooks once per clone: `git config core.hooksPath .githooks` (pre-commit dash check, pre-push gate).
The pre-push hook first refuses uncommitted changes, staged, unstaged or untracked (ignored paths excepted;
`scripts/clean-tree.mjs`), because the gate tests the working tree and must test exactly what is pushed.
