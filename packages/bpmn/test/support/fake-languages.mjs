// Test stand-ins for the injected XPath and JUEL compilers (the real ones live in rice-flow-xpath and rice-flow-juel, which
// depend on this package). They accept a body unless it has a shape the language cannot parse, which is all the compiler's
// language selection needs.
const identity = (id) => ({ id, version: '0', implementationDigest: '0'.repeat(64) });
const refuse = (language) => ({ kind: 'diagnostics', diagnostics: [{ code: `${language}.syntax`, message: 'syntax error', from: 0, to: 0 }] });

export const fakeXPath = {
  identity: identity('test-xpath'),
  compile: (source, namespaces, result) =>
    /^=|^[$#]\{|==|[<>=]\s*$|^\w+ \w+/.test(source) ? refuse('xpath') : { kind: 'xpath', source, namespaces, result, ast: null, evaluator: identity('test-xpath') },
};

export const fakeJuel = {
  identity: identity('test-juel'),
  compile: (source, { expectedType } = {}) =>
    /^[$#]\{[\s\S]*\}$/.test(source) ? { kind: 'juel', source, ...(expectedType ? { expectedType } : {}), ast: null, evaluator: identity('test-juel') } : refuse('juel'),
};
