import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { loadRules, scanText } from './check-private-endpoints.mjs';

const { rules } = loadRules(readFileSync(new URL('./forbidden-private-patterns.txt', import.meta.url), 'utf8'));
const network = ['ts', 'net'].join('.');

test('a host of a private network is found wherever it stands in a word', () => {
  for (const text of [`a.${network}`, `http://my-host.tail1.${network}/x`, `x_host.${network}`, `${'ab.'.repeat(5)}${network}`])
    assert.equal(scanText(text, rules).length, 1, text);
  for (const text of [`.${network}`, `foo.${network}work`]) assert.equal(scanText(text, rules).length, 0, text);
});

test('a long line without a break is read in one pass', () => {
  const start = performance.now();
  assert.deepEqual(scanText('A'.repeat(1_000_000), rules), []);
  assert.ok(performance.now() - start < 5_000);
});
