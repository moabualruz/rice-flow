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
- `src/feel-contract.ts`: the C1 FEEL types the IR uses (`FeelProgram`, `EvaluatorIdentity`, `FeelCompiler`), type-only
  re-exports from `rice-flow-feel`.
- `compileBpmn` (`src/compiler/`): the compiler from a parsed bpmn-moddle `bpmn:Definitions` tree to one result per
  process (see below).

The package is portable (no Node built-ins or host globals; `riceFlow.portable` in `package.json`, checked by the root
`scripts/portability.mjs` guard), so the workflow sandbox can validate an IR it loads.

## Compiler

`compileBpmn(definitions, { feel, resourceSha256, format?, defaultExpressionLanguage? })` reads an already-parsed
bpmn-moddle tree structurally (it never imports bpmn-moddle, so it stays portable) and returns, per process in document
order, `{ bpmnProcessId, isExecutable, ir?, diagnostics }`. It is strict:

- Every expression must be FEEL and non-empty. The language is the expression's `language`, else the definitions'
  `expressionLanguage`, else `defaultExpressionLanguage`, else XPath (the BPMN 2.0.2 default), so an undeclared
  expression is refused unless the producer says it is FEEL (Camunda 8 does). FEEL is compiled through the injected C1
  `FeelCompiler`.
- Timer values are ISO 8601 date-time, duration or repeating interval literals (taken as literals whatever the declared
  language, since read as FEEL `PT5M` would be a variable reference), or else FEEL.
- Every flow element type is compiled, knowingly ignored (data object and data store references, resolved where used;
  lanes, diagram interchange, text annotations and groups are never read) or reported with `bpmn.element.unsupported`.
- A process with any error yields no IR; its diagnostics carry stable codes from `BPMN_COMPILE_CODES`, each classed as
  `expression`, `value` or `structure` (`compileCodeClass`). `isExecutable` is reported, not enforced: deployment
  filters on it.
- Model-embedded scripts become `script:<format>` jobs carrying the script in the `script` header (ADR 0001 section 11);
  nothing runs in-process. Camunda extension elements are not read here; the camunda package converts them.
- The compiled IR is sealed and checked with `validateIr`; a failure is a compiler defect reported as `bpmn.ir.invalid`.

Known gap: multi-instance behavior event definitions (`complexBehaviorDefinition`, `oneBehaviorEventRef`,
`noneBehaviorEventRef`) are refused with `bpmn.attribute.unsupported`.

Tests compile owned fixtures (`test/fixtures/all-elements.bpmn` covers every element kind, gateway, task type and event
definition) through a stand-in FEEL compiler built on the feelin parser (`test/support/feelin-compiler.mjs`) until
`rice-flow-feel` ships its compiler. IR hashes compiled with the stand-in are not pinned.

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
