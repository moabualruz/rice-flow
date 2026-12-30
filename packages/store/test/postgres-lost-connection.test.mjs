// What a lost or odd answer of a server does to the store.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { after, test } from 'node:test';
import pg from 'pg';
import { blockSize } from '../src/keys.ts';
import { createPostgresStore } from '../src/postgres/index.ts';
import { startPostgres } from './support/containers.mjs';

const server = await startPostgres();
after(() => server.stop());

const schemaName = () => `rf_lost_${randomBytes(5).toString('hex')}`;

test('a pool that was given a separate password serves the keys too', async () => {
  const url = new URL(server.url);
  assert.notEqual(url.password, '', 'the server of this test asks for a password');
  const schema = schemaName();
  const pool = new pg.Pool({ host: url.hostname, port: Number(url.port), user: url.username, password: decodeURIComponent(url.password), database: url.pathname.slice(1) });
  const store = await createPostgresStore({ pool, schema });
  try {
    assert.equal(blockSize(await store.projections.allocateKeys(2)), 2);
  } finally {
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await store.close();
    await pool.end();
  }
});

test('the store goes on after the server closed its idle connections', async () => {
  const schema = schemaName();
  const lost = [];
  const name = `lost-${randomBytes(4).toString('hex')}`;
  const url = new URL(server.url);
  url.searchParams.set('application_name', name);
  const store = await createPostgresStore({ connectionString: url.href, schema, onConnectionError: (error) => lost.push(error) });
  const admin = new pg.Client({ connectionString: server.url });
  await admin.connect();
  try {
    await store.projections.allocateKeys(1);
    const ended = await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1', [name]);
    assert.equal(ended.rows.length, 2, 'one idle connection in each pool');
    for (let i = 0; i < 200 && lost.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(lost.length, 2);
    assert.equal(blockSize(await store.projections.allocateKeys(1)), 1);
    assert.equal(await store.projections.get('processDefinition', '1'), undefined);
  } finally {
    await store.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

test('a server that accepts and says nothing ends the wait', { timeout: 10_000 }, async () => {
  const sockets = [];
  const silent = createServer((socket) => sockets.push(socket));
  await new Promise((r) => silent.listen(0, '127.0.0.1', r));
  try {
    const { port } = silent.address();
    await assert.rejects(createPostgresStore({ connectionString: `postgres://x:x@127.0.0.1:${port}/x`, connectTimeoutMs: 200 }), /timeout/);
  } finally {
    for (const socket of sockets) socket.destroy();
    silent.close();
  }
});

test('a transaction that does nothing has a limit, which the connection string can set', async () => {
  const set = new URL(server.url);
  set.searchParams.set('idle_in_transaction_session_timeout', '5000');
  for (const [url, expected] of [
    [server.url, '1min'],
    [set.href, '5s'],
  ]) {
    const schema = schemaName();
    const store = await createPostgresStore({ connectionString: url, schema });
    try {
      const shown = await store.pool.query('SHOW idle_in_transaction_session_timeout');
      assert.equal(shown.rows[0].idle_in_transaction_session_timeout, expected);
    } finally {
      await store.pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await store.close();
    }
  }
});

test('a slow search server does not end the transaction that feeds it', async () => {
  const url = new URL(server.url);
  url.searchParams.set('idle_in_transaction_session_timeout', '100');
  const schema = schemaName();
  const removed = [];
  const search = {
    ensure: async () => {},
    refresh: async () => {},
    upsert: async () => {},
    remove: async (refs) => {
      await new Promise((r) => setTimeout(r, 400));
      removed.push(...refs);
    },
  };
  const store = await createPostgresStore({ connectionString: url.href, schema, search, searchSync: 'manual' });
  try {
    await store.pool.query(`INSERT INTO ${schema}.rf_search_outbox (entity, key) VALUES ('processDefinition', '1')`);
    assert.equal(await store.syncSearch(), 1);
    assert.equal(removed.length, 1);
    assert.equal((await store.pool.query(`SELECT 1 FROM ${schema}.rf_search_outbox`)).rows.length, 0);
  } finally {
    await store.pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await store.close();
  }
});

test('a store that cannot open leaves no connection behind', async () => {
  const name = `left-${randomBytes(4).toString('hex')}`;
  const url = new URL(server.url);
  url.searchParams.set('application_name', name);
  await assert.rejects(createPostgresStore({ connectionString: url.href, schema: schemaName(), migrate: false }));
  const admin = new pg.Client({ connectionString: server.url });
  await admin.connect();
  try {
    let open = 1;
    for (let i = 0; i < 50 && open > 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
      open = (await admin.query('SELECT 1 FROM pg_stat_activity WHERE application_name = $1', [name])).rows.length;
    }
    assert.equal(open, 0);
  } finally {
    await admin.end();
  }
});
