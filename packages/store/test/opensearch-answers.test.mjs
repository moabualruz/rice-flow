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

test('large payloads stay in the row and keyword limits reach new and existing indices', async () => {
  const mappings = [];
  let docs;
  const backend = createOpenSearchBackend({
    node: 'http://search.invalid',
    fetch: async (url, { method, body }) => {
      if (method === 'HEAD') return new Response(null, { status: url.endsWith('-job') ? 200 : 404 });
      if (method === 'PUT') {
        const data = JSON.parse(body);
        mappings.push([url, data.mappings ?? data]);
        return Response.json({});
      }
      docs = body
        .trim()
        .split('\n')
        .map(JSON.parse)
        .filter((_, i) => i % 2);
      return Response.json({ items: docs.map(() => ({ index: { status: 201 } })) });
    },
  });
  const payload = '界'.repeat(12000);
  const fields = [
    ['processDefinition', 'xml'],
    ['decisionRequirements', 'xml'],
    ['resource', 'content'],
    ['variable', 'fullValue'],
    ['job', 'taskToken'],
  ];
  await backend.ensure();
  await backend.upsert(fields.map(([entity, field]) => ({ entity, key: '1', row: { [field]: payload } })));
  for (const [i, [entity, field]] of fields.entries()) {
    assert.equal(docs[i].row[field], payload);
    assert.ok(!(field in docs[i].f), field);
    const mapping = mappings.find(([url]) => url.endsWith(`-${entity.toLowerCase()}${entity === 'job' ? '/_mapping' : ''}`))[1];
    assert.ok(!(field in mapping.properties.f.properties));
  }
  function check(mapping) {
    if (mapping.type === 'keyword') assert.equal(mapping.ignore_above, 8191);
    for (const child of Object.values(mapping)) if (child && typeof child === 'object') check(child);
  }
  for (const [, mapping] of mappings) check(mapping);
});

test('a bulk refusal identifies only the failed actions for retry', async () => {
  const backend = answering({ items: [{ index: { status: 201 } }, { index: { status: 400 } }] });
  await assert.rejects(backend.upsert(['1', '2'].map((key) => ({ entity: 'processDefinition', key, row }))), { code: 'unavailable', failed: [1] });
});
