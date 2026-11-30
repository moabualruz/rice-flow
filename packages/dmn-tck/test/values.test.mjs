import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareValues, durationValue, normalizeTemporal, parseResultsCsv } from '../src/index.ts';

const v = (t, s) => ({ k: 'value', t, s });
const eq = (expected, actual) => compareValues(expected, actual);

test('numbers compare within an absolute 1e-8 and report exactness', () => {
  assert.deepEqual(eq(v('decimal', '1.50'), { k: 'number', decimal: '1.5' }), { equal: true, exact: true });
  assert.deepEqual(eq(v('double', '1.0E-5'), { k: 'number', decimal: '0.00001' }), { equal: true, exact: true });
  assert.deepEqual(eq(v('decimal', '0.3333333333333333333333333333333333'), { k: 'number', decimal: '0.33333333333' }), { equal: true, exact: false });
  assert.equal(eq(v('decimal', '1'), { k: 'number', decimal: '1.00000001' }).equal, false);
  assert.equal(eq(v('decimal', '1'), { k: 'string', s: '1' }).equal, false);
});

test('strings, booleans and nulls compare strictly', () => {
  assert.equal(eq(v('string', 'a'), { k: 'string', s: 'a' }).equal, true);
  assert.equal(eq(v('string', 'a'), { k: 'string', s: 'a ' }).equal, false);
  assert.equal(eq(v('boolean', 'true'), { k: 'boolean', b: true }).equal, true);
  assert.equal(eq(v('boolean', 'false'), { k: 'null' }).equal, false);
  assert.equal(eq({ k: 'null' }, { k: 'null' }).equal, true);
  assert.equal(eq({ k: 'null' }, { k: 'boolean', b: false }).equal, false);
  assert.equal(eq(v('string', 'a'), { k: 'opaque', description: 'range' }).equal, false);
  assert.equal(eq(v('gYear', '2020'), { k: 'string', s: '2020' }).equal, false);
});

test('temporal values normalize fractional seconds and a zero offset', () => {
  assert.equal(normalizeTemporal('10:00:00.000+00:00'), '10:00:00Z');
  assert.equal(normalizeTemporal('2020-01-01T10:00:00.50Z'), '2020-01-01T10:00:00.5Z');
  assert.equal(eq(v('dateTime', '2020-01-01T10:00:00Z'), { k: 'dateTime', s: '2020-01-01T10:00:00+00:00' }).equal, true);
  assert.equal(eq(v('time', '10:00:00+01:00'), { k: 'time', s: '10:00:00Z' }).equal, false);
  assert.equal(eq(v('date', '2020-01-01'), { k: 'dateTime', s: '2020-01-01T00:00:00' }).equal, false);
});

test('durations compare by value in months and seconds', () => {
  assert.equal(eq(v('duration', 'P1Y2M'), { k: 'duration', s: 'P14M' }).equal, true);
  assert.equal(eq(v('duration', 'P1DT12H'), { k: 'duration', s: 'PT36H' }).equal, true);
  assert.equal(eq(v('duration', '-PT1.5S'), { k: 'duration', s: '-PT1.500S' }).equal, true);
  assert.equal(eq(v('duration', 'P1M'), { k: 'duration', s: 'P30D' }).equal, false);
  assert.equal(durationValue('PT'), undefined);
  assert.equal(durationValue('P'), undefined);
});

test('lists compare in order and contexts by entry name', () => {
  const list = { k: 'list', items: [v('decimal', '1'), v('decimal', '2')] };
  assert.equal(
    eq(list, {
      k: 'list',
      items: [
        { k: 'number', decimal: '1' },
        { k: 'number', decimal: '2' },
      ],
    }).equal,
    true,
  );
  assert.equal(
    eq(list, {
      k: 'list',
      items: [
        { k: 'number', decimal: '2' },
        { k: 'number', decimal: '1' },
      ],
    }).equal,
    false,
  );
  const context = {
    k: 'context',
    entries: [
      ['a', v('string', 'x')],
      ['b', { k: 'null' }],
    ],
  };
  assert.equal(
    eq(context, {
      k: 'context',
      entries: [
        ['b', { k: 'null' }],
        ['a', { k: 'string', s: 'x' }],
      ],
    }).equal,
    true,
  );
  assert.equal(eq(context, { k: 'context', entries: [['a', { k: 'string', s: 'x' }]] }).equal, false);
});

test('results files parse quoted, bare and folder-prefixed rows', () => {
  const rows = parseResultsCsv('"compliance-level-2/0001-x","0001-x-test-01","001","SUCCESS",""\nTestCases/compliance-level-2/0001-x,0001-x-test-01,002,ERROR,"a, ""b"""\r\n');
  assert.deepEqual(
    rows.map((r) => [r.key.folder, r.key.id, r.result, r.message]),
    [
      ['compliance-level-2/0001-x', '001', 'SUCCESS', ''],
      ['compliance-level-2/0001-x', '002', 'ERROR', 'a, "b"'],
    ],
  );
  assert.throws(() => parseResultsCsv('a,b,c,PASSED,'), /malformed/);
});
