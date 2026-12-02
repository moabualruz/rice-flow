// @moabualruz/rice-flow-regex: bounded regular expressions shared by the expression languages. Patterns run on re2js in
// linear time when RE2 can express them and on a step-bounded backtracker otherwise; nothing runs on the host RegExp.

export {
  type Charge,
  compileJavaRegex,
  JavaRegexLimitError,
  JavaRegexRuntimeError,
  JavaRegexSyntaxError,
  javaMatches,
  javaReplace,
  javaSplit,
  regexEngineKind,
} from './engine.js';
export { IMPLEMENTATION_DIGEST as REGEX_IMPLEMENTATION_DIGEST } from './identity.generated.js';
export { XPathRegexError, xpathMatches, xpathReplace, xpathToJava, xpathTokenize } from './xpath.js';
