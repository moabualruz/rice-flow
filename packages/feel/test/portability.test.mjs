// Portability beyond the shared closure check (scripts/portability.mjs, package.json riceFlow.portable): runtime
// dependencies are pinned exactly, the forked grammar reads no host environment, decimal.js has no imports or host
// access, and the evaluator identity digest is current.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));

test('runtime dependencies are pinned exactly and decimal.js has no imports or host access', () => {
  for (const version of Object.values(manifest.dependencies)) assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), ['@lezer/common', '@lezer/highlight', '@lezer/lr', '@moabualruz/rice-flow-regex', 'decimal.js', 'min-dash']);
  for (const file of ['tokens.js', 'index.js', 'highlight.js', 'parser.js'])
    assert.doesNotMatch(readFileSync(join(packageRoot, 'src/lezer-feel', file), 'utf8'), /\bprocess\b/, file);
  const require = createRequire(join(packageRoot, 'package.json'));
  const entry = join(dirname(require.resolve('decimal.js/package.json')), 'decimal.mjs');
  const text = readFileSync(entry, 'utf8');
  assert.deepEqual(ts.preProcessFile(text, true, true).importedFiles, []);
  assert.doesNotMatch(text, /\bprocess\b|\brequire\(|\bglobalThis\b|\bwindow\b/);
  // The only host reference is the optional crypto source of Decimal.random, which the evaluator never enables.
  assert.match(readFileSync(join(packageRoot, 'src/number.ts'), 'utf8'), /crypto: false/);
});

test('the identity digest is current', async () => {
  const { IMPLEMENTATION_DIGEST } = await import('../dist/identity.generated.js');
  assert.match(IMPLEMENTATION_DIGEST, /^[0-9a-f]{64}$/);
  const { feelIdentity } = await import('../dist/index.js');
  assert.deepEqual(feelIdentity, { id: 'rice-flow.feel', version: manifest.version, implementationDigest: IMPLEMENTATION_DIGEST });
});
