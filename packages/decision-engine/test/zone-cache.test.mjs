import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isSupportedZone } from '../dist/facts.js';
import { localDateAt } from '../dist/zones.js';

test('zone cache retries unknown names and shares letter case', (t) => {
  const formats = t.mock.method(Intl, 'DateTimeFormat');
  for (let i = 0; i < 2; i++) assert.equal(isSupportedZone('Europe/MissingZone'), false);
  assert.equal(formats.mock.callCount(), 2, 'unknown zone was cached');
  assert.equal(isSupportedZone('Europe/Paris'), true);
  assert.equal(isSupportedZone('Europe/PARIS'), true);
  assert.equal(formats.mock.callCount(), 3);
});

test('local dates share the formatter across zone spellings', (t) => {
  const formats = t.mock.method(Intl, 'DateTimeFormat');
  const date = (zone) => localDateAt('2026-01-01T00:00:00Z', zone);
  assert.equal(date('Europe/Rome'), '2026-01-01');
  const count = formats.mock.callCount();
  assert.equal(date('Europe/ROME'), '2026-01-01');
  assert.equal(formats.mock.callCount(), count, 'zone spelling allocated another formatter');
});
