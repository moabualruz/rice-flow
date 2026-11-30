# @moabualruz/rice-flow-feel

Complete FEEL (DMN 1.5 chapter 10) for rice-flow, behind the C1 contract of the
[plan](../../docs/plans/full-bpmn-dmn-camunda-plan.md) and
[ADR 0001](../../docs/adr/0001-full-bpmn-dmn-and-camunda-compatible-api-on-temporal.md).

```ts
import { createFeelEvaluator, context, DEFAULT_LIMITS, parseDateTime, parseNumber } from '@moabualruz/rice-flow-feel';

const feel = createFeelEvaluator();
const program = feel.compileExpression('Monthly Salary * 12', ['Monthly Salary']); // or FeelDiagnostics
const result = feel.evaluate(program, {
  variables: context([['Monthly Salary', parseNumber('1000.10')]]),
  now: parseDateTime('2026-11-30T10:00:00Z'), // workflow time inside Temporal
  limits: DEFAULT_LIMITS,
});
// result.value is { kind: 'number', decimal: '12001.2' }; result.warnings lists FEEL errors (which evaluate to null)
```

## What it covers

- Grammar: every DMN 1.5 expression form, unary tests (`-`, `not(...)`, comparisons, intervals, `?` expressions),
  names with spaces, keywords and additional name symbols, `@` literals, comments, `instance of` with `list<T>`,
  `range<T>`, `context<...>` and `function<...> -> T` types.
- Values: decimal128 numbers (34 digits, round half even), dates over years -999999999..999999999, times and date and
  times with offsets or IANA zones (DST gaps move forward, overlaps take the earlier offset, as `java.time` does), both
  duration kinds, ranges (unbounded sides distinct from null endpoints), lists, contexts and functions.
- All DMN 1.5 built-ins with their specified parameter names (named invocation), the implicit singleton list and date to
  date and time conversions, XPath regular expressions (flags `s m i x q`, `\p{IsBlock}`, class subtraction), and the
  `java` external function kind through a fixed `java.lang` registry (`javaLangRegistry`).
- Errors: a FEEL error evaluates to null and adds a coded warning (`feel.invalid-operand`, `feel.unknown-name`, ...);
  syntax errors are coded diagnostics with offsets. Only an exceeded limit aborts (`result.failure`:
  `feel.limit.steps`, `feel.limit.length`, `feel.limit.depth`).

## Determinism and portability

- Programs are plain JSON (`FeelProgram.ast`), so the BPMN IR can hash and store them, and carry the evaluator identity
  `{ id: 'rice-flow.feel', version, implementationDigest }`. The digest is sha256 over the semantic sources and pinned
  runtime dependencies (`tools/identity.mjs`, checked by `npm run typecheck`).
- Evaluation never reads the host clock, locale, default time zone or random source: `now()` and `today()` read the
  injected `FeelEnvironment.now`, zone offsets use the ECMAScript time zone data with an explicit locale, and
  `test/determinism.test.mjs` compares results across time zones and locales with the clock and `Math.random` trapped.
- Named zone offsets come from the host ECMAScript time zone database (ICU tzdata), which the implementation digest
  does not cover: hosts with different tzdata releases can disagree for zones whose rules changed between releases.
  Workers that must agree run one Node release; fixed offsets (`+02:00`) never depend on tzdata.
- The export closure is relative modules plus `decimal.js` 10.6.0 (MIT, no imports), with no Node built-ins or host
  globals (`test/portability.test.mjs`). The package has no rice-flow dependency.

## JSON mapping

`toJson` and `fromJson` map Camunda-style plain JSON variables: numbers become JSON numbers when they read back exactly
and the canonical decimal string otherwise; temporal values become their FEEL ISO 8601 strings; ranges become
`{ start, end, startIncluded, endIncluded }`; functions become null. JSON numbers read back as exact decimals.

## Gap analysis: why this package owns FEEL rather than depending on feelin

ADR 0001 starts from `feelin` 8.2.2 behind the C1 interface and allows a fork when there are structural gaps. Measured
on 2026-11-30 against the C1 contract and the DMN TCK FEEL slice (2367 gated test cases at TCK `22f109c`), with `feelin`
run through the same four-function slice adapter: 1890 pass with the `expected` error flag and 2167 on values alone,
against 2367 and 2367 for this package.

| Requirement | feelin 8.2.2 | Effect |
| --- | --- | --- |
| decimal128 numbers | JavaScript binary doubles (`0.1 + 0.2` is `0.30000000000000004`, `1 / 3` has 16 digits) | Structural: every arithmetic path and built-in changes |
| FEEL year range | `temporal-polyfill` (years up to 275760); `date("999999999-12-31")` is null, negative years throw | Structural: the temporal layer changes |
| Serializable compiled form | A lezer syntax tree evaluated directly | Structural: the IR needs a JSON AST |
| Step, length and depth limits | None | Structural: the interpreter changes |
| Injected `now` | `now()` and `today()` read the host clock | Structural: evaluation is not deterministic under replay |
| Grammar | `lezer-feel` 3.0.1 does not parse `range<T>` or `context<>` types (TCK 0070, 1156) and reads `process.env` | A grammar fork would also be needed |

With numbers, temporal values, the compiled form and the interpreter all replaced, a fork would keep almost nothing, so
the package is an owned implementation (a hand-written recursive descent parser and interpreter). `feelin`,
`dmn-elements` and Floken remain useful as development-only differential oracles; no code is copied from them.

## Conformance

`test/tck.test.mjs` runs the DMN TCK FEEL slice through the shared harness (`@moabualruz/rice-flow-dmn-tck`, plan unit
U02): all 2404 slice test cases pass (58 level 2, 2309 level 3, 37 non-compliant) with the `expected` error flag. Under
the `strict` flag 12 fail, exactly the slice sides of corpus pairs that pin opposite error flags on the same expression
(`10+null` against `10 + null`, `(10+20)/0` against `100 / 0`); no engine can pass both sides, and the test pins that
set. Which flag gates G1 is an open ruling (see the harness README). `test/edge.test.mjs` is the owned edge suite
(decimal, temporal and DST, ranges, names, null and error propagation, unary tests, limits, serialization).

Run the slice by hand: `npm run tck -w @moabualruz/rice-flow-dmn-tck -- run --engine ../feel/test/tck-slice-engine.mjs
--slice feel --error-flag expected`.

## Sources

All accessed 2026-11-30.

- OMG DMN 1.5, chapter 10 (FEEL): https://www.omg.org/spec/DMN/1.5
- DMN TCK: https://github.com/dmn-tck/tck
- IEEE 754-2008 decimal128 (34 digit coefficient, exponent range) via decimal.js: https://github.com/MikeMcl/decimal.js
- XPath and XQuery Functions and Operators 3.1, regular expressions and flags: https://www.w3.org/TR/xpath-functions-31/#regex-syntax
- XML Schema 1.1 Part 2, date, time and duration lexical forms: https://www.w3.org/TR/xmlschema11-2/
- Java `ZonedDateTime` gap and overlap resolution (behavior matched): https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/time/ZonedDateTime.html
- Days from civil (proleptic Gregorian epoch day arithmetic), H. Hinnant: https://howardhinnant.github.io/date_algorithms.html
- feelin (evaluated, not adopted): https://github.com/nikku/feelin ; lezer-feel: https://github.com/nikku/lezer-feel
