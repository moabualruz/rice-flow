// The evaluator runs in the Temporal workflow sandbox, on web and on native. The workspace check (scripts/portability.mjs)
// proves the runtime closure holds only relative files and no host globals; this test adds what a deterministic evaluator
// must also avoid (host time, randomness, timers, locale) and pins the identity.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { checkPortableClosure } from '../../../scripts/portability.mjs';
import { juelIdentity, METHOD_TABLE } from '../dist/index.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));

const FORBIDDEN_NAMES = new Set(['globalThis', 'setTimeout', 'setInterval', 'queueMicrotask', 'crypto', 'performance', 'Intl', 'TextEncoder', 'TextDecoder']);

function nondeterministicUses(file) {
  const source = ts.createSourceFile(file, readFileSync(join(packageRoot, file), 'utf8'), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const uses = [];
  const visit = (node) => {
    if (ts.isIdentifier(node) && FORBIDDEN_NAMES.has(node.text) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) uses.push(`${file}: ${node.text}`);
    if (ts.isPropertyAccessExpression(node) && ['Date.now', 'Math.random'].includes(node.getText(source))) uses.push(`${file}: ${node.getText(source)}`);
    if (ts.isNewExpression(node) && node.expression.getText(source) === 'Date') uses.push(`${file}: new Date`);
    if (ts.isCallExpression(node) && /^(toLocale\w*|localeCompare)$/.test(node.expression.getText(source).split('.').pop() ?? '')) uses.push(`${file}: locale-dependent call`);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return uses;
}

test('the runtime closure is portable and free of host time, randomness, timers and locale', () => {
  const { files, problems } = checkPortableClosure(packageRoot, { ...manifest.riceFlow.portable, portableWorkspace: ['@moabualruz/rice-flow-regex'] });
  assert.deepEqual(problems, []);
  assert.ok(files.includes('src/evaluator.ts'));
  assert.deepEqual(files.flatMap(nondeterministicUses), []);
  assert.deepEqual(Object.keys(manifest.dependencies), ['@moabualruz/rice-flow-regex'], 'the only runtime dependency is the shared bounded regex engine');
  assert.deepEqual(manifest.riceFlow.portable.allowedModules, []);
});

test('the package compiles without Node types or DOM', () => {
  const config = JSON.parse(readFileSync(join(packageRoot, 'tsconfig.json'), 'utf8'));
  assert.deepEqual(config.compilerOptions.types, []);
  assert.deepEqual(config.compilerOptions.lib, ['ES2022']);
});

test('the identity pins the implementation digest and the method table is fixed', async () => {
  const { IMPLEMENTATION_DIGEST } = await import('../dist/identity.generated.js');
  assert.deepEqual(juelIdentity, { id: 'rice-flow.juel', version: manifest.version, implementationDigest: IMPLEMENTATION_DIGEST });
  assert.match(IMPLEMENTATION_DIGEST, /^[0-9a-f]{64}$/);
  assert.ok(METHOD_TABLE.length > 80, `${METHOD_TABLE.length} methods`);
  for (const entry of ['String.length/0', 'List.get/1', 'Map.containsKey/1', 'Number.intValue/0', 'BigDecimal.setScale/2', 'Object.equals/1'])
    assert.ok(METHOD_TABLE.includes(entry), entry);
});
