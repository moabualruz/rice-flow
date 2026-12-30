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

test('rank rejects invalid pagination before calling the server', async () => {
  const backend = answering(found);
  await assert.rejects(backend.rank('processDefinition', { query: 'receipt', limit: -1 }), { code: 'invalid-query' });
  await assert.rejects(backend.rank('processDefinition', { query: 'receipt', from: 0.5 }), { code: 'invalid-query' });
});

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

test('a proxy 413 splits in order and reports only oversized documents', async () => {
  const batches = [];
  const backend = createOpenSearchBackend({
    node: 'http://search.invalid',
    fetch: async (_, { body }) => {
      const ids = body
        .trim()
        .split('\n')
        .map(JSON.parse)
        .filter((line) => line.index)
        .map((line) => line.index._id);
      batches.push(ids);
      if (ids.length > 2 || ids.includes('2')) return new Response('<html>too large</html>', { status: 413 });
      return Response.json({ items: ids.map(() => ({ index: { status: 201 } })) });
    },
  });
  await assert.rejects(backend.upsert(['1', '2', '3', '4'].map((key) => ({ entity: 'processDefinition', key, row }))), { failed: [1], message: /413/ });
  assert.deepEqual(batches, [['1', '2', '3', '4'], ['1', '2'], ['1'], ['2'], ['3', '4']]);
});

test('a deadline covers headers and body', async () => {
  for (const stage of ['headers', 'body']) {
    const backend = createOpenSearchBackend({
      node: 'http://search.invalid',
      requestTimeoutMs: 10,
      fetch: async (_, { signal }) => {
        assert.ok(signal, 'missing deadline signal');
        const wait = () =>
          new Promise((_, reject) => {
            const timer = setTimeout(() => reject(new Error('missing deadline')), 500);
            signal.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                reject(signal.reason);
              },
              { once: true },
            );
          });
        if (stage === 'headers') return wait();
        return { status: 200, text: wait };
      },
    });
    await assert.rejects(gone(backend), { name: 'TimeoutError' });
  }
});

test('a refresh fails when a shard failed or none answered, not for a copy without a node', async () => {
  for (const shards of [{ total: 2, successful: 1, failed: 1 }, { total: 2, successful: 0, failed: 0 }, undefined]) {
    await assert.rejects(answering({ _shards: shards }).refresh(), { code: 'unavailable' });
  }
  await answering(found).refresh();
  // A single node cannot place the default replica: total counts it, failed does not.
  await answering({ _shards: { total: 2, successful: 1, failed: 0 } }).refresh();
});

test('cancellation interrupts a response body even with an injected fetch', async () => {
  const controller = new AbortController();
  const backend = createOpenSearchBackend({
    node: 'http://search.invalid',
    signal: controller.signal,
    fetch: async () => ({
      status: 200,
      text: async () => {
        controller.abort();
        await new Promise((resolve) => setTimeout(resolve, 50));
        throw new Error('body kept reading');
      },
    }),
  });
  await assert.rejects(backend.drop(), { name: 'AbortError' });
});

test('rank requests the decision key after score and compares ties as text', async () => {
  const hits = ['9-1', '72-1'].map((decisionEvaluationInstanceKey) => ({ _score: 1, _source: { row: { decisionEvaluationInstanceKey } } }));
  const backend = createOpenSearchBackend({
    node: 'http://search.invalid',
    fetch: async (_, init) => {
      assert.deepEqual(JSON.parse(init.body).sort, [{ _score: { order: 'desc' } }, { 'f.decisionEvaluationInstanceKey': { order: 'asc' } }]);
      return Response.json({ ...found, hits: { total: { value: 2 }, hits } });
    },
  });
  const result = await backend.rank('decisionInstance', { query: 'tier' });
  assert.deepEqual(
    result.map((h) => h.row.decisionEvaluationInstanceKey),
    ['72-1', '9-1'],
  );
});

test('date grouping and distinct request composite date keys', async () => {
  const backend = createOpenSearchBackend({
    node: 'http://search.invalid',
    fetch: async (_, init) => {
      const terms = { terms: { field: 'f.startDate', missing_bucket: true } };
      assert.deepEqual(JSON.parse(init.body).aggs.a.composite.sources, [{ g0: terms }, { d: terms }]);
      return Response.json({ ...found, aggregations: { a: { buckets: [{ key: { g0: 123, d: 123 }, doc_count: 2 }] } } });
    },
  });
  assert.deepEqual(await backend.aggregate('processInstance', { where: { kind: 'all' }, groupBy: ['startDate'], distinct: 'startDate', limit: 5 }), [
    { values: ['1970-01-01T00:00:00.123Z'], count: 2, distinct: 1 },
  ]);
});

test('date paging requests a millisecond boundary and key order', async () => {
  const backend = answering(found);
  const instant = '2026-01-01T00:00:00.123Z';
  const query = compileCamundaQuery('processInstance', { sort: [{ field: 'startDate' }], page: { after: Buffer.from(JSON.stringify([instant, 9])).toString('base64') } });
  const body = await backend.body('processInstance', query);
  assert.deepEqual(body.sort.map(Object.keys), [['f.startDate'], ['f.processInstanceKey']]);
  const clauses = JSON.stringify(body.query);
  assert.ok(clauses.includes(JSON.stringify({ 'f.startDate': { gt: instant } })));
  assert.ok(clauses.includes(JSON.stringify({ 'f.startDate': instant })));
  assert.ok(clauses.includes(JSON.stringify({ 'f.processInstanceKey': { gt: '9' } })));
});
