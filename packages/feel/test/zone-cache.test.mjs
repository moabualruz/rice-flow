import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isValidZone } from '../dist/calendar.js';

test('zone cache retries unknown names and shares letter case', (t) => {
  const formats = t.mock.method(Intl, 'DateTimeFormat');
  for (let i = 0; i < 2; i++) assert.equal(isValidZone('Europe/MissingZone'), false);
  assert.equal(formats.mock.callCount(), 2, 'unknown zone was cached');
  assert.equal(isValidZone('Europe/Paris'), true);
  assert.equal(isValidZone('Europe/PARIS'), true);
  assert.equal(formats.mock.callCount(), 3);
});
