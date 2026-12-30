# @moabualruz/rice-flow-dmn-tck

The DMN TCK harness for the rice-flow standards engines (ADR 0001 section 12, plan unit U02, gate G1). Private: a test
and gate tool, never published, never in a runtime closure. It depends on no rice-flow package, so the FEEL package
(U01), the DMN evaluator (U04) and the interchange tests (U03) can all use it as a development dependency without breaking
the downward dependency direction.

## Corpus

`corpus/` holds the official DMN TCK (https://github.com/dmn-tck/tck) at commit
`22f109c37cb55d5ac9bc84feaa1bb51b156f76ba` (2026-11-23): every `*.dmn` model and `*-test-NN.xml` test file of
`TestCases/compliance-level-2`, `compliance-level-3` and `non-compliant`; every published vendor result
(`TestResults/*/*/tck_results.{csv,properties}`); the published scoreboard `docs/index.html`; the schemas
(`testCases.xsd`, `DMN15.xsd`, `DMNDI15.xsd`, `DC.xsd`, `DI.xsd`); and the repository `LICENSE-ASL-2.0.txt` and
`README.md`. `PROVENANCE.json` records the retrieval, selection and a sha256 per file; `RECORDED_CORPUS` in
`src/provenance.ts` pins the digest map, so a missing, altered, extended or re-provenanced corpus throws.

License: the repository's only license file is the Apache License 2.0; its README says test cases are available under a
Creative Commons share-alike license with attribution (no version). Per the ADR 0001 owner default the corpus is vendored
under the Apache-2.0 file with attribution (see the repository `NOTICE`), and the working group is asked to confirm.

Re-vendoring: `git init; git fetch --depth 1 origin <commit>; git checkout FETCH_HEAD` in an empty temporary directory,
then `npm run vendor -w @moabualruz/rice-flow-dmn-tck -- --from <dir>` and record the printed pin.

Measured at the pinned commit: 3437 gated test cases (116 level 2, 3321 level 3) and 42 non-compliant, 3591 result
nodes, 212 models. The published scoreboard says 3407 because it predates the 30 test cases of `1159-prefix-imports`
and `1162-import-same-name`; `test/reproduce.test.mjs` proves that difference.

## Runner

```ts
interface TckEngine<M> {
  name: string; version: string;
  load(input: { folder; mainModel: { fileName; path; xml }; models }): M | Promise<M>;   // every model of the directory
  evaluate(model: M, testCase: TckTestCase): TckEvaluation | Promise<TckEvaluation>;
}
type TckEvaluation =
  | { status: 'evaluated'; results: Record<resultNodeName, { value: TckActual; errors?: string[] }> }
  | { status: 'unsupported'; reason: string };
runTck(engine, loadCorpus(), { select?, errorFlag?: 'strict' | 'ignore' }): Promise<TckReport>;
```

- The unit is the test case, as in the published results: it passes when every result node matches.
- Values: test values stay as written (`TckValue`, XSD typed lexical forms); engines report `TckActual` (number as a
  decimal string, temporal values in their FEEL `string()` form). Numbers match within an absolute 1e-8, the rule of the
  Drools, Camunda and DMN-Scala runners; the report also counts exact passes. Temporal values compare lexically after
  normalizing fractional seconds and a zero offset; durations compare by value (months, seconds); contexts by entry name.
- Error flag (default strict): an `errorResult` node needs a reported error, any other node none. `expected` needs the
  error on `errorResult` nodes only, so a matching value that also reports an error passes; `ignore` compares values
  only. Strict cannot be satisfied in full: the corpus asks for no error on `10+null` and `(10+20)/0` (0105-feel-math
  023 to 030 and 016, 0077-feel-nan and 0078-feel-infinity) and for an error on `10 + null` and `100 / 0`
  (0100-arithmetic), and every full published result (Trisotech, Drools, jDMN, DecisionToolkit, QuantumDMN, IBM BAMOE,
  Camunda) passes both sides, so the published runners do not fail a node for an extra error. The FEEL slice and G1 gate
  on `expected` at 100 percent (owner ruling in ADR 0001); `test/error-flag.test.mjs` pins the pairs.
- Scoring covers the whole corpus: a test case not run is `skipped`. Only `pass` counts; `fail`, `error`, `unsupported`
  and `skipped` are failures. A filtered run never passes the gate.
- `reportRows` and `writeResultsCsv` emit the TCK results format; `parseResultsCsv` and `score` read published ones.
  The reader accepts one leading byte order mark. Each row describes a whole case. Repeated rows count once.
  If the status or the exactness of a pass differs, scoring stops and names the case.

## FEEL-only slice (for U01)

`isFeelSliceCase` selects test cases whose model is a DRG of literal FEEL decisions over input data with FEEL built-in
typeRefs only (no item definitions, BKMs, decision services, imports or other boxed expressions): 58 level 2, 2309 level
3 and 37 non-compliant test cases. `feelSliceEngine(feel)` evaluates that DRG itself, including DMN 1.5 type conformance
and singleton list conversion through FEEL `instance of`, so a FEEL engine supplies only:

```ts
interface FeelSliceEvaluator<V> {
  name: string; version: string;
  fromTck(value: TckValue): V;
  evaluate(expression: string, scope: ReadonlyMap<string, V>): { value: V; errors?: string[] };
  toActual(value: V): TckActual;
}
```

## Gate

```sh
npm run tck -w @moabualruz/rice-flow-dmn-tck -- run --engine <module> [--slice feel] [--out <dir>] [--error-flag strict|expected|ignore]
npm run tck -w @moabualruz/rice-flow-dmn-tck -- score --results <tck_results.csv>
npm run tck -w @moabualruz/rice-flow-dmn-tck -- verify
```

The installed `rice-flow-dmn-tck` command takes the same arguments, including through a symbolic link. Missing or blank
option values stop the command with exit code 2 before it loads the engine. With `--out`, the command writes both
`report.json` and `tck_results.csv` in full before replacing either file. If the second replacement fails, it undoes the first.

The engine module exports `createTckEngine()` (or `createFeelSliceEvaluator()` for `--slice feel`). An unfinished run fails.
The command exits 0 only when every
compliance level 2 and 3 test case passes (G1), or every slice test case for the slice. U04 wires its engine into
`npm run gate` with this command once G1 is green.

## Acceptance (plan U02)

- Reproduces published pass counts: scoring every published vendor result file against the corpus gives exactly the
  scoreboard's succeeded count for all 11 vendors on it (Trisotech 3407, jDMN 3391, Drools 3388, openwerk 3381,
  DecisionToolkit 3374, QuantumDMN 3367, DMN-Scala 2850, Camunda 2741 and three empty submissions).
- Refuses a missing or altered corpus: `test/corpus.test.mjs` (missing file, altered file, extra file, missing
  provenance, provenance rewritten to match an altered file).
- Counts unsupported as failure: mutation tests in `test/runner.test.mjs` (unsupported, throwing, omitted result, no
  evaluation, wrong values, unreported expected error, spurious error, failed model load, filtered run), each against an
  exactly conforming engine that passes all 3437 gated test cases.

## Sources

- DMN TCK repository, license file and runner schema: https://github.com/dmn-tck/tck ,
  https://github.com/dmn-tck/tck/blob/master/LICENSE-ASL-2.0.txt , https://github.com/dmn-tck/tck/blob/master/TestCases/testCases.xsd
- Published results and scoreboard: https://dmn-tck.github.io/tck/
- Comparison rules of the published runners (numeric tolerance, error flag): `runners/dmn-tck-runner-drools`
  (`CompareValuesUtil`), `runners/dmn-tck-runner-camunda`, `runners/dmn-tck-runner-jdmn` (`JDMNTckTest`) in the TCK repository.
- OMG DMN 1.5 (type conformance and singleton list conversion, 10.3.2.9.4): https://www.omg.org/spec/DMN/1.5
