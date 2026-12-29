// The PostgreSQL store: the shared contract on a disposable server, then proofs that each search extension is used.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { compileCamundaQuery } from '../src/camunda.ts';
import { createPostgresStore } from '../src/postgres/index.ts';
import { runContract } from './contract.mjs';
import { startPostgres } from './support/containers.mjs';

const server = await startPostgres();
after(() => server.stop());

async function freshStore(extra = {}, url = server.url) {
  const schema = `rf_test_${randomBytes(5).toString('hex')}`;
  const store = await createPostgresStore({ connectionString: url, schema, claimPollMs: 20, ...extra });
  return {
    store,
    seed: (rows) => store.seedRows(rows),
    close: async () => {
      await store.pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await store.close();
    },
  };
}

runContract('postgres', ({ clock }) => freshStore({ clock }));

const defs = [
  ['1', 'Café order receipt'],
  ['2', 'Robert shipping handover'],
  ['3', 'Refund approval'],
  ['4', 'Receive goods receipts'],
];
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

/** EXPLAIN a statement with sequential scans disabled, so an applicable index must show up in the plan. */
async function explain(store, sql) {
  const client = await store.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL enable_seqscan = off');
    const r = await client.query(`EXPLAIN (VERBOSE, FORMAT TEXT) ${sql.text}`, sql.values);
    await client.query('ROLLBACK');
    return r.rows.map((row) => row['QUERY PLAN']).join('\n');
  } finally {
    client.release();
  }
}

describe('postgres: search extensions are installed and used', () => {
  let ctx;
  const searchSql = (text) => ctx.store.sql.search('processDefinition', compileCamundaQuery('processDefinition', {}, { text }));
  before(async () => {
    ctx = await freshStore();
    await ctx.seed(defs.map(([key, name]) => ({ entity: 'processDefinition', row: pdef(key, name) })));
    // Enough unrelated rows that each text index beats filtering the entity range, as on a production table.
    const filler = Array.from({ length: 20000 }, (_, i) => ({ entity: 'processDefinition', row: pdef(String(1000 + i), `Filler w${i} zz${i % 97}`) }));
    for (let i = 0; i < filler.length; i += 2000) await ctx.seed(filler.slice(i, i + 2000));
    await ctx.store.pool.query(`ANALYZE ${ctx.store.schema}.rf_entity`);
  });
  after(() => ctx?.close());

  test('required extensions exist and rum is enabled; pg_search is not bundled', async () => {
    const r = await ctx.store.pool.query(`SELECT extname FROM pg_extension ORDER BY extname`);
    const names = r.rows.map((row) => row.extname);
    for (const name of ['btree_gin', 'fuzzystrmatch', 'pg_trgm', 'rum', 'unaccent']) assert.ok(names.includes(name), `${name} missing`);
    assert.deepEqual(ctx.store.capabilities.extensions, { rum: true, pg_search: false });
    assert.equal(ctx.store.capabilities.ranking, 'rum');
  });

  test('unaccent folds the stored text columns', async () => {
    const r = await ctx.store.pool.query(`SELECT search_fold FROM ${ctx.store.schema}.rf_entity WHERE entity = 'processDefinition' AND key = '1'`);
    assert.match(r.rows[0].search_fold, /^cafe order receipt/);
  });

  test('match uses the tsvector GIN index shared with the entity column (btree_gin)', async () => {
    const plan = await explain(ctx.store, searchSql({ query: 'cafe', mode: 'match' }));
    assert.match(plan, /rf_entity_(?:tsv|rum)\b/);
    assert.match(plan, /search_tsv @@/);
    const opclasses = await ctx.store.pool.query(
      "SELECT opc.opcname, am.amname FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_opclass opc ON opc.oid = i.indclass[0] JOIN pg_am am ON am.oid = opc.opcmethod WHERE c.relname = 'rf_entity_tsv' AND n.nspname = $1",
      [ctx.store.schema],
    );
    assert.deepEqual(opclasses.rows, [{ opcname: 'text_ops', amname: 'gin' }]);
  });

  test('the language configuration stems through its own GIN index', async () => {
    const page = await ctx.store.projections.search('processDefinition', {}, { text: { query: 'receipt', mode: 'match', language: 'english' } });
    assert.deepEqual(page.items.map((i) => i.processDefinitionKey).sort(), ['1', '4']);
    const plan = await explain(ctx.store, searchSql({ query: 'receipt', mode: 'match', language: 'english' }));
    assert.match(plan, /rf_entity_tsv_lang/);
  });

  test('substring uses the pg_trgm index', async () => {
    const plan = await explain(ctx.store, searchSql({ query: 'pping han', mode: 'substring' }));
    assert.match(plan, /rf_entity_trgm/);
  });

  test('phonetic uses fuzzystrmatch soundex through the GIN code index', async () => {
    const plan = await explain(ctx.store, searchSql({ query: 'Rupert', mode: 'phonetic' }));
    assert.match(plan, /rf_entity_soundex/);
    assert.ok(plan.includes("(t.entity = 'processDefinition'::text) AND (t.search_soundex @>"), 'the btree_gin entity column and the soundex codes share one index condition');
    assert.match(plan, /soundex/);
  });

  test('fuzzy uses fuzzystrmatch levenshtein', async () => {
    const plan = await explain(ctx.store, searchSql({ query: 'recieve', mode: 'fuzzy' }));
    assert.match(plan, /levenshtein/);
  });

  test('ranked text search orders through the RUM index', async () => {
    const hits = await ctx.store.projections.rank('processDefinition', { query: 'receipt', mode: 'match' });
    assert.deepEqual(hits.map((h) => h.row.processDefinitionKey).sort(), ['1']);
    const plan = await explain(ctx.store, ctx.store.sql.rank('processDefinition', { query: 'order', mode: 'match' }));
    assert.match(plan, /rf_entity_rum/);
  });

  test('fuzzy and substring ranking score with pg_trgm word similarity', async () => {
    const hits = await ctx.store.projections.rank('processDefinition', { query: 'shiping', mode: 'fuzzy' });
    assert.equal(hits[0].row.processDefinitionKey, '2');
    const plan = await explain(ctx.store, ctx.store.sql.rank('processDefinition', { query: 'shiping', mode: 'fuzzy' }));
    assert.match(plan, /word_similarity/);
  });
});

describe('postgres: ParadeDB pg_search (optional, AGPL-3.0, test only)', () => {
  // The ParadeDB image is used only to prove the optional BM25 path; it is never bundled or distributed.
  const PARADEDB_IMAGE = 'paradedb/paradedb:0.27.1-pg17';
  let paradedb;
  let ctx;
  before(async () => {
    paradedb = await startPostgres({ image: PARADEDB_IMAGE });
    ctx = await freshStore({}, paradedb.url);
    await ctx.seed(defs.map(([key, name]) => ({ entity: 'processDefinition', row: pdef(key, name) })));
  });
  after(async () => {
    await ctx?.close();
    paradedb?.stop();
  });

  test('the store enables pg_search and ranks with BM25 through its index', async () => {
    assert.equal(ctx.store.capabilities.extensions.pg_search, true);
    assert.equal(ctx.store.capabilities.ranking, 'bm25');
    const hits = await ctx.store.projections.rank('processDefinition', { query: 'receipt', mode: 'match' });
    assert.ok(hits.some((h) => h.row.processDefinitionKey === '1'));
    const plan = await explain(ctx.store, ctx.store.sql.rank('processDefinition', { query: 'receipt', mode: 'match' }));
    assert.match(plan, /rf_entity_bm25|Custom Scan \(ParadeDB/);
  });
});

test('a closed store refuses work', async () => {
  const { store, close } = await freshStore();
  await close();
  await assert.rejects(store.projections.get('processInstance', '1'), (e) => e.code === 'unavailable');
});

test('instance equality and numeric order share one index scan', async () => {
  const ctx = await freshStore();
  try {
    const { store } = ctx;
    await store.pool.query(`INSERT INTO ${store.schema}.rf_entity (entity, key, process_instance_key, data, search_text)
      SELECT 'variable', k::text, (k % 20)::text, jsonb_build_object('variableKey', k::text, 'processInstanceKey', (k % 20)::text), ''
      FROM generate_series(1, 5000) k`);
    await store.pool.query(`ANALYZE ${store.schema}.rf_entity`);
    const query = compileCamundaQuery('variable', { filter: { processInstanceKey: '12' }, page: { limit: 10 } });
    const plan = await explain(store, store.sql.search('variable', query));
    assert.match(plan, /rf_entity_instance_key_order/);
    assert.doesNotMatch(plan, /\bSort\b/);
  } finally {
    await ctx.close();
  }
});
