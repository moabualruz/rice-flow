import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('the C10 contract entry builds and exports only types so far', async () => {
  const entry = await import('../dist/index.js');
  assert.deepEqual(Object.keys(entry), []);
  const declarations = readFileSync(new URL('../dist/types.d.ts', import.meta.url), 'utf8');
  for (const name of ['JuelProgram', 'JuelNode', 'JuelEvaluator', 'JuelEnvironment', 'JuelResolver', 'JuelHostObject', 'JuelResult', 'JuelValue', 'EvaluatorIdentity', 'Json']) {
    assert.match(declarations, new RegExp(`\\b${name}\\b`), name);
  }
});
