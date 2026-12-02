// The engine runs in the Temporal workflow sandbox for FEEL and JUEL. The workspace check (scripts/portability.mjs) proves
// the runtime closure holds only relative files, the pinned re2js and no host globals; this test pins the dependency and
// checks re2js itself.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { checkPortableClosure } from '../../../scripts/portability.mjs';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));

test('the runtime closure is portable and the only dependency is the pinned re2js', () => {
  const { files, problems } = checkPortableClosure(packageRoot, { ...manifest.riceFlow.portable, portableWorkspace: [] });
  assert.deepEqual(problems, []);
  assert.ok(files.includes('src/xpath.ts') && files.includes('src/engine.ts'));
  assert.deepEqual(manifest.dependencies, { re2js: '2.10.0' });
  // A model pattern never reaches the host RegExp; the backtracker only tests single characters against \\p{...} classes.
  for (const file of ['src/xpath.ts', 'src/engine.ts', 'src/syntax.ts']) assert.doesNotMatch(readFileSync(join(packageRoot, file), 'utf8'), /new RegExp\(/, file);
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
