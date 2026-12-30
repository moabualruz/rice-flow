// The PostgreSQL store: the shared contract on a disposable server, then proofs that each search extension is used.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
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

async function pair(t, options = {}, peerOptions = options) {
  const { store, close } = await freshStore(options);
  const pool = new pg.Pool({ connectionString: server.url, max: 1 });
  const peer = await createPostgresStore({ pool, schema: store.schema, migrate: false, ...peerOptions });
  t.after(async () => {
    await peer.close();
    await pool.end();
    await close();
  });
  return { store, peer };
}

// Intercept one completed statement on the peer's single connection.
async function afterStatement(peer, match, run) {
  const client = await peer.pool.connect();
  const query = client.query;
  client.query = function (sql, ...args) {
    if (!match.test(sql)) return query.call(this, sql, ...args);
    this.query = query;
    return query.call(this, sql, ...args).then(async (result) => {
      await run(result);
      return result;
    });
  };
  client.release();
}

test('release and replacement deliver a keyed message under the new start name exactly once', async (t) => {
  const { store, peer } = await pair(t);
  const tenantId = '<default>';
  const replace = (name, subscriptionKey) =>
    store.correlation.replaceStartSubscriptions('order', tenantId, [
      { kind: 'message', name, tenantId, bpmnProcessId: 'order', processDefinitionKey: '100', elementId: 'start', subscriptionKey },
    ]);
  const publish = (name) => store.correlation.publish({ name, tenantId, correlationKey: 'order-1', variables: {}, timeToLiveMs: 60_000 });
  await replace('paid', '3000');
  const [first] = (await publish('paid')).deliveries;
  assert.equal(first.target.kind, 'start');
  await store.correlation.acknowledge(first.deliveryId);
  const key = first.target.keys.start;
  const deploy = async () => {
    await replace('settled', '3001');
    return publish('settled');
  };
  let publication;
  let locked;
  await afterStatement(peer, /SELECT data FROM .*rf_start WHERE/, async () => {
    const probe = await store.pool.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 11)) AS free', [`${store.schema}:${tenantId}:order`]);
    locked = !probe.rows[0].free;
    if (!locked) publication = await deploy();
  });
  const released = await peer.correlation.releaseStart(key);
  publication ??= await deploy();
  assert.deepEqual(
    [...publication.deliveries, ...(released ? [released] : [])].map((d) => d.message.messageKey),
    [publication.messageKey],
  );
  assert.equal(locked, true);
  assert.equal(await store.correlation.releaseStart(key), undefined);
});

test('a stale decision write conflicts after another store deletes its requirements', async (t) => {
  const { store, peer } = await pair(t);
  const parent = { decisionRequirementsId: 'drg', decisionRequirementsKey: '500', decisionRequirementsName: 'Drg', tenantId: '<default>' };
  const child = { ...parent, decisionRequirementsVersion: 1, decisionDefinitionId: 'tier', decisionDefinitionKey: '501', name: 'Tier', version: 1 };
  await store.projections.write([
    { entity: 'decisionRequirements', row: { ...parent, resourceName: 'rules.dmn', version: 1 } },
    { entity: 'decisionDefinition', row: child },
  ]);
  const current = await store.projections.latestVersion('decisionRequirements', 'drg', parent.tenantId);
  assert.ok(current);
  let probed = false;
  await afterStatement(peer, /DELETE FROM .*rf_entity WHERE entity = 'decisionDefinition'/, async () => {
    await assert.rejects(store.pool.query(`SELECT key FROM ${store.schema}.rf_entity WHERE entity = 'decisionRequirements' AND key = '500' FOR SHARE NOWAIT`), { code: '55P03' });
    probed = true;
  });
  assert.equal(await peer.projections.deleteDecisionRequirements(current.decisionRequirementsKey), 1);
  assert.ok(probed);
  assert.equal(await store.projections.latestVersion('decisionDefinition', 'tier', parent.tenantId), undefined);
  await assert.rejects(store.projections.write([{ entity: 'decisionDefinition', row: { ...child, decisionDefinitionKey: '502' } }]), { code: 'conflict' });
  assert.equal(await store.projections.get('decisionDefinition', '502'), undefined);
});

test('two reservations for one instance agree on the winning definition', async (t) => {
  const { store, peer } = await pair(t);
  await store.projections.write(['1', '2'].map((key) => ({ entity: 'processDefinition', row: { ...pdef(key, 'Order'), processDefinitionId: 'order', version: Number(key) } })));
  await afterStatement(peer, /SELECT definition_key FROM .*rf_start_reservation/, async ({ rows }) => {
    assert.deepEqual(rows, []);
    await store.projections.reserveStart('1', '3');
  });
  await assert.rejects(peer.projections.reserveStart('2', '3'), { code: 'conflict' });
  assert.equal(await peer.projections.reservedDefinition('3'), '1');
  await peer.projections.reserveStart('1', '3');
});

test('a paused search send frees the only connection and row lock and excludes another worker', async (t) => {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const sent = [];
  const search = {
    ensure() {},
    remove() {},
    async upsert(rows) {
      sent.push(...rows);
      entered.resolve(undefined);
      if (sent.length === 1) await resume.promise;
    },
  };
  const { store, peer } = await pair(t, { search, searchSync: 'manual' });
  await store.projections.write([{ entity: 'processDefinition', row: pdef('1', 'Order') }]);
  const drain = peer.syncSearch();
  try {
    await Promise.race([entered.promise, drain]);
    assert.equal(peer.pool.idleCount, 1);
    assert.equal((await peer.projections.get('processDefinition', '1'))?.name, 'Order');
    const locked = await store.pool.query(`SELECT id FROM ${store.schema}.rf_search_outbox ORDER BY id FOR UPDATE NOWAIT`);
    assert.equal(sent[0].version, Number(locked.rows.at(-1).id));
    assert.equal(await store.syncSearch(), 0);
    assert.equal(sent.length, 1);
  } finally {
    resume.resolve(undefined);
    await drain;
  }
  assert.equal(await drain, 1);
  assert.equal(await store.syncSearch(), 0);
});

test('an abandoned search claim is reclaimable after expiry', async (t) => {
  const removed = [];
  const search = {
    ensure() {},
    upsert() {},
    remove(refs) {
      removed.push(...refs);
    },
  };
  const { store, peer } = await pair(t, { search, searchSync: 'manual' });
  const table = `${store.schema}.rf_search_outbox`;
  const result = await store.pool.query(
    `INSERT INTO ${table} (entity, key, owner, lease_until) VALUES ('variable', '1', gen_random_uuid(), clock_timestamp() + interval '1 minute') RETURNING id`,
  );
  assert.equal(await peer.syncSearch(), 0);
  await store.pool.query(`UPDATE ${table} SET lease_until = clock_timestamp() - interval '1 second'`);
  assert.equal(await peer.syncSearch(), 1);
  assert.deepEqual(removed, [['variable', '1', Number(result.rows[0].id)]]);
});

test('an immediate write waits for its own refresh when a manual worker claims first', async (t) => {
  const sending = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const checked = Promise.withResolvers();
  let visible;
  let indexed;
  const search = {
    ensure() {},
    remove() {},
    async upsert(rows) {
      sending.resolve(undefined);
      await resume.promise;
      indexed = rows[0].row.name;
    },
    refresh() {
      visible = indexed;
    },
  };
  const { store, peer } = await pair(t, { search, searchSync: 'manual' }, { search });
  let drain;
  await afterStatement(peer, /^COMMIT$/, async () => {
    drain = store.syncSearch();
    await Promise.race([sending.promise, drain]);
    peer.pool.once('release', () => peer.pool.once('release', () => checked.resolve(undefined)));
  });
  const write = peer.projections.write([{ entity: 'processDefinition', row: pdef('1', 'Order') }]).then(() => visible);
  try {
    await Promise.race([checked.promise, write]);
  } finally {
    resume.resolve(undefined);
    await drain;
  }
  assert.equal(await write, 'Order');
});

test('a stale search acknowledgement cannot delete a replacement claim', async (t) => {
  const claimed = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const search = {
    ensure() {},
    upsert() {},
    async remove() {
      claimed.resolve(undefined);
      await resume.promise;
    },
  };
  const { store, peer } = await pair(t, { search, searchSync: 'manual' });
  const table = `${store.schema}.rf_search_outbox`;
  await store.pool.query(`INSERT INTO ${table} (entity, key) VALUES ('variable', '1')`);
  const drain = peer.syncSearch();
  try {
    await Promise.race([claimed.promise, drain]);
    const replacement = await store.pool.query(`UPDATE ${table} SET owner = gen_random_uuid() RETURNING owner`);
    resume.resolve(undefined);
    await assert.rejects(drain, { code: 'conflict' });
    assert.deepEqual((await store.pool.query(`SELECT owner FROM ${table}`)).rows, replacement.rows);
  } finally {
    resume.resolve(undefined);
    await drain.catch(() => undefined);
  }
});

test('an immediate refresh leaves a later outbox arrival for the next pass', async (t) => {
  const sent = [];
  let refreshes = 0;
  const search = {
    ensure() {},
    remove() {},
    async upsert(rows) {
      sent.push(...rows.map((r) => r.key));
      if (sent.length === 1) await peer.projections.write([{ entity: 'processDefinition', row: pdef('2', 'Later') }]);
    },
    refresh() {
      refreshes++;
    },
  };
  const { store, peer } = await pair(t, { search }, { search, searchSync: 'manual' });
  await store.projections.write([{ entity: 'processDefinition', row: pdef('1', 'First') }]);
  assert.deepEqual(sent, ['1']);
  assert.equal(refreshes, 1);
  assert.equal(await store.syncSearch(), 1);
  assert.deepEqual(sent, ['1', '2']);
});

test('a timer rechecks the active version after a deployment wins the group lock', async (t) => {
  const { store, peer } = await pair(t);
  const first = pdef('1', 'Order');
  await store.projections.write([{ entity: 'processDefinition', row: first }]);
  await afterStatement(peer, /SELECT data FROM .*rf_entity WHERE entity = \$1 AND key = \$2$/, async () => {
    await store.projections.write([{ entity: 'processDefinition', row: { ...first, processDefinitionKey: '2', version: 2 } }]);
  });
  await assert.rejects(peer.projections.reserveStart('1', '3', 'timer'), { code: 'invalid-state' });
  assert.equal(await peer.projections.reservedDefinition('3'), undefined);
});
