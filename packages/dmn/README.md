# @moabualruz/rice-flow-dmn

The full DMN 1.5 evaluator for rice-flow, behind the C2 contract of the
[plan](../../docs/plans/full-bpmn-dmn-camunda-plan.md) (unit U04) and
[ADR 0001](../../docs/adr/0001-full-bpmn-dmn-and-camunda-compatible-api-on-temporal.md). FEEL is
`@moabualruz/rice-flow-feel`; the model is the typed `DmnDefinitions` of `@moabualruz/rice-flow-interchange` (U03),
imported type-only, so XML and moddle never enter this package.

```ts
import { createDmnEvaluator } from '@moabualruz/rice-flow-dmn';
import { context, DEFAULT_LIMITS, parseDateTime, parseNumber } from '@moabualruz/rice-flow-feel';

const dmn = createDmnEvaluator();
const compiled = dmn.compile(definitions, importedDefinitions); // CompiledDmn | DmnDiagnostics
const result = dmn.evaluateDecision(compiled, 'Eligibility', context([['Age', parseNumber('42')]]), {
  now: parseDateTime('2026-11-30T10:00:00Z'),
  limits: DEFAULT_LIMITS,
});
// result.outputs.Eligibility, and result.decisions: every decision evaluated with its matched rules and errors
```

## Coverage

- DRG: decisions, input data, business knowledge models (as FEEL functions), decision services (as functions, and
  directly through `evaluateService`), knowledge requirements, cycles reported, imports with prefixed names
  (`myimport.Decision`, `myimport.tPerson`) including nested imports.
- Boxed expressions: literal, context, decision table, invocation, list, relation, function definition (FEEL, and Java
  through the host's external function registry; PMML reports an error), conditional, filter, for, some and every.
- Decision tables: every hit policy (UNIQUE, ANY, PRIORITY, FIRST, RULE ORDER, OUTPUT ORDER, COLLECT) and aggregation
  (SUM, COUNT, MIN, MAX), input and output values, default output entries, multiple outputs, matched rules in the trace.
- Types: item definitions (simple, structured, collections, function items) with allowed values and DMN 1.5 type
  constraints; values are coerced to declared types with the implicit conversions (to and from a singleton list, date to
  date and time), and a non-conforming value becomes null with an error.
- Errors never throw: they evaluate to null and appear in `DecisionTrace.errors` of the decision being evaluated.
- `unreadable(compiled)` lists every expression and table that could not be read, so that a deployment can refuse the model.

## Compiled form

`CompiledDmn` (`rice-flow.dmn-compiled/1`) is plain JSON: every FEEL source is precompiled (FEEL programs carry the FEEL
evaluator identity) and every reference resolved, so a compiled model can be stored and evaluated in another process.
`sha256` is computed over the canonical JSON of the main definitions and its imports. The package is portable (no Node
built-ins or host globals; `scripts/portability.mjs`), so it runs in a workflow or in an activity.

## Conformance

`test/tck.test.mjs` runs the whole DMN TCK (levels 2 and 3) through the shared harness with the `expected` error flag
(gate G1, owner ruling in ADR 0001): **3437 of 3437** gated test cases pass (116 level 2, 3321 level 3; 3407 match
exactly, the rest within the harness numeric tolerance of 1e-8). Of the 42 reported, ungated `non-compliant` test
cases, 37 pass.

`test/differential.mjs` (`npm run differential -w @moabualruz/rice-flow-dmn`) runs the development-only oracles
(dmn-elements 0.4.1 over feelin 8.2.2, and Floken 0.0.3) over the same test cases and classifies every divergence; a
case where an oracle passes and this evaluator fails is unexplained and fails the script.

Result on 2026-12-01 (3437 gated test cases, `expected` error flag; each oracle runs in a child process under a hang
watchdog, and none hung):

| Engine | Passes | Agrees with this evaluator | Diverges, explained by the TCK expected result | Unexplained |
| --- | --- | --- | --- | --- |
| rice-flow-dmn | 3437 | | | |
| dmn-elements 0.4.1 (feelin 8.2.2) | 1784 | 1784 | 1653 | 0 |
| Floken 0.0.3 | 1524 | 1524 | 1913 | 0 |

Every divergence is a case where this evaluator matches the expected result of the TCK and the oracle does not. By cause:
dmn-elements reports no error where the TCK expects one (1329; it yields null without signalling), numbers (88, binary
floating point), other value differences (73), a value where null is expected (59), temporal values (53) and null where
a value is expected (51); Floken reports no error where one is expected (1380), other value differences (476, mostly
constructs it does not support evaluated to a wrong shape), null where a value is expected (31), numbers (21) and
temporal values (5). `test/tck-engine.mjs` is the adapter; by hand:
`npm run tck -w @moabualruz/rice-flow-dmn-tck -- run --engine ../dmn/test/tck-engine.mjs --error-flag expected`.

## Sources

All accessed 2026-12-01.

- OMG DMN 1.5 (DRG, boxed expressions, decision tables 8.3, type conformance 10.3.2.9): https://www.omg.org/spec/DMN/1.5
- DMN TCK: https://github.com/dmn-tck/tck
