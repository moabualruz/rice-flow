// Camunda 7 camunda:list and camunda:map parameters with JUEL entries as one program (compileJuelCollection).
import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeJuelAst, compileJuelCollection, DEFAULT_JUEL_LIMITS, juelLanguageEvaluator, toJuelProgram } from '../dist/index.js';
import { juel } from './support.mjs';

const env = (variables) => ({ variables, limits: DEFAULT_JUEL_LIMITS });
const compile = (shape) => {
  const program = compileJuelCollection(shape);
  assert.equal(program.kind, 'juel', JSON.stringify(program));
  return program;
};

test('a list mixes literal entries, JUEL entries and null', () => {
  const program = compile({ kind: 'list', items: ['a', '${tag}', null, 'x-${n + 1}', '${n}'] });
  assert.deepEqual(juel.evaluate(program, env({ tag: 'T', n: 1 })), { ok: true, value: ['a', 'T', null, 'x-2', 1], effects: [] });
  assert.equal(program.ast.k, 'list');
  assert.deepEqual(analyzeJuelAst(program.ast), { identifiers: ['n', 'tag'], functions: [], literal: false });
});

test('maps and nested lists and maps evaluate to JSON objects and arrays', () => {
  const program = compile({
    kind: 'map',
    entries: [
      ['plain', 'text'],
      ['expr', '${amount * 2}'],
      ['nothing', null],
      ['tags', { kind: 'list', items: ['${first}', 'b'] }],
      ['nested', { kind: 'map', entries: [['inner', '${flag}']] }],
    ],
  });
  assert.deepEqual(juel.evaluate(program, env({ amount: 21, first: 'A', flag: true })), {
    ok: true,
    value: { plain: 'text', expr: 42, nothing: null, tags: ['A', 'b'], nested: { inner: true } },
    effects: [],
  });
  assert.equal(program.ast.k, 'map');
});

test('the program is JSON, its source canonical, and it evaluates the same after a round trip', () => {
  const shape = { kind: 'map', entries: [['k', { kind: 'list', items: ['${v}', null] }]] };
  const program = compile(shape);
  const copy = JSON.parse(JSON.stringify(program));
  assert.deepEqual(copy, program);
  assert.equal(program.source, '{"kind":"map","entries":[["k",{"kind":"list","items":["${v}",null]}]]}');
  assert.equal(compile({ entries: shape.entries, kind: 'map' }).source, program.source, 'key order of the input does not matter');
  assert.deepEqual(juel.evaluate(copy, env({ v: 7 })), juel.evaluate(program, env({ v: 7 })));
  assert.deepEqual(toJuelProgram(copy).identifiers, ['v']);
  assert.deepEqual(juelLanguageEvaluator.evaluate(copy, { variables: { v: 7 }, now: '2026-12-01T00:00:00Z' }), { ok: true, value: { k: [7, null] } });
  assert.equal(juel.toFeel(compile({ kind: 'list', items: ['a', null, '${1 + 1}'] })), '["a", null, 2]');
});

test('a failing entry propagates its failure code; a bad template answers diagnostics with its path', () => {
  const program = compile({ kind: 'list', items: ['ok', { kind: 'map', entries: [['bad', '${missing}']] }] });
  const result = juel.evaluate(program, env({}));
  assert.equal(result.ok, false);
  assert.equal(result.failure.code, 'juel.unknown-identifier');
  const arithmetic = juel.evaluate(compile({ kind: 'list', items: ['${1 % 0}'] }), env({}));
  assert.equal(arithmetic.failure.code, 'juel.arithmetic');
  const bad = compileJuelCollection({ kind: 'list', items: ['fine', { kind: 'map', entries: [['k', '${1 +}']] }] });
  assert.equal(bad.kind, 'diagnostics');
  assert.equal(bad.diagnostics[0].code, 'juel.syntax');
  assert.match(bad.diagnostics[0].message, /^items\[1\]\.entries\["k"\]: /);
});

test('an empty list and an empty map are values too', () => {
  assert.deepEqual(juel.evaluate(compile({ kind: 'list', items: [] }), env({})).value, []);
  assert.deepEqual(juel.evaluate(compile({ kind: 'map', entries: [] }), env({})).value, {});
});
