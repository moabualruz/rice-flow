// Cron rules shared by the compiler, the engine and the Temporal adapter. Expected instants are computed by hand from
// the calendar (2026-01-01 is a Thursday).
import assert from 'node:assert/strict';
import test from 'node:test';
import { isCron, nextCron, parseCron } from '../src/index.ts';

const FROM = Date.parse('2026-01-01T00:00:00Z');
const next = (expr, from = FROM, dialect) => {
  const parsed = parseCron(expr, dialect);
  assert.ok(parsed.ok, parsed.message);
  const at = nextCron(parsed.cron, from);
  return at === undefined ? undefined : new Date(at).toISOString();
};

test('field counts select the dialect: Unix (5), Spring (6), Quartz (7)', () => {
  assert.equal(next('0 0 * * *'), '2026-01-02T00:00:00.000Z');
  assert.equal(next('0 */15 * * * *'), '2026-01-01T00:15:00.000Z');
  assert.equal(next('0 0 12 ? * MON-FRI'), '2026-01-01T12:00:00.000Z');
  assert.equal(next('@hourly'), '2026-01-01T01:00:00.000Z');
  assert.equal(parseCron('0 0 * * *').cron.dialect, 'unix');
  assert.equal(parseCron('0 0 0 * * *').cron.dialect, 'spring');
  assert.equal(parseCron('0 0 0 ? * * *').cron.dialect, 'quartz');
});

test('day of week numbering: Spring 0 or 7 is Sunday, Quartz 1 is Sunday', () => {
  assert.equal(next('0 0 0 ? * 0'), '2026-01-04T00:00:00.000Z');
  assert.equal(next('0 0 0 ? * 7'), '2026-01-04T00:00:00.000Z');
  assert.equal(next('0 0 0 ? * 1 *'), '2026-01-04T00:00:00.000Z');
  assert.equal(next('0 0 0 ? * 6'), '2026-01-03T00:00:00.000Z');
  assert.equal(next('0 0 0 ? * 6 *'), '2026-01-02T00:00:00.000Z');
});

test('L, L-n, W, LW, nL and n#k', () => {
  assert.equal(next('0 0 0 L * ?'), '2026-01-31T00:00:00.000Z');
  assert.equal(next('0 0 0 L-2 * ?'), '2026-01-29T00:00:00.000Z');
  assert.equal(next('0 0 0 LW * ?'), '2026-01-30T00:00:00.000Z');
  assert.equal(next('0 0 0 15W * ?'), '2026-01-15T00:00:00.000Z');
  assert.equal(next('0 0 0 17W * ?'), '2026-01-16T00:00:00.000Z');
  assert.equal(next('0 0 0 1W * ?', Date.parse('2026-07-15T00:00:00Z')), '2026-08-03T00:00:00.000Z');
  assert.equal(next('0 0 0 ? * 5L *'), '2026-01-29T00:00:00.000Z');
  assert.equal(next('0 0 9 ? * 6#2 *'), '2026-01-09T09:00:00.000Z');
  assert.equal(next('0 0 9 ? * FRI#2'), '2026-01-09T09:00:00.000Z');
});

test('both day fields restricted: Unix matches either, Spring and Quartz both', () => {
  assert.equal(next('0 0 13 * 5'), '2026-01-02T00:00:00.000Z');
  assert.equal(next('0 0 0 13 * FRI'), '2026-02-13T00:00:00.000Z');
  assert.equal(next('0 0 0 29 2 ?'), '2028-02-29T00:00:00.000Z');
});

test('the next occurrence is strictly after the given instant and has whole seconds', () => {
  assert.equal(next('0 0 0 * * *', Date.parse('2026-01-01T00:00:00.500Z')), '2026-01-02T00:00:00.000Z');
  assert.equal(next('* * * * * *', Date.parse('2026-01-01T00:00:00.500Z')), '2026-01-01T00:00:01.000Z');
  assert.equal(next('0 0 0 1 1 ? 2025'), undefined);
});

test('invalid expressions are refused with a message; ISO cycles are not cron', () => {
  for (const bad of ['61 * * * *', '0 0 * * * * * *', '0 ? * * *', '0 0 0 32 * ?', '0 0 0 ? * 8#1']) assert.equal(parseCron(bad).ok, false, bad);
  assert.equal(isCron('R3/PT10M'), false);
  assert.equal(isCron('PT1H'), false);
  assert.equal(isCron('0 0 * * *'), true);
  assert.equal(isCron('@daily'), true);
});
