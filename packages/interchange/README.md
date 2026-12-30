# @moabualruz/rice-flow-interchange

Standards XML interchange for the rice-flow standards engines (ADR 0001, plan unit U03 for DMN, U06 for BPMN). It runs at
deploy time only and is not portable: XML never reaches a Temporal workflow.

Both readers accept decimal and hexadecimal references to XML characters through U+10FFFF. Invalid character
numbers are malformed XML. References in comments and CDATA stay literal. Both writers use CDATA for element
values made entirely of whitespace, including DMN expressions and BPMN documentation, conditions and scripts.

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
  strings. Only namespace declarations on start tags are mapped to 1.5 on read and back on write (`src/dmn/namespaces.ts`). The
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

## BPMN (`./bpmn`, also re-exported from `.`)

BPMN 2.0 read and write over `bpmn-moddle` 10.3.1 (adopted, pinned). The reader yields the bpmn-moddle tree that
`compileBpmn` in `rice-flow-bpmn` and the Camunda converters consume.

```ts
parseBpmn(input: string | Uint8Array, options?: { packages?: Record<string, object> }):
  Promise<{ definitions: BpmnDefinitionsNode; warnings: BpmnInterchangeDiagnostic[]; resourceSha256: string; encoding: string }>;
writeBpmn(definitions: BpmnDefinitionsNode, options?: { packages?: Record<string, object>; format?: boolean }): Promise<string>;
```

- Bytes are decoded by BOM or declared encoding (the MIWG A and B models are ISO-8859-1); the declaration of the
  decoded text is normalized to UTF-8 before parsing. `resourceSha256` hashes the input as given, for `compileBpmn`.
- `packages` adds moddle descriptors (for example `zeebe` or `camunda`), so the Camunda converters reuse this reader.
- Fatal problems reject with `BpmnInterchangeError` (`bpmn.interchange.parse`, `.not-definitions`, `.encoding`,
  `.write`); reader findings are `bpmn.interchange.warning` diagnostics.
- Two adaptations of the pinned stack, both small and to be offered upstream: the `bpmndi:BPMNEdge` `messageVisibleKind`
  default that the BPMN 2.0.2 BPMNDI schema does not have is removed (otherwise an explicit `initiating` is dropped),
  and carriage returns and tabs in values are written as character references (moddle-xml writes them literally, and an
  XML parser normalizes them away).

### Gate G2: MIWG round trip

`test/bpmn-miwg.test.mjs` runs every MIWG reference model (vendored at a pinned commit in `test/miwg/corpus`, CC-BY 3.0,
see its `ATTRIBUTION.md`; `test/miwg/vendor-corpus.mjs --verify` checks the digests). For each model:

1. It reads with the pinned reader warnings, writes, and compares the original with the export using an independent,
   namespace-aware comparison (`test/miwg/xml-semantic.mjs`, on fast-xml-parser). The comparison ignores prefixes,
   attribute order, the order of differently named siblings, BPMN 2.0.2 schema defaults (written from the
   specification, not read from moddle), numeric lexical forms, CDATA and the `formalExpression` substitution.
2. Every remaining difference must be a known loss in `test/miwg/manifest.json` with a reviewed reason. Today there are
   five, all in C.8.1: three dangling references to an undefined `triso:unspecified`, which the reader warns about, and two
   duplicate vendor attributes.
3. A second read and write must reproduce the export exactly, with no warnings.
4. Every one of the 39 processes compiles to the IR, with its pinned warnings, through FEEL, XPath (`rice-flow-xpath`)
   and JUEL (`rice-flow-juel`), per the ADR 0001 ruling of 2026-12-01. The warnings pin the coordinator defaults:
   - empty conditions become no condition;
   - empty timers never fire;
   - Camunda 8 `=`, Trisotech FEEL and DMN literal expressions are read as FEEL;
   - the C.3.0 condition `Service Level == 'Premium'` is valid in no language, so it compiles to an unevaluable program
     that raises an incident when evaluated.

   "Runs" is proven by the reducer and by U11 on a Temporal dev server.

Every IR must also hash the same from a separate parse of the same bytes.

`test/bpmn-corpus-compile.test.mjs` is the U05 acceptance on the owned execution corpus (`rice-flow-bpmn-corpus`): every
model reads without warnings and every process compiles to a valid IR, with equal hashes from two parses.

`node --import tsx test/miwg/update-manifest.mjs` rewrites the manifest. It keeps the recorded reasons; a new loss is
marked `UNREVIEWED`, and the gate refuses it until someone writes the real reason.

## Sources

- OMG DMN 1.5 specification and schemas: https://www.omg.org/spec/DMN/1.5 (the XSDs are also in the DMN TCK
  repository, `TestCases/DMN15.xsd`, `DMNDI15.xsd`: https://github.com/dmn-tck/tck).
- dmn-moddle (MIT, DMN 1.3 descriptors this package extends; license in `THIRD-PARTY-NOTICES`): https://github.com/bpmn-io/dmn-moddle
- moddle and moddle-xml (MIT): https://github.com/bpmn-io/moddle , https://github.com/bpmn-io/moddle-xml
- bpmn-moddle (MIT, BPMN 2.0 metamodel and reader and writer): https://github.com/bpmn-io/bpmn-moddle
- OMG BPMN 2.0.2 schemas (Semantic.xsd attribute defaults, BPMNDI.xsd): https://www.omg.org/spec/BPMN/2.0.2
- XML 1.0 attribute value normalization (section 3.3.3) and end of line handling (section 2.11):
  https://www.w3.org/TR/xml/
- BPMN MIWG test suite (CC-BY 3.0): https://github.com/bpmn-miwg/bpmn-miwg-test-suite ; MIWG tools (MIT, the
  suite's own comparison approach): https://github.com/bpmn-miwg/bpmn-miwg-tools
- fast-xml-parser (MIT), the independent parser of the semantic comparison: https://github.com/NaturalIntelligence/fast-xml-parser
