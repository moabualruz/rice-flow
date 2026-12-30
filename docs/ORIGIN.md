# Origin of this repository

rice-flow was created from the AirFVR repository by copying files at one commit (no history import), then
integrating them into npm workspaces and renaming product-specific identifiers to neutral ones. AirFVR is owned
by the same author; the code is redistributed here under the Apache License 2.0 (see `LICENSE` and `NOTICE`).
AirFVR keeps its own copies and does not depend on rice-flow yet.

| Item | Value |
| --- | --- |
| Source repository | AirFVR (private) |
| Source commit | `614596717747811398598899a109c3729a7f6c37` |
| Copied on | 2026-11-28 |
| Method | `git archive <commit> -- <paths>`, extracted into this layout |

## Where the files came from

| Here | AirFVR path at the source commit |
| --- | --- |
| `packages/model/schema/model/*.schema.json` | `packages/contracts/schema/model/` |
| `packages/model/tools/generate.mjs` | `packages/contracts/tools/generate.mjs` |
| `packages/model/src/model/index.ts` | `packages/contracts/src/model/index.ts` |
| `packages/model/src/shared/{canonical,money,sha256,time}.ts` | `packages/contracts/src/shared/` (operation-id left behind: API concern) |
| `packages/model/src/index.ts` | `packages/contracts/src/index.ts` (model and value helpers only) |
| `packages/model/src/profile-format.ts`, `src/profile.ts` | `packages/models/src/profile.ts`, split into the pure format and the generated document view |
| `packages/model/profile/rice-flow-bounded-v1.json` | derived from `packages/models/profile/airfvr-bounded-v1.json` (see below) |
| `packages/model/test/fixtures/airfvr-bounded-v1.json` | `packages/models/profile/airfvr-bounded-v1.json`, byte-identical |
| `packages/model/test/fixtures/models.mjs` | the canonical model section of `tests/contracts/fixtures.mjs` |
| `packages/model/test/profile.test.mjs` | `packages/models/test/profile.test.mjs` |
| `packages/model/test/{profile-alignment,decision-outcome-rules,model-contracts,decision-model-forms}.test.mjs` | `packages/contracts/test/` |
| `packages/decision-engine/**` | `packages/decision-engine/**` |
| `packages/decision-engine/test/tck/**` | `tests/decision-tck/**` (without `run-receipts.mjs`) |
| `packages/decision-engine/test/tck/scenarios/scenario-{catalogue,fixtures}.ts` | `packages/server/src/domain/policy/` |
| `packages/workflow-engine/**` | `packages/workflow-engine/**` |
| `packages/workflow-engine/test/interpreter.test.mjs` | `tests/domain/workflow-interpreter-wave1.test.mjs` |

## Renames

| AirFVR | rice-flow |
| --- | --- |
| `@airfvr/contracts`, `@airfvr/contracts/model`, `@airfvr/models` | `@moabualruz/rice-flow-model` |
| `@airfvr/decision-engine` | `@moabualruz/rice-flow-decision-engine` (also the owned evaluator identity id) |
| `@airfvr/workflow-engine` | `@moabualruz/rice-flow-workflow-engine` |
| profile `airfvr-bounded-v1`, format `airfvr-model-profile` | `rice-flow-bounded-v1`, `rice-flow-model-profile` |
| schema ids `airfvr.workflow-model/1`, `airfvr.decision-model/1` | `rice-flow.workflow-model/1`, `rice-flow.decision-model/1` |
| `$id` and DMN namespaces under `https://airfvr.invalid/` | `https://rice-flow.invalid/` |
| schema directives `x-airfvr-bound`, `x-airfvr-profile` | `x-rice-flow-bound`, `x-rice-flow-profile` |
| release format `airfvr-bounded-release/1` | `rice-flow-bounded-release/1` |
| workflow markers and Temporal patch ids `airfvr-*`, `airfvr.workflow.*` | `rice-flow-*`, `rice-flow.workflow.*` |
| TCK provenance format `airfvr-tck-provenance` | `rice-flow-tck-provenance` (provenance digest re-pinned) |

Consequences for a future AirFVR adoption: models stored with the AirFVR schema ids, evaluator pin or profile id do
not validate against the neutral defaults, every canonical hash and evaluator implementation digest differs, and the
renamed Temporal patch ids do not replay histories recorded under the AirFVR ids. AirFVR adopts by generating with its
own profile (`tools/generate.mjs --profile ... --conventions ...`) and migrating stored ids, or by a planned cutover.

## Neutral profile

`profile/rice-flow-bounded-v1.json` is the AirFVR profile with: the neutral format, id, scope (`reference`) and status
text; every repository source turned into a `repository-snapshot` pinned to the source commit; bound and question
owners set to `consumer`; the origin `demo-bound chosen in PR01` renamed `profile-chosen`; schema hint paths moved to
`packages/model/schema/model/`; and the owned evaluator id renamed. Four text edits remove the product name: the
`BD-dmn-wrapper` anchor drops its leading product name; two bound rationales say "rice-flow does not enforce it" and
"the profile payload bounds"; the `oq.contracts-alignment` question names the origin profiles `origin-workflow-bounded`
and `origin-dmn15-bounded`. Constructs, bounds, values and invariants are otherwise unchanged. Source ids such as
`SP06-03`, the origin source paths and rationale text that cites origin roadmap ids are kept as opaque citations of
where each bound came from; replacing them with rice-flow sources is open work.

## Integration changes

- Timer start schedule ids escape `%` and `:` inside each part. Other ids and workflow replay stay unchanged.

- The profile format takes `ProfileConventions` (format name, owner id shape, bound origins), so a consumer profile
  keeps its own vocabulary; the AirFVR profile checks and generates unchanged through its conventions fixture.
- The generator matches schema hints by their `schema/model/<file>` suffix, takes `--conventions` and `--out`, and
  writes the profile document as `generated/profile-document.js`, so the profile view needs no JSON import.
- The workflow interpreter refuses a `live` execution unless the profile scope is `live` (was: refuse when `demo`).
- Transitive runtime packages of the decision engine are pinned with `overrides` to the reviewed closure.
- 2026-12-25: `decision-engine` 0.1.1 and `workflow-engine` 0.1.1 change their dependency lists: `fast-xml-parser` 5.12.1 against
  CVE-2026-141469, and the imports that were not declared. Profile, schemas, patch ids, evaluator digest and sources stay the same.
- 2026-12-30: `workflow-engine` 0.1.2 takes `decision-engine` 0.1.2. Nothing else in its dependency list changes.
- Tests that needed the AirFVR server, the Effect API schemas or a Temporal server were left behind; the API
  equivalence tests now compare the JSON Schemas with the portable value helpers.

## BPMN workflow patches

The patch `rice-flow.bpmn.migrated-jobs` carries the target element and process ids into the next run.
The patch `rice-flow.bpmn.queued-user-tasks` checks queued user task commands before applying them.
Histories without these markers replay with the earlier behavior.

## Evaluator identity change of 30 December 2026

The implementation digests of `decision-engine`, `feel`, `juel` and `regex` change together, once. Ids, versions of the
evaluators, profiles, schemas and Temporal patch ids stay the same. The release of 0.1.10 then raises the versions of `feel`,
`juel`, `regex` and `xpath` with their packages; the digests that contain such a version change with it.

- `decision-engine`: an evaluation that waits for a replacement worker gets an answer when that worker does not start.
- `decision-engine`: the start of the pool fails at once when a worker exits before it is ready. Before, it waited without end.
- `decision-engine`: a request that cannot be handed to a worker no longer leaves the next one waiting.
- `decision-engine`, `feel`, `regex`: a name that is unknown once is asked again. Time zone names share one entry across letter case.
- `feel`, `juel`: a context or map entry named `__proto__` stays in the JSON result.

What this means for stored data:

- Compiled FEEL and JUEL programs run as before. They are compared by evaluator id only and keep the digest they were compiled with.
- A bounded workflow bundle pins the full identity of `decision-engine`. With the new package a decision of a bundle that pins the
  old digest ends with `decision-record-pin`. Let its workflows end, or keep their workers on the old package, and release the
  bundle again with the new digest.
