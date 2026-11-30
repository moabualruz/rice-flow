// The projector's (valueType, intent) table must cover every pair the token engine emits. The engine's record calls are
// read from its source, so a new intent fails here before it can be silently skipped in production.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { HANDLED } from '../src/core/project.ts';

const engine = readFileSync(new URL('../../bpmn-runtime/src/engine.ts', import.meta.url), 'utf8');

function emittedPairs() {
  const pairs = new Set();
  for (const m of engine.matchAll(/this\.record\(\s*'(\w+)',\s*'(\w+)'/g)) pairs.add(`${m[1]}:${m[2]}`);
  for (const m of engine.matchAll(/this\.record\(\s*\w+\s*\?\s*'(\w+)'\s*:\s*'(\w+)'\s*,\s*'(\w+)'/g)) {
    pairs.add(`${m[1]}:${m[3]}`);
    pairs.add(`${m[2]}:${m[3]}`);
  }
  for (const m of engine.matchAll(/this\.record\([^,]*===\s*'message'\s*\?\s*'(\w+)'\s*:\s*'(\w+)'\s*,\s*'(\w+)'/g)) {
    pairs.add(`${m[1]}:${m[3]}`);
    pairs.add(`${m[2]}:${m[3]}`);
  }
  for (const m of engine.matchAll(/this\.record\(\s*'(\w+)',\s*(\w+)\s*\?\s*'(\w+)'\s*:\s*'(\w+)'/g)) {
    pairs.add(`${m[1]}:${m[3]}`);
    pairs.add(`${m[1]}:${m[4]}`);
  }
  for (const m of engine.matchAll(/this\.recordElement\(\s*'(\w+)'/g)) pairs.add(`elementInstance:${m[1]}`);
  return [...pairs].sort();
}

test('every (valueType, intent) the engine emits is handled by the projector', () => {
  const pairs = emittedPairs();
  assert.ok(pairs.length >= 20, `found only ${pairs.length} pairs; the scan no longer matches the engine source`);
  const missing = pairs.filter((p) => {
    const [valueType, intent] = p.split(':');
    return !HANDLED[valueType]?.includes(intent);
  });
  assert.deepEqual(missing, []);
});

test('the engine source has no record call the scan cannot read', () => {
  const calls = [...engine.matchAll(/this\.record(?:Element)?\(/g)].length;
  const definitions = [...engine.matchAll(/^\s*record(?:Element)?\(/gm)].length;
  const readable = [...engine.matchAll(/this\.record\(\s*(?:'\w+'|\w+\s*\?|[^,]*===\s*'message'\s*\?)|this\.recordElement\(\s*'\w+'/g)].length;
  assert.equal(readable, calls - 0, `${calls - readable} record calls use a form the scan does not parse (definitions: ${definitions})`);
});
