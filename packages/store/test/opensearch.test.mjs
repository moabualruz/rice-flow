// The OpenSearch search backend behind the PostgreSQL primary: the shared contract, then the outbox guarantees.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, test } from 'node:test';
import { createOpenSearchBackend } from '../src/opensearch/index.ts';
import { createPostgresStore } from '../src/postgres/index.ts';
import { runContract } from './contract.mjs';
import { startOpenSearch, startPostgres } from './support/containers.mjs';

const [pgServer, osServer] = await Promise.all([startPostgres(), startOpenSearch()]);
after(() => {
  pgServer.stop();
  osServer.stop();
});

async function freshStore(extra = {}) {
  const id = randomBytes(5).toString('hex');
  const schema = `rf_os_${id}`;
  const backend = createOpenSearchBackend({ node: osServer.url, indexPrefix: `rf-test-${id}` });
  const store = await createPostgresStore({ connectionString: pgServer.url, schema, claimPollMs: 20, search: backend, ...extra });
  return {
    store,
    backend,
    seed: (rows) => store.seedRows(rows),
    close: async () => {
      await backend.drop();
      await store.pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await store.close();
    },
  };
}

runContract('opensearch', ({ clock }) => freshStore({ clock }));

const pdef = (key, name) => ({
  name,
  resourceName: `p${key}.bpmn`,
  version: 1,
  versionTag: null,
  processDefinitionId: `p${key}`,
  tenantId: '<default>',
  processDefinitionKey: key,
  hasStartForm: false,
  state: 'ACTIVE',
});

test('manual sync is eventually consistent: search sees writes after syncSearch', async () => {
  const ctx = await freshStore({ searchSync: 'manual' });
  try {
    await ctx.store.projections.write([{ entity: 'processDefinition', row: pdef('1', 'Order') }]);
    assert.equal((await ctx.store.projections.search('processDefinition', {})).items.length, 0);
    assert.equal(await ctx.store.syncSearch(), 1);
    await ctx.backend.refresh();
    assert.deepEqual(
      (await ctx.store.projections.search('processDefinition', {})).items.map((i) => i.name),
      ['Order'],
    );
    await ctx.store.projections.write([{ entity: 'processDefinition', key: '1', delete: true }]);
    await ctx.store.syncSearch();
    await ctx.backend.refresh();
    assert.equal((await ctx.store.projections.search('processDefinition', {})).items.length, 0);
  } finally {
    await ctx.close();
  }
});

test('an older indexed row never overwrites a newer one (external versions)', async () => {
  const ctx = await freshStore();
  try {
    await ctx.backend.upsert([{ entity: 'processDefinition', key: '5', row: pdef('5', 'New'), version: 10 }]);
    await ctx.backend.upsert([{ entity: 'processDefinition', key: '5', row: pdef('5', 'Old'), version: 3 }]);
    await ctx.backend.refresh();
    assert.equal((await ctx.backend.get('processDefinition', '5')).name, 'New');
  } finally {
    await ctx.close();
  }
});

test('a large XML file and a long keyword do not block the next document on an existing index', async () => {
  const ctx = await freshStore({ searchSync: 'manual' });
  try {
    await ctx.backend.ensure();
    const xml = '界'.repeat(12000);
    await ctx.store.projections.write([
      { entity: 'processDefinition', row: { ...pdef('1', 'Order'), xml, versionTag: xml } },
      { entity: 'processDefinition', row: pdef('2', 'Shipping') },
    ]);
    assert.equal(await ctx.store.syncSearch(), 2);
    await ctx.backend.refresh();
    assert.equal((await ctx.backend.get('processDefinition', '1')).xml, xml);
    assert.equal((await ctx.backend.get('processDefinition', '2')).name, 'Shipping');
  } finally {
    await ctx.close();
  }
});
