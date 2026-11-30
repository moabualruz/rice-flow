# @moabualruz/rice-flow-model

Neutral canonical workflow and decision model shared by the rice-flow engines and the authoring editors. Portable by
construction: no Node built-ins, DOM, React Native, Effect or runtime schema compilation, so the same module runs in
servers, worker activities, the Temporal workflow sandbox, web and Hermes.

## Entry points

- `.` (also `./model`): `validateWorkflowModel`, `validateDecisionModel` (return `{ status: 'valid', model }` or
  `{ status: 'invalid', diagnostics }` with stable `ModelDiagnostic` codes, paths and node, edge, decision and rule
  ids), `checkBaseRevision`, `isoDurationSeconds`, `evaluatorRole`, `isActivatableEvaluator`, the generated constants
  `MODEL_PROFILE`, `MODEL_BOUNDS`, `MODEL_ROUTES`, `MODEL_EVALUATORS`, `MODEL_STABLE_ID`, `MODEL_SCHEMAS`, the model types
  (`WorkflowModel`, `WorkflowNode`, `WorkflowEdge`, `TypedBinding`, `DecisionModel`, `DecisionTable`, `InputDeclaration`,
  `LiteralValue` and the rest) and the exact value helpers `canonicalJson`, `sha256Hex`, `sha256BytesHex`, `isInstant`,
  `isLocalDate`, `isIanaZone`, `parseInstant` and the money conversions (root entry only).
- `.` also holds the authoring artifact: `AuthoringArtifact` (workflow `presentation`, decision `decisionPresentation`
  and the imported `sources`), its parts and `validateAuthoringArtifact`, with `AUTHORING_BOUNDS`. It is editor state
  stored beside a model and never changes the semantic hash. Servers that store drafts and the rice-ui editors validate
  the same shape; the editors add the checks that need the model (known ids, byte sizes, zoom range).
- `./profile`: the frozen profile document this build was generated from (`boundedProfile`, `modelProfile`) with
  lookups (`findConstruct`, `isConstructSupported`, `constructsOf`, `findBound`, `boundValue`), plus everything in
  `./profile-format`.
- `./profile-format`: profile document types, `checkProfileConsistency(doc, conventions?)`, `ProfileConventions` and
  `defaultProfileConventions`. It loads no profile document.

## Profiles

`schema/model/*.schema.json` owns the model shape. The profile (default `profile/rice-flow-bounded-v1.json`) owns the
profile identity, supported and excluded constructs, routes and every numeric bound. `tools/generate.mjs` resolves the
schema directives against the profile and writes the standalone validators, types, bounds and the profile document
module to `generated/`; `npm run check -w @moabualruz/rice-flow-model` fails on drift.

A product with its own profile generates against it from a rice-flow checkout (the generator reads `src/` and needs
the development dependencies; the published package carries the generated output of the default profile):

```
node tools/generate.mjs --profile <profile.json> --conventions <conventions.json> [--out <dir>]
```

`conventions.json` names the profile family: `{ "format": "...", "owner": "<RegExp source>", "origins": [...] }`.
`test/fixtures/airfvr-bounded-v1.json` with `airfvr-conventions.json` is the worked example.

### Standard profile

`profile/rice-flow-standard-v1.json` (export `./profile/rice-flow-standard-v1.json`) is the profile of the standards
engine family in ADR 0001: full BPMN 2.0.2, full DMN 1.5 with complete FEEL, and Camunda 7 and 8 ingest, with the
continue-as-new, multi-instance, subscription, payload and FEEL limits those packages enforce, each held under the
pinned Temporal server limits by an invariant. It uses the same format and `checkProfileConsistency`, and it is a
document only: it is not generated into `generated/` and does not change the `./profile` view, which stays the bounded
profile. Adding a top level file to `generated/` would change the owned decision evaluator digest, which hashes every
`generated/*.js`.

The root guard `scripts/coexistence.mjs` (gate G8) pins the bounded profile, schema ids, identity strings, Temporal
patch ids and handler names, release format, manifests, the owned evaluator digest and the bytes of the bounded
sources against `scripts/coexistence/bounded-identity.json`. `scripts/portability.mjs` checks the runtime import
closure of every package that declares `"riceFlow": { "portable": { "entries": [...], "allowedModules": [...] } }`; the
portable standards packages (`feel`, `dmn`, `bpmn`, `bpmn-runtime`, `bpmn-temporal`) must declare it.
