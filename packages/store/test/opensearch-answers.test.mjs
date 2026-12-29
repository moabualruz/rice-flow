// The outbox forgets a document once the search backend accepted it, so the backend may only accept what the server
// confirmed. No server runs here: each test answers for it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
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
