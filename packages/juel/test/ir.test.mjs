// The BPMN IR form: toIrJuelProgram keeps only kind, source, ast, a non-default expectedType and the evaluator; evaluate
// and toFeel accept it; the facts it drops come back from the AST; juelCompiler has the compiler seam's shape.
import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeJuelAst, DEFAULT_JUEL_LIMITS, juelCompiler, juelIdentity, toIrJuelProgram, toJuelProgram } from '../dist/index.js';
import { juel } from './support.mjs';

const SOURCES = ['${a.b > 1 ? fn:x(c) : d[e](f)}', 'plain', '${now()} and ${empty g}', '#{bean.call(h, "i")}'];

test('the IR form keeps kind, source, ast, a non-default expectedType and the evaluator', () => {
  const condition = juel.compileExpression('${x > 1}', { expectedType: 'boolean' });
  assert.deepEqual(Object.keys(toIrJuelProgram(condition)).sort(), ['ast', 'evaluator', 'expectedType', 'kind', 'source']);
  const value = juel.compileExpression('${x}');
  const ir = toIrJuelProgram(value);
  assert.deepEqual(Object.keys(ir).sort(), ['ast', 'evaluator', 'kind', 'source']);
  assert.deepEqual(toIrJuelProgram(ir), ir);
});

test('the facts the IR form drops are derived from the AST', () => {
  for (const source of SOURCES) {
    const program = juel.compileExpression(source, { expectedType: 'string' });
    const { identifiers, functions, literal } = program;
    assert.deepEqual(analyzeJuelAst(program.ast), { identifiers, functions, literal }, source);
    assert.deepEqual(toJuelProgram(JSON.parse(JSON.stringify(toIrJuelProgram(program)))), program, source);
  }
});

test('evaluate and toFeel accept the IR form', () => {
  const env = { variables: { x: '5' }, limits: DEFAULT_JUEL_LIMITS };
  const condition = juel.compileExpression('${x > 1}', { expectedType: 'boolean' });
  assert.deepEqual(juel.evaluate(toIrJuelProgram(condition), env), { ok: true, value: true, effects: [] });
  const text = juel.compileExpression('${x}', { expectedType: 'long' });
  assert.deepEqual(juel.evaluate(toIrJuelProgram(text), env), { ok: true, value: 5, effects: [] });
  assert.deepEqual(juel.evaluate(toIrJuelProgram(juel.compileExpression('${x}')), env), { ok: true, value: '5', effects: [] });
  assert.equal(juel.toFeel(toIrJuelProgram(juel.compileExpression('${1 + 1}'))), '2');
  assert.equal(juel.toFeel(toIrJuelProgram(juel.compileExpression('${x}'))), undefined);
});

test('juelCompiler fits the compiler seam: identity plus compile(source) to the IR form or ranged diagnostics', () => {
  assert.equal(juelCompiler.identity, juelIdentity);
  const ir = juelCompiler.compile('${approved}', { expectedType: 'boolean' });
  assert.deepEqual(ir, toIrJuelProgram(juel.compileExpression('${approved}', { expectedType: 'boolean' })));
  assert.deepEqual(juelCompiler.compile('${x}'), toIrJuelProgram(juel.compileExpression('${x}')));
  const bad = juelCompiler.compile('${1 +}');
  assert.equal(bad.kind, 'diagnostics');
  assert.equal(bad.diagnostics[0].code, 'juel.syntax');
  assert.equal(typeof bad.diagnostics[0].from, 'number');
  assert.equal(typeof bad.diagnostics[0].to, 'number');
});
