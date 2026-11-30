# @moabualruz/rice-flow-bpmn

The compiled BPMN 2.0 intermediate representation, schema id `rice-flow.bpmn-ir/1` (plan contract C3 in
[the plan](../../docs/plans/full-bpmn-dmn-camunda-plan.md), decision in
[ADR 0001](../../docs/adr/0001-full-bpmn-dmn-and-camunda-compatible-api-on-temporal.md) section 3).

XML never reaches a workflow. Deployment parses BPMN (`rice-flow-interchange`), converts Camunda extensions
(`rice-flow-camunda`), and compiles to this IR; the token engine (`rice-flow-bpmn-runtime`) interprets it inside Temporal.

## Contents

- `src/ir.ts`: every IR type (`BpmnIr`, `IrElement`, `IrFlow`, `IrScope`, `IrEventDefinition`, `JobBinding`,
  `UserTaskBinding`, `DecisionBinding`, `FeelScript`, `IoMapping`, `LoopSpec`, `IrDiagnostic` and the rest) and the
  canonical form rules every producer follows.
- `schema/bpmn-ir.schema.json`: the JSON Schema (draft 07), exported as `@moabualruz/rice-flow-bpmn/schema/bpmn-ir.schema.json`.
- `generated/ir-validator.js`: the ajv standalone validator generated from the schema (committed; `npm run check`
  fails on drift).
- `sealIr`, `computeIrHash`: the canonical hash, SHA-256 over sorted-key canonical JSON without `sha256`, using the
  model package's portable `canonicalJson` and `sha256Hex`.
- `validateIr`: schema, canonical ordering, id uniqueness, every cross reference, scope consistency and the hash, each
  with a stable `ir.*` code.
- `src/feel-contract.ts`: the C1 FEEL types the IR uses (`FeelProgram`, `EvaluatorIdentity`, `FeelCompiler`), declared
  structurally until `rice-flow-feel` lands, then re-exported from it.

The package is portable (no Node built-ins or host globals; `riceFlow.portable` in `package.json`, checked by the root
`scripts/portability.mjs` guard), so the workflow sandbox can
validate an IR it loads.

## Identity

`rice-flow.bpmn-ir/1` and the hash rule are identity: stored process definitions are keyed by the IR hash. The test
`the hash is stable across runs, key order and resealing` pins the sample IR hash; changing it is an identity change
recorded in the change description.

## Sources

- OMG BPMN 2.0.2 (formal/13-12-09): https://www.omg.org/spec/BPMN/2.0.2 (element and event definition semantics).
- bpmn-moddle (MIT), the BPMN 2.0 metamodel the compiler reads: https://github.com/bpmn-io/bpmn-moddle
- Ajv standalone validation code: https://ajv.js.org/standalone.html
- Camunda 8 BPMN coverage and `zeebe:*` extension semantics (binding `versionTag`, user task fields, ad hoc
  subprocess active elements), read from the public documentation only: https://docs.camunda.io/docs/components/modeler/bpmn/bpmn-coverage/
