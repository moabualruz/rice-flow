// The outbox forgets a document once the search backend accepted it, so the backend may only accept what the server
// confirmed. No server runs here: each test answers for it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileCamundaQuery } from '../src/camunda.ts';
import { createOpenSearchBackend } from '../src/opensearch/index.ts';

const row = {
  name: 'Order',
  resourceName: 'p1.bpmn',
  version: 1,
  versionTag: null,
  processDefinitionId: 'p1',
  tenantId: '<default>',
  processDefinitionKey: '1',
  hasStartForm: false,
  state: 'ACTIVE',
};
const answering = (body, status = 200) =>
  createOpenSearchBackend({ node: 'http://search.invalid', fetch: async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }) });
const put = (backend) => backend.upsert([{ entity: 'processDefinition', key: '1', row, version: 1 }]);
const gone = (backend) => backend.remove([['processDefinition', '1', 1]]);

test('a page that is no answer of the server is a failure', async () => {
  await assert.rejects(put(answering('<html>please sign in</html>')), { code: 'unavailable' });
  await assert.rejects(gone(answering('')), { code: 'unavailable' });
});

test('an answer that leaves a document out is a failure', async () => {
  await assert.rejects(put(answering({ items: [] })), { code: 'unavailable' });
});

test('a document whose index is missing was not stored', async () => {
  await assert.rejects(put(answering({ items: [{ index: { status: 404, error: { type: 'index_not_found_exception' } } }] })), { code: 'unavailable' });
});

test('a newer document and a delete target that is already gone are success', async () => {
  await put(answering({ items: [{ index: { status: 409, error: { type: 'version_conflict_engine_exception' } } }] }));
  await put(answering({ items: [{ index: { status: 201 } }] }));
  await gone(answering({ items: [{ delete: { status: 404, result: 'not_found' } }] }));
});

const query = compileCamundaQuery('processDefinition', {});
const found = { _shards: { total: 2, successful: 2, failed: 0 }, timed_out: false, hits: { total: { value: 1 }, hits: [{ _source: { row } }] } };

test('a search that some shards did not answer is a failure, never a shorter list', async () => {
  assert.equal((await answering(found).search('processDefinition', query)).rows.length, 1);
  const partial = { ...found, _shards: { total: 2, successful: 1, failed: 1, failures: [{ reason: { type: 'node_disconnected_exception' } }] } };
  await assert.rejects(answering(partial).search('processDefinition', query), { code: 'unavailable' });
  await assert.rejects(answering({ ...found, timed_out: true }).search('processDefinition', query), { code: 'unavailable' });
  await assert.rejects(answering('<html>please sign in</html>').search('processDefinition', query), { code: 'unavailable' });
});

test('a document that could not be read is not a missing document', async () => {
  assert.equal(await answering({ _id: '1', found: false }, 404).get('processDefinition', '1'), undefined);
  await assert.rejects(answering({ error: 'Unauthorized' }, 401).get('processDefinition', '1'), { code: 'unavailable' });
  await assert.rejects(answering({ error: { type: 'index_not_found_exception' } }, 404).get('processDefinition', '1'), { code: 'unavailable' });
});

test('a refused refresh or drop is a failure', async () => {
  await assert.rejects(answering({ error: 'Forbidden' }, 403).refresh(), { code: 'unavailable' });
  await assert.rejects(answering({ error: 'Forbidden' }, 403).drop(), { code: 'unavailable' });
});
