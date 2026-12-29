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
