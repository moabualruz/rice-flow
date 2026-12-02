# @moabualruz/rice-flow-regex

Bounded regular expressions for the rice-flow expression languages, shared by `@moabualruz/rice-flow-juel` (the
`java.util.regex` dialect of `String.matches`, `replaceAll`, `replaceFirst` and `split`) and `@moabualruz/rice-flow-feel`
(the XPath dialect of `matches`, `replace` and `split`). A model's pattern never reaches the host `RegExp`, whose
backtracking has no step limit.

- A pattern is parsed (`src/syntax.ts`). When every construct has an exact RE2 form it runs on
  [re2js](https://github.com/le0pard/re2js) 2.10.0 (MIT, pure JavaScript) in linear time.
- Otherwise (backreferences, lookaround, atomic groups, possessive quantifiers, multiline anchors, some Unicode
  properties) it runs on the step-bounded backtracker (`src/backtrack.ts`), which charges the caller's step budget
  (`Charge`) and so stops at the evaluation's `maxSteps`.
- `src/xpath.ts` translates XPath patterns and flags (`s m i x q`, `\p{IsBlock}`, class subtraction, `$` as `\z`) to
  the engine dialect and implements `fn:matches`, `fn:replace` (with the XPath replacement syntax) and `fn:tokenize`
  (refusing patterns that match the empty string).

The package is portable (`riceFlow.portable`): its closure is relative modules and re2js, with no Node built-ins or host
globals. `src/identity.generated.ts` is its implementation digest; the FEEL and JUEL identities include it, so an engine
change is a new evaluator identity in both. After a source change run `npm run identity -w @moabualruz/rice-flow-regex`,
then the same in `feel` and `juel`.

## Sources

All accessed 2026-12-01.

- re2js: https://github.com/le0pard/re2js
- RE2 syntax: https://github.com/google/re2/wiki/Syntax
- XPath and XQuery Functions and Operators 3.1, regular expressions: https://www.w3.org/TR/xpath-functions-31/#regex-syntax
- java.util.regex.Pattern: https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/regex/Pattern.html
