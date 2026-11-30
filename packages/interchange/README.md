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

Reader and writer (`DmnReader`, `DmnWriter`):

```ts
parseDmn(xml: string): Promise<{ definitions: DmnDefinitions; warnings: DmnInterchangeDiagnostic[] }>;
writeDmn(definitions: DmnDefinitions, options?: { version?: '1.3' | '1.4' | '1.5'; format?: boolean }): Promise<string>;
```

- Reads DMN 1.3, 1.4 and 1.5 (DMNDI 1.2, 1.3 and 1.5), records the version in `dmnVersion` and writes it back unless
  `options.version` converts it; converting to an older version refuses newer constructs
  (`dmn.interchange.version-construct`), and moves `expressionLanguage`, `typeLanguage` and DMN `importType` URIs to
  the target version. A newer construct inside an older document reads with a
  `dmn.interchange.newer-construct` warning.
- Fatal problems reject with `DmnInterchangeError`: `not-dmn`, `unsupported-version` (DMN 1.1, 1.2),
  `mixed-versions`, `not-well-formed`. Anything the reader cannot place (an unknown DMN element) is a warning,
  never a silent drop.
- How: one moddle package set for DMN 1.5 (`src/dmn/descriptors.ts`). The MODEL package is derived from dmn-moddle
  12.2.1's DMN 1.3 descriptor: namespace moved to 1.5, the DMN 1.4 `conditional`, `filter`, `for`, `some` and
  `every` and the DMN 1.5 `typeConstraint` added, schema defaults removed (so presence round trips), and the
  `organizationUnit` element fixed. DC, DI and DMNDI are written from the OMG schemas with references kept as plain
  strings. Older namespaces are mapped to the 1.5 ones on read and back on write (`src/dmn/namespaces.ts`). The
  writer keeps every declared prefix (prefixes used only inside QName values survive) and serializes vendor subtrees
  itself, because moddle-xml drops the prefix of an attribute in its element's namespace.
- Upstream offer: the 1.4 and 1.5 descriptor additions and the `organizationUnit` fix fit dmn-moddle; offering them
  upstream is an owner action, not done from this repository.

Acceptance (plan U03): all 212 DMN TCK models (levels 2 and 3, non-compliant, imported models) parse with no warning and
write back with no semantic difference, compared through an independent canonicalizer (`test/canonical.mjs`, on
fast-xml-parser), and read back to the same `DmnDefinitions` (`test/tck-round-trip.test.mjs`). The corpus comes from
`@moabualruz/rice-flow-dmn-tck`, a development dependency.

### Type-only entry for portable consumers

`@moabualruz/rice-flow-interchange/dmn/types` has no runtime imports. The portable DMN evaluator (`rice-flow-dmn`)
imports the model with `import type` from that entry only, so moddle never enters its closure.
`@moabualruz/rice-flow-interchange/dmn/versions` (the namespace constants `DMN_NAMESPACES`, `dmnVersionOf`) is
runtime-free too. This package depends on
no other standards package, so `dmn` may depend on it without a cycle; the root build compiles `interchange` before `dmn`.

## Sources

- OMG DMN 1.5 specification and schemas: https://www.omg.org/spec/DMN/1.5 (the XSDs are also in the DMN TCK
  repository, `TestCases/DMN15.xsd`, `DMNDI15.xsd`: https://github.com/dmn-tck/tck).
- dmn-moddle (MIT, DMN 1.3 descriptors this package extends; license in `THIRD-PARTY-NOTICES`): https://github.com/bpmn-io/dmn-moddle
- moddle and moddle-xml (MIT): https://github.com/bpmn-io/moddle , https://github.com/bpmn-io/moddle-xml
