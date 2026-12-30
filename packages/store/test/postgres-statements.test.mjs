// Exercise the statements without a server. The shared contract runs them against PostgreSQL.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileCamundaQuery } from '../src/camunda.ts';
import { BulkError } from '../src/errors.ts';
import { createPostgresStore } from '../src/postgres/index.ts';
import { compileAggregate } from '../src/postgres/sql.ts';

async function recordingStore(t, answer, options = {}) {
  const statements = [];
  const client = {
    release() {},
    async query(sql, values) {
      statements.push({ sql, values });
      const rows = sql.includes('text_language') ? [{ value: 'english' }] : (answer(sql, values) ?? []);
      return { rows, rowCount: sql.startsWith('DELETE FROM rice_flow.rf_search_outbox') ? values[0].length : rows.length };
    },
  };
  const pool = { options: {}, query: client.query, connect: async () => client };
  const store = await createPostgresStore({ pool, migrate: false, ...options });
  t.after(() => store.close());
  return { store, statements };
}

test('a publication saved as just a message key replays without routing', async (t) => {
  const { store } = await recordingStore(t, (sql, values) => {
    if (sql.includes('rf_operation') && values[0] === 'publish:old') return [{ value: '42' }];
  });
  const result = await store.correlation.publish({ name: 'paid', tenantId: '<default>', correlationKey: 'o-1', variables: {}, timeToLiveMs: 1000, operationId: 'old' });
  assert.deepEqual(result, { messageKey: '42', duplicate: false, buffered: true, deliveries: [] });
});

test('rank SQL checks pagination and keeps the default page', async (t) => {
  const { store } = await recordingStore(t, () => []);
  const rank = (page) => store.sql.rank('processDefinition', { query: 'receipt', ...page });
  assert.throws(() => rank({ limit: -1 }), { code: 'invalid-query' });
  assert.throws(() => rank({ from: 0.5 }), { code: 'invalid-query' });
  assert.match(rank({}).text, /LIMIT 10 OFFSET 0$/);
});

test('one statement writes the selected jobs and queues their search updates', async (t) => {
  let now = 0;
  const { store, statements } = await recordingStore(
    t,
    (sql) => {
      if (sql.includes('SKIP LOCKED')) {
        now = 500;
        return ['2', '10'].map((jobKey) => ({ data: { jobKey, type: 'pay', retries: 1, deadline: null } }));
      }
    },
    { clock: () => now, search: { ensure() {} }, searchSync: 'manual' },
  );
  const rows = await store.jobs.claim('pay', 'worker', 2, 1000, 0);
  const writes = statements.filter(({ sql }) => /INSERT INTO|UPDATE rice_flow/.test(sql));
  assert.equal(writes.length, 1);
  assert.match(writes[0].sql, /rf_search_outbox/);
  assert.deepEqual(
    rows.map((row) => Date.parse(row.deadline)),
    [1500, 1500],
  );
});

test('instance equality and numeric key ordering use the physical columns', async (t) => {
  const { store } = await recordingStore(t, () => []);
  const sql = (entity) => store.sql.search(entity, compileCamundaQuery(entity, { filter: { processInstanceKey: '12' } })).text;
  assert.match(sql('variable'), /t\.process_instance_key = \$2::text/);
  assert.match(sql('processInstance'), /ORDER BY \(t\.key\)::numeric/);
  assert.match(sql('variable'), /ORDER BY \(t\.key\)::numeric ASC NULLS LAST/);
  for (const entity of ['batchOperationItem', 'correlatedMessageSubscription']) assert.match(sql(entity), /data->>'processInstanceKey'/);
  assert.doesNotMatch(sql('decisionInstance'), /key\)::numeric/);
});

test('latest reads one indexed version under the group lock and updates only changed flags', async (t) => {
  const { store, statements } = await recordingStore(t, (sql) => (sql.includes('ORDER BY') ? [{ version: 4 }] : []), { search: { ensure() {} }, searchSync: 'manual' });
  const row = {
    name: 'Order',
    resourceName: 'p.bpmn',
    version: 4,
    versionTag: null,
    processDefinitionId: 'p',
    tenantId: 'a',
    processDefinitionKey: '1',
    hasStartForm: false,
    state: 'ACTIVE',
  };
  await store.projections.write([{ entity: 'processDefinition', row }]);
  const queries = statements.map(({ sql }) => sql);
  const lock = queries.findIndex((sql) => sql.includes('pg_advisory_xact_lock'));
  assert.ok(lock >= 0 && lock < queries.findIndex((sql) => sql.includes('INSERT INTO rice_flow.rf_entity')));
  const reads = queries.filter((sql) => sql.includes('FROM rice_flow.rf_entity'));
  assert.doesNotMatch(reads.join('\n'), /SELECT data FROM/);
  assert.match(reads.join('\n'), /ORDER BY \(data->>'version'\)::int DESC LIMIT 1/);
  const update = queries.find((sql) => sql.includes('UPDATE rice_flow.rf_entity'));
  assert.match(update, /IS DISTINCT FROM/);
  assert.match(update, /rf_search_outbox/);
});

test('the outbox keeps refused versions and drains later rows before reporting failure', async (t) => {
  const queue = ['1', '2', '3'].map((id) => ({ id, entity: 'variable', key: id }));
  const sent = [];
  const search = {
    ensure() {},
    remove() {},
    upsert(rows) {
      sent.push(rows.map((r) => r.key));
      if (rows.some((r) => r.key === '1')) throw new BulkError('refused', [0]);
    },
  };
  const { store } = await recordingStore(
    t,
    (sql, [arg] = []) => {
      if (sql.startsWith('SELECT id,')) return queue.filter((r) => r.id > arg).slice(0, 2);
      if (sql.startsWith('SELECT e.entity')) return queue.map((r) => ({ ...r, data: {} }));
      if (sql.startsWith('DELETE FROM')) {
        for (const id of arg)
          queue.splice(
            queue.findIndex((r) => r.id === id),
            1,
          );
      }
    },
    { search, searchSync: 'manual' },
  );
  await assert.rejects(store.syncSearch(), { code: 'unavailable' });
  assert.deepEqual(sent, [['1', '2'], ['3']]);
  assert.deepEqual(
    queue.map((r) => r.id),
    ['1'],
  );
});

test('a failed refresh is retried on an idle drain and after reopening', async (t) => {
  let queued = true;
  let attempts = 0;
  let marker;
  const search = {
    ensure() {},
    upsert() {},
    remove() {},
    refresh() {
      if (++attempts <= 2) throw new Error('refresh failed');
    },
  };
  const open = () =>
    recordingStore(
      t,
      (sql, values) => {
        if (sql.includes('rf_meta')) {
          if (sql.startsWith('INSERT')) marker = values[0];
          if (sql.startsWith('SELECT')) return marker ? [{ value: marker }] : [];
          if (sql.startsWith('DELETE') && marker === values[0]) marker = undefined;
        }
        if (sql.startsWith('SELECT id,') && queued) return [{ id: '1', entity: 'variable', key: '1' }];
        if (sql.startsWith('DELETE FROM')) queued = false;
      },
      { search },
    );
  const { store } = await open();
  await assert.rejects(store.syncSearch(), /refresh failed/);
  assert.equal(queued, false);
  await assert.rejects(store.syncSearch(), /refresh failed/, 'idle drain lost the refresh');
  const { store: reopened } = await open();
  await reopened.syncSearch();
  await reopened.syncSearch();
  assert.equal(attempts, 3);
  assert.equal(marker, undefined);
});

test('aborting a drain cancels indexing and keeps the batch pending', async (t) => {
  const controller = new AbortController();
  const search = {
    ensure() {},
    upsert() {},
    remove(_, signal) {
      controller.abort();
      signal?.throwIfAborted();
    },
  };
  const { store, statements } = await recordingStore(
    t,
    (sql, [after] = []) => {
      if (sql.startsWith('SELECT id,') && after === '0') return [{ id: '1', entity: 'variable', key: '1' }];
    },
    { search, searchSync: 'manual' },
  );
  await assert.rejects(store.syncSearch(controller.signal), { name: 'AbortError' });
  const claim = statements.find(({ sql }) => sql.includes('SET owner = $2'));
  const release = statements.find(({ sql }) => sql.includes('SET owner = NULL'));
  assert.deepEqual(release.values, [['1'], claim.values[1]]);
  assert.match(release.sql, /AND owner = \$2/);
  assert.ok(!statements.some(({ sql }) => sql.startsWith('DELETE FROM')));
});

test('date SQL cuts fractions before parsing filters, cursors and sort keys', async (t) => {
  const { store } = await recordingStore(t, () => []);
  const query = compileCamundaQuery('processInstance', {
    filter: { startDate: { $gte: '2026-01-01T00:00:00.123999999Z', $in: ['2026-01-01T00:00:00.123Z'] } },
    sort: [{ field: 'startDate' }],
    page: { after: Buffer.from('["2026-01-01T00:00:00.123Z",9]').toString('base64') },
  });
  const sql = store.sql.search('processInstance', query).text;
  assert.ok(sql.includes("rf_instant(regexp_replace(t.data->>'startDate'"), 'row retains submillisecond precision');
  assert.match(sql, /ORDER BY rice_flow[.]rf_instant[(]regexp_replace/);
  assert.ok(sql.includes('ANY(ARRAY(SELECT rice_flow.rf_instant(regexp_replace(v,'), 'date membership must compare individual instants');
  assert.ok((sql.match(/rf_instant[(]regexp_replace[(][$]/g) ?? []).length >= 2);
  assert.ok(sql.includes("'([.][0-9]{3})[0-9]+', '\\1'"));
});

test('date SQL groups and counts distinct instants', () => {
  const { text } = compileAggregate('rice_flow', 'processInstance', { where: { kind: 'all' }, groupBy: ['startDate'], distinct: 'startDate', limit: 5 });
  assert.ok(text.startsWith('SELECT rice_flow.rf_instant('), 'group uses raw date text');
  assert.ok(text.includes('count(DISTINCT rice_flow.rf_instant('));
});

test('RUM orders the boundary ties before pagination', async (t) => {
  const { store } = await recordingStore(t, (sql) => (sql.includes('pg_extension') ? [{ extname: 'rum' }] : []), { ranking: 'rum' });
  for (const [entity, key] of [
    ['processDefinition', 't.key::numeric'],
    ['decisionInstance', 't.key COLLATE "C"'],
  ]) {
    const { text } = store.sql.rank(entity, { query: 'receipt', from: 2, limit: 1 });
    assert.ok(text.endsWith(`ORDER BY t.distance, ${key} LIMIT 1 OFFSET 2`), text);
    assert.match(text, /ORDER BY distance FETCH FIRST 3 ROWS WITH TIES/);
  }
});

test('PostgreSQL date groups preserve driver milliseconds', async (t) => {
  const { store } = await recordingStore(t, () => [{ g0: new Date(123), n: '2' }]);
  const groups = await store.projections.aggregate('processInstance', { where: { kind: 'all' }, groupBy: ['startDate'], limit: 5 });
  assert.deepEqual(groups, [{ values: ['1970-01-01T00:00:00.123Z'], count: 2 }]);
});

test('PostgreSQL ranks tied decision keys as text', async (t) => {
  const { store } = await recordingStore(t, () => ['9-1', '72-1'].map((decisionEvaluationInstanceKey) => ({ data: { decisionEvaluationInstanceKey }, score: 1 })));
  const hits = await store.projections.rank('decisionInstance', { query: 'tier' });
  assert.deepEqual(
    hits.map((h) => h.row.decisionEvaluationInstanceKey),
    ['72-1', '9-1'],
  );
});

test('release locks the process before reading start names and locking partitions', async (t) => {
  const { store, statements } = await recordingStore(t, (sql) => {
    if (sql.startsWith('SELECT tenant_id, bpmn_process_id')) return [{ tenant_id: 't', bpmn_process_id: 'p', correlation_key: 'k' }];
    if (sql.includes('rf_start WHERE')) return [{ data: { name: 'paid' } }];
  });
  await store.correlation.releaseStart('1');
  const order = statements.map(({ sql }) => sql).filter((sql) => /advisory|rf_start WHERE/.test(sql));
  assert.match(order[0], /hashtextextended\(\$1, 11\)/);
  assert.match(order[1], /rf_start WHERE/);
  assert.match(order[2], /hashtextextended\(\$1, 7\)/);
});

test('a concurrent reservation winner is checked before reporting success', async (t) => {
  let winner;
  const { store } = await recordingStore(t, (sql) => {
    if (sql.includes('FOR SHARE')) return [{ data: { state: 'ACTIVE' } }];
    if (sql.startsWith('SELECT definition_key') && winner) return [{ definition_key: winner }];
    if (sql.startsWith('INSERT INTO rice_flow.rf_start_reservation')) {
      winner = '2';
      if (!sql.includes('ON CONFLICT DO NOTHING')) throw Object.assign(new Error('duplicate key'), { code: '23505' });
    }
  });
  await assert.rejects(store.projections.reserveStart('1', '3'), { code: 'conflict' });
});

test('search sends a committed claim and acknowledges it in a separate transaction', async (t) => {
  const search = {
    ensure() {},
    upsert() {},
    remove(refs) {
      assert.equal(statements.at(-1).sql, 'COMMIT', 'search still holds a transaction');
      assert.deepEqual(refs, [['variable', '1', 42]]);
    },
  };
  const { store, statements } = await recordingStore(
    t,
    (sql, [after] = []) => {
      if (sql.startsWith('SELECT id,') && after === '0') return [{ id: '42', entity: 'variable', key: '1' }];
    },
    { search, searchSync: 'manual' },
  );
  assert.equal(await store.syncSearch(), 1);
  const ack = statements.find(({ sql }) => sql.startsWith('DELETE FROM'));
  assert.match(ack.sql, /owner =/);
  assert.deepEqual(ack.values[0], ['42']);
});

test('a reservation cannot replace a winner projected between the read and insert', async (t) => {
  let projected = false;
  const { store } = await recordingStore(t, (sql, args) => {
    if (sql.includes('FOR SHARE')) return [{ data: { state: 'ACTIVE' } }];
    if (args?.[0] === 'processInstance' && projected) return [{ data: { processDefinitionKey: '2' } }];
    if (sql.startsWith('INSERT INTO rice_flow.rf_start_reservation')) projected = true;
  });
  await assert.rejects(store.projections.reserveStart('1', '3'), { code: 'conflict' });
});

test('an immediate drain checks its own pending rows before consuming a refresh marker', async (t) => {
  let writer;
  let checks = 0;
  let refreshed = false;
  const search = {
    ensure() {},
    refresh() {
      refreshed = true;
    },
  };
  const { store, statements } = await recordingStore(
    t,
    (sql, args) => {
      if (sql.includes('set_config')) writer = args[0];
      if (sql.startsWith('SELECT 1 FROM rice_flow.rf_search_outbox')) {
        assert.equal(args[0], writer);
        return ++checks === 1 ? [{}] : [];
      }
      if (sql.startsWith('SELECT value FROM rice_flow.rf_meta') && checks === 2) return [{ value: 'ready' }];
    },
    {
      search,
      claimPollMs: 0,
      onSearchError(error) {
        throw error;
      },
    },
  );
  await store.projections.write([{ entity: 'form', key: '1', delete: true }]);
  assert.ok(writer);
  assert.equal(checks, 2);
  assert.equal(refreshed, true);
  assert.deepEqual(statements.find(({ sql }) => sql.startsWith('DELETE FROM rice_flow.rf_meta')).values, ['ready']);
});

test('an immediate write refreshes without chasing later outbox arrivals', async (t) => {
  let high = 1;
  let refreshed = false;
  const search = {
    ensure() {},
    upsert() {},
    remove() {
      if (++high > 3) throw new Error('drain chased later writes');
    },
    refresh() {
      refreshed = true;
    },
  };
  const { store } = await recordingStore(
    t,
    (sql, [after, through] = []) => {
      if (sql.includes('max(id)')) return [{ high: String(high) }];
      if (sql.startsWith('SELECT id,')) {
        const id = Number(after) + 1;
        if (id <= high && (!sql.includes('id <= $2') || id <= Number(through))) return [{ id: String(id), entity: 'variable', key: String(id) }];
      }
      if (sql.startsWith('SELECT value') && sql.includes('search_refresh')) return [{ value: 'due' }];
    },
    { search, onSearchError: assert.fail },
  );
  await store.projections.write([{ entity: 'processDefinition', key: '1', delete: true }]);
  assert.equal(high, 2);
  assert.equal(refreshed, true);
});

test('a timer locks the deployment group before the definition and checks active versions after both locks', async (t) => {
  const definition = { processDefinitionKey: '1', processDefinitionId: 'order', tenantId: 't', state: 'ACTIVE' };
  const { store, statements } = await recordingStore(t, (sql, values) => {
    if (sql.includes('ORDER BY')) return [{ data: { ...definition, processDefinitionKey: '2' } }];
    if (sql.startsWith('SELECT data') && values[0] !== 'processInstance') return [{ data: definition }];
  });
  await assert.rejects(store.projections.reserveStart('1', '3', 'timer'), { code: 'invalid-state' });
  const group = statements.findIndex(({ sql }) => sql.includes('pg_advisory_xact_lock'));
  const row = statements.findIndex(({ sql }) => sql.includes('FOR SHARE'));
  const latest = statements.findIndex(({ sql }) => sql.includes('ORDER BY'));
  assert.ok(group >= 0 && group < row && row < latest);
  assert.deepEqual(statements[latest].values, ['processDefinition', 'processDefinitionId', 'order', 't', true]);
});
