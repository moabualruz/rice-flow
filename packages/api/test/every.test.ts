import assert from 'node:assert/strict';
import { test } from 'node:test';
import { every } from '../src/every.js';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('rounds never overlap, and stopping waits for the round that runs', async () => {
  let open = 0;
  let most = 0;
  let done = 0;
  const stop = every(
    1,
    async () => {
      open += 1;
      most = Math.max(most, open);
      await pause(15);
      open -= 1;
      done += 1;
    },
    (error) => assert.fail(String(error)),
  );
  while (done < 2) await pause(5);
  await stop();
  assert.equal(most, 1);
  assert.equal(open, 0);
  const after = done;
  await pause(30);
  assert.equal(done, after, 'nothing runs after the stop');
});

test('every failure is reported, the pause grows, and a success resets it', async (t) => {
  const timers = t.mock.method(globalThis, 'setTimeout');
  let rounds = 0;
  const errors: unknown[] = [];
  const stop = every(
    10,
    async () => {
      if (++rounds <= 3) throw new Error(`round ${rounds}`);
    },
    (error) => errors.push(error),
  );
  while (rounds < 5) await pause(5);
  await stop();
  assert.deepEqual(
    errors.map((e) => (e as Error).message),
    ['round 1', 'round 2', 'round 3'],
  );
  const pauses = timers.mock.calls.map((call) => call.arguments[1]).filter((ms) => ms !== 5);
  assert.deepEqual(pauses.slice(0, 4), [20, 40, 80, 10]);
});

test('stopping aborts the running round', async () => {
  let aborted = false;
  const stop = every(
    1,
    async (signal) => {
      signal?.addEventListener('abort', () => {
        aborted = true;
      });
      await pause(10);
    },
    (error) => assert.fail(String(error)),
  );
  await stop();
  assert.ok(aborted, 'running round was not cancelled');
});

test('a reporter that throws does not end the upkeep', async (t) => {
  const logged = t.mock.method(console, 'error', () => undefined);
  let rounds = 0;
  const stop = every(
    1,
    async () => {
      if (++rounds === 1) throw new Error('round');
    },
    () => {
      throw new Error('reporter');
    },
  );
  for (let i = 0; rounds < 3 && i < 100; i++) await pause(5);
  await stop();
  assert.ok(rounds >= 3, `the upkeep ended after ${rounds} rounds`);
  assert.deepEqual(
    logged.mock.calls[0]?.arguments.map((e) => (e as Error).message),
    ['round', 'reporter'],
  );
});
