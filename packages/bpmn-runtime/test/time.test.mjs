// Timer dates, durations and cycles: what is refused, and that no result depends on the time zone of the host.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { parseInstant, scheduleTimer } from '../src/index.ts';

const NOW = '2026-01-31T10:00:00.000Z';
const at = (type, value) => {
  const result = scheduleTimer(type, value, NOW);
  return result.ok ? result.schedule.at : result.message;
};

test('a timer date means the same instant on every host', () => {
  const dates = {
    '2026-02-03': '2026-02-03T00:00:00.000Z',
    '2026-02-03 10:00': '2026-02-03T10:00:00.000Z',
    '2026-02-03T10:00': '2026-02-03T10:00:00.000Z',
    '2026-02-03T10:00:00.5Z': '2026-02-03T10:00:00.500Z',
    '2026-06-01T10:00:00+0200': '2026-06-01T08:00:00.000Z',
    '2026-06-01T10:00:00-05:30': '2026-06-01T15:30:00.000Z',
    '2026-06-01T10:00:00@Europe/Berlin': '2026-06-01T08:00:00.000Z',
    '2026-12-01T10:00:00@Europe/Berlin': '2026-12-01T09:00:00.000Z',
    '2026-06-01T10:00:00+02:00@Europe/Berlin': '2026-06-01T08:00:00.000Z',
    '2026-06-01T24:00:00Z': '2026-06-02T00:00:00.000Z',
  };
  for (const [text, expected] of Object.entries(dates)) assert.equal(at('date', text), expected, text);
  const code = `import { parseInstant } from './src/index.ts'; console.log(JSON.stringify(${JSON.stringify(Object.keys(dates))}.map(parseInstant)))`;
  for (const TZ of ['Asia/Tokyo', 'America/New_York']) {
    const host = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      cwd: new URL('..', import.meta.url),
      env: { ...process.env, TZ },
      encoding: 'utf8',
    });
    assert.deepEqual(JSON.parse(host.stdout), Object.keys(dates).map(parseInstant), `${TZ}: ${host.stderr}`);
  }
});

test('a date, time or zone that does not exist is refused', () => {
  for (const text of [
    '2026-02-30',
    '2026-02-30T10:00:00Z',
    '2025-02-29',
    '2026-13-01',
    '2026-02-03T25:00:00Z',
    '2026-02-03T10:61',
    '2026-02-03T10:00:00@Europe/Nowhere',
    '2026-02-03 soon',
    'tomorrow',
  ])
    assert.equal(at('date', text), `invalid timer date '${text}'`);
});

test('a duration that leaves the calendar is refused, not thrown', () => {
  for (const text of ['P999999Y', 'PT99999999999999999S']) {
    assert.equal(at('duration', text), `timer duration '${text}' leaves the calendar`);
    assert.equal(at('cycle', `R/${text}`), `timer cycle 'R/${text}' leaves the calendar`);
  }
});

test('an endless cycle needs a pause', () => {
  for (const text of ['R/PT0S', 'R/P0D', 'R/-PT1S', 'R/2026-02-03T10:00:00Z/PT0S'])
    assert.equal(at('cycle', text), `timer cycle '${text}' repeats without end and without a pause`);
  assert.equal(at('cycle', 'R3/PT0S'), NOW);
});

test('the start of a cycle may name a zone', () => {
  assert.equal(at('cycle', 'R/2026-06-01T10:00:00@Europe/Berlin/P1D'), '2026-06-01T08:00:00.000Z');
  assert.equal(at('cycle', 'R2/2026-06-01T10:00:00@America/Argentina/Salta/PT1H'), '2026-06-01T13:00:00.000Z');
  assert.equal(at('cycle', 'R/P1D/2026-06-01'), "invalid timer cycle period '2026-06-01'");
  for (const text of ['R', 'R/', 'R//P1D', '3/P1D', 'R/P1D/']) assert.match(at('cycle', text), /^(unsupported timer cycle|invalid timer cycle)/, text);
});
