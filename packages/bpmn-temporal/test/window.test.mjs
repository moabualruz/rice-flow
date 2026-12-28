// The window that keeps an instance below Temporal's limits of open operations.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createWindow } from '../dist/workflow/window.js';

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
};
const settled = () => new Promise((r) => setImmediate(r));

test('runs at once while there is room, then in order as calls end, also failed ones', async () => {
  const started = [];
  const calls = Array.from({ length: 5 }, deferred);
  const run = createWindow(2, () => (call) => call());
  const results = calls.map((c, i) =>
    run(() => {
      started.push(i);
      return c.promise;
    }),
  );
  assert.deepEqual(started, [0, 1]);
  calls[1].reject(new Error('no'));
  await assert.rejects(results[1], /no/);
  await settled();
  assert.deepEqual(started, [0, 1, 2]);
  calls[0].resolve('a');
  calls[2].resolve('c');
  await settled();
  assert.deepEqual(started, [0, 1, 2, 3, 4]);
  calls[3].resolve('d');
  calls[4].resolve('e');
  assert.deepEqual([await results[0], await results[2], await results[3], await results[4]], ['a', 'c', 'd', 'e']);
});

test('a waiting call starts in the scope of its own caller', async () => {
  const first = deferred();
  let scope = 'first';
  const run = createWindow(1, () => {
    const own = scope;
    return (call) => {
      scope = own;
      return call();
    };
  });
  run(() => first.promise);
  scope = 'second';
  const second = run(async () => scope);
  scope = 'elsewhere';
  first.resolve();
  assert.equal(await second, 'second');
});
