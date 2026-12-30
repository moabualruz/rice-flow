// The engine's JUEL language evaluator: conditions with expected type coercion, the built-in read-only execution,
// failures as messages, side effects failing closed, the IR form, and the LanguageEvaluator shape.
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { beanResolver, createJuelLanguageEvaluator, juelLanguageEvaluator, toIrJuelProgram, withFallbackResolver } from '../dist/index.js';
import { hostObject, juel } from './support.mjs';

const NOW = '2026-12-01T00:00:00Z';
const compile = (source, expectedType) => {
  const program = juel.compileExpression(source, expectedType ? { expectedType } : undefined);
  assert.equal(program.kind, 'juel', source);
  return toIrJuelProgram(program);
};
const evaluate = (source, variables, expectedType, evaluator = juelLanguageEvaluator) => evaluator.evaluate(compile(source, expectedType), { variables, now: NOW });

test('a condition evaluates true and false and coerces to boolean', () => {
  assert.deepEqual(evaluate('${amount > 100}', { amount: 150 }, 'boolean'), { ok: true, value: true });
  assert.deepEqual(evaluate('${amount > 100}', { amount: 50 }, 'boolean'), { ok: true, value: false });
  assert.deepEqual(evaluate('${approved}', { approved: 'true' }, 'boolean'), { ok: true, value: true });
  assert.deepEqual(evaluate('${approved}', { approved: 'TRUE' }, 'boolean'), { ok: true, value: true });
  assert.deepEqual(evaluate('${approved}', { approved: null }, 'boolean'), { ok: true, value: false });
  assert.deepEqual(evaluate('${approved}', { approved: 'true' }), { ok: true, value: 'true' }, 'without an expected type the value is the string');
  assert.deepEqual(evaluate('${amount}', { amount: '7' }, 'long'), { ok: true, value: 7 });
});

test('the built-in read-only execution reads the variables', () => {
  const named = { constructor: 'builder', ['__proto__']: { toString: 'text' } };
  assert.deepEqual(evaluate('${execution.getVariables()}', named), { ok: true, value: named });
  const variables = { x: 'X', n: 3, execution: 'a variable named execution' };
  assert.deepEqual(evaluate("${execution.getVariable('x')}", variables), { ok: true, value: 'X' });
  assert.deepEqual(evaluate("${execution.getVariable('missing')}", variables), { ok: true, value: null });
  assert.deepEqual(evaluate("${execution.getVariableLocal('n') + 1}", variables), { ok: true, value: 4 });
  assert.deepEqual(evaluate("${execution.hasVariable('x') && !execution.hasVariable('y')}", variables, 'boolean'), { ok: true, value: true });
  assert.deepEqual(evaluate('${execution.getVariables().n}', variables), { ok: true, value: 3 });
  assert.deepEqual(evaluate('${execution.getVariableNames()}', variables), { ok: true, value: ['x', 'n', 'execution'] });
  assert.deepEqual(evaluate('${execution.variables.x}', variables), { ok: true, value: 'X' });
  const unknown = evaluate('${execution.processInstanceId}', variables);
  assert.equal(unknown.ok, false);
  assert.match(unknown.message, /juel\.property-not-found/);
});

// The process scope holds `outer`; the evaluating element's own scope holds `inner`. Visible = both.
const VISIBLE = { outer: 'O', inner: 'I' };
const LOCAL = { inner: 'I' };
const evaluateScoped = (source, local) => juelLanguageEvaluator.evaluate(compile(source), { variables: VISIBLE, now: NOW, ...(local ? { local } : {}) });

test('with local provided, the *Local reads answer from the evaluating scope only (Camunda 7)', () => {
  assert.deepEqual(evaluateScoped("${execution.getVariableLocal('outer')}", LOCAL), { ok: true, value: null });
  assert.deepEqual(evaluateScoped("${execution.getVariableLocal('inner')}", LOCAL), { ok: true, value: 'I' });
  assert.deepEqual(evaluateScoped("${execution.getVariable('outer')}", LOCAL), { ok: true, value: 'O' });
  assert.deepEqual(evaluateScoped("${execution.hasVariableLocal('outer')}", LOCAL), { ok: true, value: false });
  assert.deepEqual(evaluateScoped("${execution.hasVariable('outer')}", LOCAL), { ok: true, value: true });
  assert.deepEqual(evaluateScoped('${execution.getVariablesLocal()}', LOCAL), { ok: true, value: { inner: 'I' } });
  assert.deepEqual(evaluateScoped('${execution.getVariableNamesLocal()}', LOCAL), { ok: true, value: ['inner'] });
  assert.deepEqual(evaluateScoped('${execution.variablesLocal}', LOCAL), { ok: true, value: { inner: 'I' } });
  assert.deepEqual(evaluateScoped('${execution.hasVariablesLocal()}', {}), { ok: true, value: false });
});

test('PINNED, issue #43: without local, the *Local reads fall back to the visible set (not Camunda 7 semantics)', () => {
  // Camunda 7 answers null for getVariableLocal('outer') and false for hasVariableLocal('outer'): `outer` lives on the
  // process scope, not the element's. The token engine passes only the visible variables today (issue #43, U07), so the
  // adapter cannot tell. This pins the current wrong answer; when U07 passes `local`, remove this test.
  assert.deepEqual(evaluateScoped("${execution.getVariableLocal('outer')}"), { ok: true, value: 'O' });
  assert.deepEqual(evaluateScoped("${execution.hasVariableLocal('outer')}"), { ok: true, value: true });
  assert.deepEqual(evaluateScoped('${execution.getVariableNamesLocal()}'), { ok: true, value: ['outer', 'inner'] });
});

test('an unknown identifier or bean fails with its stable code', () => {
  const missing = evaluate('${nope > 1}', {}, 'boolean');
  assert.equal(missing.ok, false);
  assert.match(missing.message, /^JUEL "\$\{nope > 1\}": juel\.unknown-identifier: /);
  const bean = evaluate('${mailer.send(to)}', { to: 'a' });
  assert.match(bean.message, /juel\.unknown-identifier/);
  assert.match(evaluate('${fn:x()}', {}).message, /juel\.unknown-function/);
});

test('a side effect fails closed instead of being dropped', () => {
  const set = evaluate("${execution.setVariable('y', 1)}", { x: 1 });
  assert.equal(set.ok, false);
  assert.match(set.message, /side effects are not applied.*setVariable y.*fails closed/);
  assert.match(evaluate("${execution.removeVariableLocal('x')}", { x: 1 }).message, /removeVariable x/);
  const effectful = hostObject('bean:mailer', {
    methods: { send: () => ({ ok: true, value: 'sent', effects: [{ kind: 'host', object: 'mailer', operation: 'send', payload: null }] }) },
  });
  const withBean = createJuelLanguageEvaluator({ resolver: { resolve: (name) => (name === 'mailer' ? { kind: 'object', object: effectful } : undefined) } });
  const sent = evaluate('${mailer.send()}', {}, undefined, withBean);
  assert.equal(sent.ok, false);
  assert.match(sent.message, /mailer\.send/);
  assert.match(
    evaluate("${execution.getVariable('x')}", { x: 1 }, undefined, withBean).message,
    /juel\.unknown-identifier/,
    'an injected resolver replaces the built-in execution',
  );
  const withBeans = createJuelLanguageEvaluator({
    resolver: beanResolver({ helper: hostObject('bean:helper', { methods: { twice: (x) => ({ ok: true, value: { kind: 'long', value: String(Number(x.value) * 2) } }) } }) }),
    fallbackExecution: true,
  });
  assert.deepEqual(evaluate('${helper.twice(21)}', {}, undefined, withBeans), { ok: true, value: 42 });
  assert.deepEqual(evaluate("${execution.getVariable('x')}", { x: 7 }, undefined, withBeans), { ok: true, value: 7 });
  const composed = withFallbackResolver(
    beanResolver({ a: hostObject('bean:a', { properties: { v: () => 'first' } }) }),
    beanResolver({ a: hostObject('bean:a2', { properties: { v: () => 'second' } }), b: hostObject('bean:b', { properties: { v: () => 'fallback' } }) }),
  );
  const layered = createJuelLanguageEvaluator({ resolver: composed, fallbackExecution: true });
  assert.deepEqual(evaluate('${a.v}-${b.v}', {}, undefined, layered), { ok: true, value: 'first-fallback' });
});

test('IR and full program forms evaluate the same; limits and functions come from the options', () => {
  const full = juel.compileExpression('${a * 2}');
  assert.deepEqual(juelLanguageEvaluator.evaluate(full, { variables: { a: 4 }, now: NOW }), { ok: true, value: 8 });
  assert.deepEqual(juelLanguageEvaluator.evaluate(toIrJuelProgram(full), { variables: { a: 4 }, now: NOW }), { ok: true, value: 8 });
  const tight = createJuelLanguageEvaluator({ limits: { maxSteps: 3, maxDepth: 10, maxStringLength: 10 } });
  assert.match(evaluate('${1 + 2 + 3}', {}, undefined, tight).message, /juel\.limit/);
  const withFunctions = createJuelLanguageEvaluator({ functions: { twice: ([x]) => ({ ok: true, value: { kind: 'long', value: String(Number(x.value) * 2) } }) } });
  assert.deepEqual(evaluate('${twice(21)}', {}, undefined, withFunctions), { ok: true, value: 42 });
});

test('the adapter satisfies the token engine LanguageEvaluator<IrJuelProgram> shape', () => {
  const file = join(dirname(fileURLToPath(import.meta.url)), 'shape', 'language-evaluator.ts');
  const program = ts.createProgram([file], {
    strict: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    lib: ['lib.es2022.d.ts'],
    types: [],
    skipLibCheck: true,
  });
  const diagnostics = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
  assert.deepEqual(diagnostics, []);
});
