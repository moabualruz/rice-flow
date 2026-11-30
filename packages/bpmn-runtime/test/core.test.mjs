import assert from 'node:assert/strict';
import test from 'node:test';
import { coreCases } from './corpus/core-cases.mjs';
import { runCase } from './corpus/runner.mjs';

for (const testCase of coreCases) {
  test(`${testCase.id} (${testCase.clause})`, () => {
    const { problems } = runCase(testCase);
    assert.deepEqual(problems, []);
  });
}

test('every core case carries clause, provenance and license', () => {
  for (const c of coreCases) {
    assert.ok(c.clause && c.source?.origin && c.source?.license, c.id);
    assert.ok(c.tags.includes('core'), c.id);
  }
  assert.equal(new Set(coreCases.map((c) => c.id)).size, coreCases.length);
});
