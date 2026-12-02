# @moabualruz/rice-flow-feel

Complete FEEL (DMN 1.5 chapter 10) for rice-flow, behind the C1 contract of the
[plan](../../docs/plans/full-bpmn-dmn-camunda-plan.md). Per the owner ruling in
[ADR 0001](../../docs/adr/0001-full-bpmn-dmn-and-camunda-compatible-api-on-temporal.md), it is a fork of
[feelin](https://github.com/nikku/feelin) and its grammar [lezer-feel](https://github.com/nikku/lezer-feel) (both MIT, by
Nico Rehwaldt; attribution in the repository `NOTICE`), with the structural gaps closed inside the fork.

```ts
import { context, createFeelEvaluator, DEFAULT_LIMITS, parseDateTime, parseNumber } from '@moabualruz/rice-flow-feel';

const feel = createFeelEvaluator();
const program = feel.compileExpression('Monthly Salary * 12', ['Monthly Salary']); // or FeelDiagnostics
const result = feel.evaluate(program, {
  variables: context([['Monthly Salary', parseNumber('1000.10')]]),
  now: parseDateTime('2026-11-30T10:00:00Z'), // workflow time inside Temporal
  limits: DEFAULT_LIMITS,
});
// result.value is { kind: 'number', decimal: '12001.2' }; result.warnings lists FEEL errors (which evaluate to null)
```

## Layout

| Path | What |
| --- | --- |
| `src/feelin/` | The feelin fork: interpreter, built-ins, ranges, functions, types and temporal API, modified in place |
| `src/lezer-feel/` | The lezer-feel fork: `feel.grammar`, tokens and the generated parser (`npm run grammar` regenerates it; the build fails on drift) |
| `src/calendar.ts`, `src/number.ts` | rice-flow additions the fork builds on: the proleptic Gregorian calendar over the full FEEL year range and decimal128 numbers |
| `src/feelin/conformance.ts` | rice-flow addition: DMN 1.5 type conformance and implicit conversions |
| `src/types.ts`, `src/boundary.ts`, `src/values.ts`, `src/evaluator.ts`, `src/index.ts` | The C1 contract, the conversion between C1 values and the interpreter's values, and the `FeelEvaluator` |
| `src/java.ts`, `src/json.ts` | The fixed `java.lang` external function registry and the JSON mapping |
| `upstream.json`, `tools/upstream.mjs` | The pinned upstream commits and the import and sync tool |

Every change to an upstream file is marked with a `rice-flow:` comment, so a reviewer and a later sync can tell fork
deltas from upstream code.

## Gaps closed in the fork

| Gap in feelin 8.2.2 | Fork |
| --- | --- |
| JavaScript binary numbers (`0.1 + 0.2` is `0.30000000000000004`) | decimal128 through `decimal.js` 10.6.0 (34 digits, round half even, the decimal128 exponent range) in arithmetic, literals and every built-in |
| `temporal-polyfill` caps years near 275760 and throws on negative years | `src/feelin/temporal.ts` keeps feelin's temporal API over `src/calendar.ts`: years -999999999..999999999, BigInt nanosecond instants, java.time gap and overlap rules for zones |
| The compiled form is a lezer tree evaluated directly | `compile` emits a JSON tree (`[name, from, to, children]`) that the IR stores; `run` evaluates it without re-parsing |
| No limits | Every evaluation step is counted, nesting depth and list or string sizes are bounded (`feel.limit.steps`, `.depth`, `.length`) |
| `now()` and `today()` read the host clock | They read the clock injected for the evaluation (`FeelEnvironment.now`) |
| `matches`, `replace` and `split` compile model patterns with the host `RegExp`, whose backtracking has no step limit (issue #47) | XPath regexes run on the shared bounded engine `@moabualruz/rice-flow-regex`: re2js in linear time, or a backtracker that charges `limits.maxSteps` (backreferences); a catastrophic pattern answers or fails with `feel.limit.steps`, never hangs |
| Sandbox safety: lezer-feel reads `process.env` | The forked tokenizer reads no host environment; the closure check (`scripts/portability.mjs`) covers the package |
| Grammar: no `range<T>` type, no empty `context<>` | Added to `feel.grammar` |
| Semantics: TCK gaps (null and error propagation, range end points, unary `=` and `!=`, quantifier three-valued logic, named and typed parameters, the full range relation set, XPath regular expressions, external functions) | Fixed in the interpreter and built-ins |

## Determinism and portability

- Programs are plain JSON and carry the evaluator identity `{ id: 'rice-flow.feel', version, implementationDigest }`; the
  digest is sha256 over every source file under `src` (the forks and the generated parser included) and the pinned
  runtime dependencies. `src/identity.generated.ts` is committed: after a source change run `npm run identity -w
  @moabualruz/rice-flow-feel` and commit the result; `build` and `typecheck` fail on a stale file (`tools/identity.mjs --check`).
- Evaluation never reads the host clock, locale, default time zone or random source; `test/determinism.test.mjs`
  compares results across time zones and locales with the clock and `Math.random` trapped.
- Runtime dependencies are pinned exactly: `decimal.js`, `@lezer/lr`, `@lezer/common`, `@lezer/highlight`, `min-dash`, and the
  workspace `@moabualruz/rice-flow-regex`.
  `@lezer/lr` checks `typeof process` for a debug flag; inside the workflow sandbox there is no `process`, and the
  check never affects parsing.
- Named zone offsets come from the host ECMAScript time zone database (ICU tzdata), which the digest does not cover:
  hosts with different tzdata releases can disagree for zones whose rules changed between releases. Fixed offsets never
  depend on tzdata.

## Conformance

`test/tck.test.mjs` runs the DMN TCK FEEL slice through the shared harness (`@moabualruz/rice-flow-dmn-tck`): all 2404
slice test cases pass (58 level 2, 2309 level 3, 37 non-compliant) with the `expected` error flag, the gate the owner
ruled in ADR 0001. Under `strict`, exactly the 12 slice sides of the corpus pairs with opposite error flags fail, and the
test pins that set. `test/edge.test.mjs` is the owned edge suite (decimal, temporal and DST, ranges, names, null and
error propagation, unary tests, limits, serialization). By hand: `npm run tck -w @moabualruz/rice-flow-dmn-tck -- run
--engine ../feel/test/tck-slice-engine.mjs --slice feel --error-flag expected`.

## Upstream sync

1. Clone each upstream twice into empty temporary directories: one at the commit pinned in `upstream.json`, one at the
   new release tag (`git clone https://github.com/nikku/feelin old && git -C old checkout <pinned commit>`).
2. `node tools/upstream.mjs sync feelin <old> <new>` (and `lezer-feel`). For each fork file it runs a three-way
   `git merge-file` (fork, old upstream, new upstream), applies the import transform (em and en dashes become hyphens),
   copies the new license and re-pins `upstream.json`. Conflicts are left as markers and the command exits 1.
3. Resolve conflicts keeping the `rice-flow:` changes, compare the upstream file list with `upstream.json` (new files are
   not added automatically), then `npm run grammar -w @moabualruz/rice-flow-feel` if the grammar changed.
4. Run `npm run identity -w @moabualruz/rice-flow-feel`, then `npm run gate`: the FEEL slice must stay 2404 of 2404. The identity digest changes, so the sync is a new
   evaluator version.

`test/upstream.test.mjs` exercises the sync on a scratch fork with local repositories.

## Sources

All accessed 2026-12-01.

- feelin v8.2.2 (`26913952c3d517e10588da610f8c1d90b44a82dc`): https://github.com/nikku/feelin
- lezer-feel v3.0.1 (`1bb50e5e5d5a4542c3e17a949f01e29cf24be304`): https://github.com/nikku/lezer-feel
- Lezer parser generator: https://lezer.codemirror.net/docs/guide/
- OMG DMN 1.5, chapter 10 (FEEL): https://www.omg.org/spec/DMN/1.5
- DMN TCK: https://github.com/dmn-tck/tck
- decimal.js (IEEE 754 decimal128 precision and rounding): https://github.com/MikeMcl/decimal.js
- XPath and XQuery Functions and Operators 3.1, regular expressions: https://www.w3.org/TR/xpath-functions-31/#regex-syntax
- Java `ZonedDateTime` gap and overlap resolution: https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/time/ZonedDateTime.html
- Days from civil, H. Hinnant: https://howardhinnant.github.io/date_algorithms.html
