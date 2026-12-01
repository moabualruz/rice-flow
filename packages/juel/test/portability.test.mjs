// The evaluator runs in the Temporal workflow sandbox, on web and on native. The workspace check (scripts/portability.mjs)
// proves the runtime closure holds only relative files and no host globals; this test adds what a deterministic evaluator
// must also avoid (host time, randomness, timers, locale) and pins the identity.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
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
  const { files, problems } = checkPortableClosure(packageRoot, { ...manifest.riceFlow.portable, portableWorkspace: [] });
  assert.deepEqual(problems, []);
  assert.ok(files.includes('src/evaluator.ts'));
  assert.deepEqual(files.flatMap(nondeterministicUses), []);
  assert.deepEqual(manifest.dependencies, { re2js: '2.10.0' }, 'the only runtime dependency is the pinned linear-time regex engine');
  assert.deepEqual(manifest.riceFlow.portable.allowedModules, ['re2js']);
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

test('re2js 2.10.0 is portable: no imports, no Node or DOM globals, no host time, randomness or timers', () => {
  const require = createRequire(import.meta.url);
  // re2js exports no ./package.json subpath; its CommonJS entry is build/index.cjs.
  const pkgDir = dirname(dirname(require.resolve('re2js')));
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '2.10.0');
  assert.deepEqual(pkg.dependencies ?? {}, {});
  const source = readFileSync(join(pkgDir, 'build/index.js'), 'utf8');
  const file = ts.createSourceFile('index.js', source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const problems = [];
  const banned = new Set([
    'process',
    'Buffer',
    'require',
    'module',
    'window',
    'document',
    'navigator',
    'setTimeout',
    'setInterval',
    'setImmediate',
    'queueMicrotask',
    'performance',
    'crypto',
    'Intl',
    'fetch',
  ]);
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)) problems.push(`import at ${node.pos}`);
    if (ts.isIdentifier(node) && banned.has(node.text) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) && !ts.isPropertyAssignment(node.parent))
      problems.push(`${node.text} at ${node.pos}`);
    if (ts.isPropertyAccessExpression(node) && ['Date.now', 'Math.random'].includes(node.getText(file))) problems.push(`${node.getText(file)} at ${node.pos}`);
    if (ts.isNewExpression(node) && node.expression.getText(file) === 'Date') problems.push(`new Date at ${node.pos}`);
    if (ts.isPropertyAccessExpression(node) && node.expression.getText(file) === 'globalThis' && !['TextEncoder', 'TextDecoder'].includes(node.name.text))
      problems.push(`globalThis.${node.name.text}`);
    ts.forEachChild(node, visit);
  };
  visit(file);
  // The only host lookups are feature-detected UTF-8 TextEncoder and TextDecoder, with a pure fallback; both are deterministic.
  assert.deepEqual(problems, []);
});
