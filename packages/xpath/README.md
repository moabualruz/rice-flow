# @moabualruz/rice-flow-xpath

XPath expressions for BPMN, the BPMN 2.0.2 default `expressionLanguage` (`http://www.w3.org/1999/XPath`). The BPMN compiler
(`rice-flow-bpmn`) takes `xpathCompiler` as `languages.xpath`. The token engine (`rice-flow-bpmn-runtime`) takes
`xpathLanguageEvaluator` through `byLanguage({ feel, xpath })`. ADR 0001 ruling 2026-12-01: every expression language
is supported.

## Adopted, not built

- fontoxpath 3.34.0 (MIT, maintained) evaluates the expressions. It implements XPath 3.1, a superset of XPath 1.0 and 2.0.
- slimdom 4.3.5 (MIT) provides the nodes the data binding builds.

Both are pure JavaScript with no Node built-ins, and the package passes the root portability guard (`riceFlow.portable`).

Alternatives considered:
- The `xpath` package (MIT, XPath 1.0) offers no custom function and variable API comparable to fontoxpath's.
- wicked-good-xpath and xpath2.js have been unmaintained since 2022.

## Semantics

- **Data binding** (BPMN 2.0.2 section 10.4.1): a Data Object, Data Input, Data Output or Property is a node set holding
  one element named after it.
  - A JSON scalar is the element's text.
  - An object has one child element per key.
  - An array has one `item` child per member.
  - `null` is an empty element.
  - A key that is no XML name, such as `first name`, becomes an element named `value`.
  - `getDataObject('order')/total` therefore navigates JSON, and the effective boolean value of `getDataObject('x')` is
    true whenever `x` exists, as in XPath 1.0.
- **Extension functions:** all nine functions of Tables 10.65 to 10.68 are registered in the BPMN model namespace:
  `getDataObject`, `getDataInput`, `getDataOutput`, `getProcessProperty`, `getActivityProperty`, `getEventProperty`,
  `getProcessInstanceAttribute`, `getChoreographyInstanceAttribute` and `getActivityInstanceAttribute`.
  - They are callable with the `bpmn` prefix, with any prefix bound to that namespace, or unprefixed, as in the
    specification's own examples.
  - The one-argument data forms read the visible variables. Every other form goes through an injected resolver. An
    unknown name is the empty node set, which is the specification's error value.
- **Result:** the compiler marks each program `boolean` (conditions, read as their effective boolean value) or `value`
  (mappings, timers). A value maps back to JSON: an empty sequence is `null`, one item is that item, several are an
  array. An element maps back to exactly the JSON value it stands for: a number stays a number, `null` stays `null`.
- **Determinism:**
  - `current-dateTime()`, `current-date()` and `current-time()` read the injected workflow time, and the implicit
    timezone is UTC. A source rewrite outside string literals enforces this, also for `current-date#0`. A form it does
    not know, such as a prefix of the model's own, and `function-lookup` are a `xpath.host-function` diagnostic, so
    evaluation never reads the host clock.
  - `random-number-generator()` without an argument or with an empty one uses an injected seed.
- **Identity:** `XPATH_EVALUATOR_IDENTITY` pins this package, the two adopted versions, the binding and the clock rule.
  It is recorded in each program and in `BpmnIr.evaluators.xpath`.

## Known deviations from XPath 1.0

fontoxpath implements XPath 3.1, so a few XPath 1.0 behaviors differ: string to number comparison is typed rather than
coerced, and the result of `'10' < '9'` follows 3.1 string comparison. The MIWG models do not depend on these
differences.

## Sources

- OMG BPMN 2.0.2, section 10.4.1 (XPath data binding) and Tables 10.65 to 10.68 (extension functions):
  https://www.omg.org/spec/BPMN/2.0.2
- fontoxpath: https://github.com/FontoXML/fontoxpath ; slimdom: https://github.com/bwrrp/slimdom.js
- XPath 3.1: https://www.w3.org/TR/xpath-31/ ; XPath 1.0: https://www.w3.org/TR/1999/REC-xpath-19991116/
