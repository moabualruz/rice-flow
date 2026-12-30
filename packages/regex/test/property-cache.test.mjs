import assert from 'node:assert/strict';
import { test } from 'node:test';
import { predicate } from '../dist/backtrack.js';

test('property cache retries unknown names and reuses valid names', (t) => {
  const patterns = t.mock.method(globalThis, 'RegExp');
  const missing = () => predicate('p:MissingProperty');
  assert.throws(missing, /unknown character property/);
  const attempts = patterns.mock.callCount();
  assert.ok(attempts > 0);
  assert.throws(missing, /unknown character property/);
  assert.equal(patterns.mock.callCount(), 2 * attempts, 'unknown property was cached');
  assert.equal(predicate('p:Lu')(65), true);
  const count = patterns.mock.callCount();
  assert.equal(predicate('p:Lu')(65), true);
  assert.equal(patterns.mock.callCount(), count);
  assert.throws(() => predicate('p:lu'), /unknown character property/);
});
