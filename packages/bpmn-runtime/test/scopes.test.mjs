import assert from 'node:assert/strict';
import test from 'node:test';
import { runCase } from './corpus/runner.mjs';
import { scopeCases } from './corpus/scope-cases.mjs';

for (const testCase of scopeCases) {
  test(`${testCase.id} (${testCase.clause})`, () => {
    const { problems } = runCase(testCase);
    assert.deepEqual(problems, []);
  });
}
