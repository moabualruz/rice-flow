// A test stand-in for the C1 FEEL compiler, built on feelin's parser, until rice-flow-feel ships its own. It checks syntax
// and serializes the parse tree to plain JSON (node names and source spans), so IRs compiled with it validate and hash.
// IR hashes compiled with it are not pinned: the real evaluator's AST differs.
import { parseExpression, parseUnaryTests } from 'feelin';

export const standInIdentity = { id: 'test-feelin-parser', version: '8.2.2', implementationDigest: '0'.repeat(64) };

function serialize(tree, source) {
  const out = { name: 'root', children: [] };
  const stack = [out];
  let error;
  tree.iterate({
    enter(ref) {
      if (ref.type.isError) error ??= { from: ref.from, to: ref.to };
      const entry = { name: ref.type.name, from: ref.from, to: ref.to, children: [] };
      stack.at(-1).children.push(entry);
      stack.push(entry);
    },
    leave() {
      stack.pop();
    },
  });
  return { ast: out.children[0] ?? { name: 'empty', from: 0, to: source.length, children: [] }, error };
}

function compile(kind, parse, source, names) {
  const context = Object.fromEntries(names.map((name) => [name, null]));
  const { ast, error } = serialize(parse(source, context), source);
  if (error) return { kind: 'diagnostics', diagnostics: [{ code: 'feel.syntax', message: 'syntax error', from: error.from, to: error.to }] };
  return { kind, ast, source, evaluator: standInIdentity };
}

export const standInFeel = {
  identity: standInIdentity,
  compileExpression: (source, names) => compile('expression', parseExpression, source, names),
  compileUnaryTests: (source, names) => compile('unaryTests', parseUnaryTests, source, names),
};
