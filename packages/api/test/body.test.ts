import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { parseJson } from '../src/camunda/body.ts';

test('decision variables reject rounded numbers at their request path', () => {
  const request = (amount: string) => parseJson(Buffer.from(`{"decisionDefinitionId":"price","variables":{"amount":${amount}}}`));
  assert.throws(() => request('9007199254740993'), { status: 400, message: /variables\.amount.*precision/ });
  for (const value of ['0.100000000000000012345', '1e999', '1e-9999', '9007199254740993']) {
    assert.throws(() => request(`[{"cost":${value}}]`), { status: 400, message: /variables\.amount\[0\]\.cost.*precision/ });
  }
  assert.deepEqual(request('[9007199254740992,1.00e-1,0e-9999,0.10000000000000001,"9007199254740993"]'), {
    decisionDefinitionId: 'price',
    variables: { amount: [9007199254740992, 0.1, 0, 0.1, '9007199254740993'] },
  });
});

test('the shared request reader rejects the same precision loss', async () => {
  const { readJson } = await import('../src/http.ts');
  const body = Readable.from(['{"amount":9007199254740993}']) as IncomingMessage;
  await assert.rejects(readJson(body), { status: 400, message: /amount.*precision/ });
});

test('whole JSON numbers keep their value in decimal and exponent notation', () => {
  const request = (token: string) => parseJson(Buffer.from(`{"amount":${token}}`));
  for (const token of ['9007199254740993e0', '9007199254740993.0', '9.007199254740993e15', '-90071992547409930e-1', '1.00000000000000001e21']) {
    assert.throws(() => request(token), { status: 400, message: /amount.*precision/ }, token);
  }
  for (const token of [
    '9007199254740992.0',
    '0.10000000000000001',
    '1e21',
    '1.2345678901234567e+30',
    '1.7976931348623157e+308',
    '9.9999999999999992e+22',
    '1000000000000000128.0',
  ]) {
    assert.deepEqual(request(token), { amount: Number(token) });
  }
});

test('request JSON rejects invalid UTF-8', () => {
  assert.throws(() => parseJson(Buffer.from([34, 0xff, 34])), { status: 400, message: 'Failed to read request' });
  assert.equal(parseJson(Buffer.from('"\uFFFD"')), '\uFFFD');
});

test('request JSON still rejects a leading byte order mark', () => {
  assert.throws(() => parseJson(Buffer.from('\uFEFF{}')), { status: 400, message: 'Failed to read request' });
});
