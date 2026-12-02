// A test FEEL compiler behind the C1 compile surface: feelin (development only) checks the syntax, and the program keeps
// the source. The real evaluator comes from rice-flow-feel once it lands.
import { parseExpression, parseUnaryTests } from 'feelin';

export const identity = { id: 'test-feel', version: '0.0.0', implementationDigest: '0'.repeat(64) };

function compile(parse, kind) {
  return (source) => {
    let error;
    try {
      parse(source).iterate({
        enter(node) {
          if (node.type.isError) error ??= node.from;
        },
      });
    } catch (e) {
      error = String(e);
    }
    if (error !== undefined) return { kind: 'diagnostics', diagnostics: [{ code: 'feel.syntax', message: `syntax error at ${error}` }] };
    return { kind, ast: null, source, evaluator: identity };
  };
}

export const feel = { identity, compileExpression: compile(parseExpression, 'expression'), compileUnaryTests: compile(parseUnaryTests, 'unaryTests') };

// Programs compare by language and source: drop the opaque ast and identity for deep equality across a round trip.
export function strip(value) {
  if (Array.isArray(value)) return value.map(strip);
  if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [k, strip(v)]));
  if (value && typeof value === 'object') {
    if ('evaluator' in value && 'source' in value) return value.kind === 'juel' ? { juel: value.source } : { feel: value.source };
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, strip(v)]));
  }
  return value;
}
