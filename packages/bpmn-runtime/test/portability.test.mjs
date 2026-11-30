// The reducer runs in the Temporal workflow sandbox. The workspace check (scripts/portability.mjs) proves the runtime
// closure holds only relative files and portable workspace packages and no host globals; this test adds what a
// deterministic reducer must also avoid: host time, randomness, timers and locale-dependent calls.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { checkPortableClosure } from '../../../scripts/portability.mjs';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));

const FORBIDDEN_NAMES = new Set(['globalThis', 'setTimeout', 'setInterval', 'queueMicrotask', 'crypto', 'performance', 'Intl']);

function nondeterministicUses(file) {
  const source = ts.createSourceFile(file, readFileSync(join(packageRoot, file), 'utf8'), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const uses = [];
  const visit = (node) => {
    if (ts.isIdentifier(node) && FORBIDDEN_NAMES.has(node.text) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) uses.push(`${file}: ${node.text}`);
    if (ts.isPropertyAccessExpression(node) && ['Date.now', 'Math.random'].includes(node.getText(source))) uses.push(`${file}: ${node.getText(source)}`);
    if (ts.isNewExpression(node) && node.expression.getText(source) === 'Date' && (node.arguments?.length ?? 0) === 0) uses.push(`${file}: new Date()`);
    if (ts.isCallExpression(node) && node.expression.getText(source) === 'Date') uses.push(`${file}: Date()`);
    if (ts.isCallExpression(node) && /^(toLocale\w*|localeCompare)$/.test(node.expression.getText(source).split('.').pop() ?? '')) uses.push(`${file}: locale-dependent call`);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return uses;
}

test('the runtime closure is portable and free of host time, randomness, timers and locale', () => {
  const portableWorkspace = ['@moabualruz/rice-flow-bpmn', '@moabualruz/rice-flow-feel', '@moabualruz/rice-flow-model'];
  const { files, problems } = checkPortableClosure(packageRoot, { ...manifest.riceFlow.portable, portableWorkspace });
  assert.deepEqual(problems, []);
  assert.ok(files.includes('src/engine.ts'));
  assert.deepEqual(files.flatMap(nondeterministicUses), []);
});

test('the package compiles without Node types or DOM', () => {
  const config = JSON.parse(readFileSync(join(packageRoot, 'tsconfig.json'), 'utf8'));
  assert.deepEqual(config.compilerOptions.types, []);
  assert.deepEqual(config.compilerOptions.lib, ['ES2022']);
});
