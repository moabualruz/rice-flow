# @moabualruz/rice-flow-interchange

Standards XML interchange for the rice-flow standards engines (ADR 0001, plan unit U03 for DMN, U06 for BPMN). It runs at
deploy time only and is not portable: XML never reaches a Temporal workflow.

## DMN (`./dmn`, also re-exported from `.`)

Contract `DmnDefinitions` (`src/dmn/types.ts`): a typed, JSON-plain DMN 1.5 model that the DMN evaluator
(`rice-flow-dmn`), Camunda ingest and the API consume. Rules:

- Every element has a `kind` discriminator; arrays keep document order.
- Optional attributes stay absent when the XML omits them; schema defaults (hit policy `UNIQUE`, function kind `FEEL`,
  `isCollection` false) are documented on each field and applied by consumers, so write back is faithful.
- FEEL sources, names and descriptions are kept exactly as read.
- References stay as written: `DmnHref.href` is `#id` or `<namespace>#id`; DMNDI references are QNames resolved
  through `namespaceDeclarations`.
- Vendor extension elements and attributes round trip as `XmlForeignElement` and `XmlForeignAttribute`.

Reader and writer signatures (`DmnReader`, `DmnWriter`). Upcoming: the contract release ships the types only; the
functions land with the reader and writer.

```ts
parseDmn(xml: string): Promise<{ definitions: DmnDefinitions; warnings: DmnInterchangeDiagnostic[] }>;
writeDmn(definitions: DmnDefinitions, options?: { version?: '1.3' | '1.4' | '1.5'; format?: boolean }): Promise<string>;
```

Both will reject with `DmnInterchangeError` (stable `dmn.interchange.*` codes). They will read DMN 1.3, 1.4 and 1.5
documents, record the version in `dmnVersion` and write it back unless `options.version` says otherwise.

### Type-only entry for portable consumers

`@moabualruz/rice-flow-interchange/dmn/types` has no runtime imports. The portable DMN evaluator (`rice-flow-dmn`)
imports the model with `import type` from that entry only, so moddle never enters its closure. This package depends on
no other standards package, so `dmn` may depend on it without a cycle; the root build compiles `interchange` before `dmn`.

## Sources

- OMG DMN 1.5 specification and schemas: https://www.omg.org/spec/DMN/1.5 (the XSDs are also in the DMN TCK
  repository, `TestCases/DMN15.xsd`, `DMNDI15.xsd`: https://github.com/dmn-tck/tck).
- dmn-moddle (MIT, DMN 1.3 descriptors this package extends): https://github.com/bpmn-io/dmn-moddle
