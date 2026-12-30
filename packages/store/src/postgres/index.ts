// The PostgreSQL store: the default primary store and search backend. Every write is one transaction; correlation is
// serialized per (tenantId, name, correlationKey) with a transaction-scoped advisory lock; job claims use
// `FOR UPDATE SKIP LOCKED`; keys come from a one-row counter on a separate short-lived connection so no business
// transaction holds the counter lock. Retryable conflicts (serialization, deadlock, unique races) retry the whole
// transaction.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { compileCamundaQuery, compileRankedQuery, formatCamundaPage } from '../camunda.js';
import { LATEST_FLAGGED, planApply, planRowWrites, reusedRequirements, VERSIONED, versionGroup } from '../core/apply.js';
import {
  checkMessage,
  checkStart,
  checkSubscription,
  checkSubscriptionMigration,
  correlatedRow,
  isInterrupting,
  messageRow,
  migrateSubscription,
  partition,
  primaryDelivery,
  publicationOutcome,
  replayPublication,
  sameSubscription,
  selectInstanceTargets,
  selectStarts,
  startSearchRow,
  subscriptionSearchRow,
} from '../core/correlation.js';
import {
  cancelJob,
  checkClaimArgs,
  checkJobMigration,
  claimJob,
  eventKindOf,
  isClaimable,
  iso,
  jobEvent,
  migrateJob,
  newJobRow,
  reinsertJob,
  transitionJob,
} from '../core/jobs.js';
import { project, rowsNeeded } from '../core/project.js';
import { resourceSearch } from '../core/resource-search.js';
import type {
  CorrelateResult,
  CorrelationTable,
  Delivery,
  DeliveryTarget,
  MessageInput,
  MessageRow,
  PublishResult,
  StartSubscription,
  Subscription,
  SweepResult,
} from '../correlation.js';
import { type Entity, type EntityRow, entitySpec } from '../entities.js';
import { BulkError, StoreError } from '../errors.js';
import { type JobInsert, type JobOutcome, type JobRow, type JobTable, type PendingOutcome, TERMINAL_JOB_STATES } from '../jobs.js';
import { assertKey, assertKeyCount, type Key, type KeyBlock, makeBlock } from '../keys.js';
import type { AggregateGroup, AggregateSpec, BackendPage, ExternalSearchBackend, NormalizedQuery, Predicate, Scalar, SearchBackend } from '../query.js';
import type { ApplyContext, ProjectionRecord, RowWrite } from '../records.js';
import { rowKey, validateRow } from '../rows.js';
import { checkAggregate, rankedOrder, sortGroups } from '../semantics.js';
import {
  DEFAULT_CLAIM_POLL_MS,
  DEFAULT_DELIVERY_LEASE_MS,
  DEFAULT_START_KEY_BLOCK,
  type ProjectionStore,
  type RankedHit,
  type RankedTextQuery,
  type RiceFlowStore,
  START_LEASE_MS,
  START_RESERVATION_MS,
  type StoreOptions,
} from '../store.js';
import { checkIdentifier, type MigrationResult, migrate, type OptionalExtension } from './migrations.js';
import { compileAggregate, compileSearch, instantSql, Params, textPredicate } from './sql.js';

export { MIGRATIONS, OPTIONAL_EXTENSIONS, REQUIRED_EXTENSIONS } from './migrations.js';

export interface PostgresStoreOptions extends StoreOptions {
  /** An existing pool (the caller owns it), or a connection string for a pool the store owns. */
  readonly pool?: pg.Pool;
  readonly connectionString?: string;
  /** Milliseconds to wait for a connection of a pool the store owns, also while all of them are in use. Default 30,000. */
  readonly connectTimeoutMs?: number;
  /** The schema holding the store tables. Default `rice_flow`. */
  readonly schema?: string;
  /** Text search configuration of the language column (stemming). Default `english`. Fixed at the first migration. */
  readonly textLanguage?: string;
  /** Run migrations on start. Default true. */
  readonly migrate?: boolean;
  /** Ranked text search engine: BM25 (pg_search), RUM, or ts_rank_cd. Default `auto`: the best available. */
  readonly ranking?: 'auto' | 'bm25' | 'rum' | 'ts_rank';
  /** An external search backend (OpenSearch) fed through the transactional outbox; PostgreSQL search otherwise. */
  readonly search?: ExternalSearchBackend;
  /** `immediate` (default) indexes and refreshes after each write transaction, so reads see writes; `manual` leaves
   * indexing to `syncSearch` (a pump), which is eventually consistent like Camunda secondary storage. */
  readonly searchSync?: 'immediate' | 'manual';
  /** Indexing failures after a committed write (the rows stay in the outbox and the next sync retries them). */
  readonly onSearchError?: (error: unknown) => void;
  /** An idle connection of a pool the store owns was lost, for example when the server restarted. The pool has already
   * dropped it and the next query opens a new one. The caller listens on a pool it passes in. */
  readonly onConnectionError?: (error: unknown) => void;
}

export interface PostgresCapabilities {
  readonly extensions: Readonly<Record<OptionalExtension, boolean>>;
  readonly textLanguage: string;
  readonly ranking: 'bm25' | 'rum' | 'ts_rank';
}

export interface PostgresStore extends RiceFlowStore {
  readonly capabilities: PostgresCapabilities;
  readonly search: SearchBackend;
  readonly schema: string;
  readonly pool: pg.Pool;
  /** The SQL a search or ranked text search runs, for EXPLAIN based proofs and operators. */
  sql: {
    search(entity: Entity, query: NormalizedQuery): { text: string; values: unknown[] };
    rank(entity: Entity, query: RankedTextQuery): { text: string; values: unknown[] };
  };
  /** Put rows straight into the entity table, bypassing projection: test fixtures for search. */
  seedRows(rows: readonly { readonly entity: Entity; readonly row: unknown }[]): Promise<void>;
  /** Index outbox rows into the external search backend; returns how many rows it indexed. */
  syncSearch(signal?: AbortSignal): Promise<number>;
}

type Client = pg.PoolClient;
const RETRYABLE = new Set(['40001', '40P01', '23505']);
const SEARCH_LEASE_MS = 60_000;
const SEARCH_SEND_MS = SEARCH_LEASE_MS * 0.8;

/** JSON text for a jsonb parameter. */
const json = (value: unknown): string => JSON.stringify(value);

export async function createPostgresStore(options: PostgresStoreOptions): Promise<PostgresStore> {
  // Without a listener the lost connection of an idle client ends the process.
  const owned = (config: pg.PoolConfig) => new pg.Pool(config).on('error', (error) => options.onConnectionError?.(error));
  // A server that says nothing must not hold a caller, a slot of the pool or a lock for ever. What the connection string
  // says about the transaction wins. There is no limit for a statement: a migration may take long.
  const pool =
    options.pool ??
    owned({
      connectionString: options.connectionString,
      max: 10,
      connectionTimeoutMillis: options.connectTimeoutMs ?? 30_000,
      idle_in_transaction_session_timeout: 60_000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 30_000,
    });
  const base = pool.options as pg.PoolConfig;
  // The pool hides its password from enumeration, so a spread alone leaves it out.
  const keyPool = owned({ ...base, password: base.password, max: 2 });
  try {
    return await openStore(options, pool, keyPool);
  } catch (error) {
    await keyPool.end();
    if (!options.pool) await pool.end();
    throw error;
  }
}

async function openStore(options: PostgresStoreOptions, pool: pg.Pool, keyPool: pg.Pool): Promise<PostgresStore> {
  const S = checkIdentifier(options.schema ?? 'rice_flow', 'schema');
  const ownsPool = !options.pool;
  const clock = options.clock ?? Date.now;
  const leaseMs = options.deliveryLeaseMs ?? DEFAULT_DELIVERY_LEASE_MS;
  const startBlock = options.startKeyBlockSize ?? DEFAULT_START_KEY_BLOCK;
  const pollMs = options.claimPollMs ?? DEFAULT_CLAIM_POLL_MS;
  let closed = false;

  let migration: MigrationResult;
  {
    const c = await pool.connect();
    try {
      if (options.migrate === false) {
        const ext = await c.query(`SELECT extname FROM pg_extension WHERE extname IN ('rum', 'pg_search')`);
        const names = new Set(ext.rows.map((r) => r.extname as string));
        const lang = await c.query(`SELECT value FROM ${S}.rf_meta WHERE name = 'text_language'`);
        migration = { applied: [], extensions: { rum: names.has('rum'), pg_search: names.has('pg_search') }, language: lang.rows[0].value };
      } else migration = await migrate(c, S, options.textLanguage ?? 'english');
    } finally {
      c.release();
    }
  }
  const preferred = options.ranking ?? 'auto';
  const ranking: PostgresCapabilities['ranking'] = preferred === 'auto' ? (migration.extensions.pg_search ? 'bm25' : migration.extensions.rum ? 'rum' : 'ts_rank') : preferred;
  if (ranking === 'bm25' && !migration.extensions.pg_search) throw new StoreError('unavailable', 'bm25 ranking needs the pg_search extension');
  if (ranking === 'rum' && !migration.extensions.rum) throw new StoreError('unavailable', 'rum ranking needs the rum extension');
  const capabilities: PostgresCapabilities = { extensions: migration.extensions, textLanguage: migration.language, ranking };

  const live = () => {
    if (closed) throw new StoreError('unavailable', 'the store is closed');
  };

  const external = options.search;
  const immediate = (options.searchSync ?? 'immediate') === 'immediate';
  if (external) await external.ensure();

  /** A write transaction; with an immediate external search backend, the outbox is indexed after the commit. */
  async function tx<T>(fn: (c: Client) => Promise<T>): Promise<T> {
    if (!external || !immediate) return rawTx(fn);
    const writer = randomUUID();
    const result = await rawTx(async (c) => {
      // Tag every enqueue, including rows produced by bulk statements, until commit.
      await c.query("SELECT set_config('rice_flow.search_writer', $1, true)", [writer]);
      return fn(c);
    });
    // The command committed: an indexing failure must not turn it into an apparent failure. The outbox keeps the rows
    // and the next sync indexes them.
    await syncSearch(undefined, writer).catch((error) => options.onSearchError?.(error));
    return result;
  }

  async function rawTx<T>(fn: (c: Client) => Promise<T>): Promise<T> {
    live();
    for (let attempt = 0; ; attempt++) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const result = await fn(c);
        await c.query('COMMIT');
        return result;
      } catch (error) {
        await c.query('ROLLBACK').catch(() => undefined);
        const code = (error as { code?: string }).code;
        if (code && RETRYABLE.has(code) && attempt < 8) {
          await new Promise((r) => setTimeout(r, 5 + Math.floor(Math.random() * 20 * (attempt + 1))));
          continue;
        }
        throw error;
      } finally {
        c.release();
      }
    }
  }

  async function allocate(count: number, operationId?: string): Promise<KeyBlock> {
    assertKeyCount(count);
    live();
    if (operationId !== undefined) {
      const id = `keys:${operationId}`;
      const read = `SELECT value - 'plan' AS value FROM ${S}.rf_operation WHERE operation_id = $1`;
      const found = await pool.query(read, [id]);
      if (found.rows.length > 0) return found.rows[0].value as KeyBlock;
      const fresh = await allocate(count);
      // A concurrent claim of the same id wins the insert; both callers then read the winner.
      await pool.query(`INSERT INTO ${S}.rf_operation (operation_id, value) VALUES ($1, $2::jsonb) ON CONFLICT DO NOTHING`, [id, JSON.stringify(fresh)]);
      return (await pool.query(read, [id])).rows[0].value as KeyBlock;
    }
    const r = await keyPool.query(`UPDATE ${S}.rf_key_counter SET next = next + $1 WHERE id = 1 RETURNING (next - $1)::text AS start`, [count]);
    return makeBlock(BigInt(r.rows[0].start), count);
  }

  const searchText = (entity: Entity, row: Record<string, unknown>) =>
    entitySpec(entity)
      .text.map((f) => row[f])
      .filter((v): v is string => typeof v === 'string' && v.length > 0)
      .join(' ');

  /** Queue only changed rows, in the same statement as the update. */
  function withOutbox(update: string): string {
    return external
      ? `WITH changed AS (${update} RETURNING e.entity, e.key)
      INSERT INTO ${S}.rf_search_outbox (entity, key) SELECT entity, key FROM changed`
      : update;
  }

  async function putRow(c: Client, entity: Entity, row: Record<string, unknown>): Promise<void> {
    const spec = entitySpec(entity);
    const key = row[spec.key] as string;
    const pik = spec.instanceField ? ((row[spec.instanceField] as string | null) ?? null) : null;
    await c.query(
      `INSERT INTO ${S}.rf_entity (entity, key, tenant_id, process_instance_key, data, search_text) VALUES ($1, $2, $3, $4, $5::jsonb, $6)
       ON CONFLICT (entity, key) DO UPDATE SET tenant_id = EXCLUDED.tenant_id, process_instance_key = EXCLUDED.process_instance_key,
         data = EXCLUDED.data, search_text = EXCLUDED.search_text`,
      [entity, key, (row.tenantId as string | undefined) ?? null, pik, json(row), searchText(entity, row)],
    );
    if (external) await c.query(`INSERT INTO ${S}.rf_search_outbox (entity, key) VALUES ($1, $2)`, [entity, key]);
  }

  async function lockGroups(c: Client, groups: Set<string>): Promise<void> {
    for (const g of [...groups].sort()) await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 13))', [`${S}:${g}`]);
  }

  /** Writers hold the group lock before inserting, including when the group was empty.
   * The update itself locks the rows whose flags change. */
  async function refreshLatest(c: Client, g: string): Promise<void> {
    const [entity, id, tenantId] = JSON.parse(g) as [Entity, string, string];
    if (!LATEST_FLAGGED.includes(entity)) return;
    // Both literals are fixed by the entity schema and match the partial version index.
    const group = `entity = '${entity}' AND data->>'${VERSIONED[entity]}' = $1 AND data->>'tenantId' = $2`;
    const top = await c.query(`SELECT (data->>'version')::int AS version FROM ${S}.rf_entity WHERE ${group} ORDER BY (data->>'version')::int DESC LIMIT 1`, [id, tenantId]);
    if (!top.rows.length) return;
    const latest = "(data->>'version')::int = $3";
    await c.query(
      withOutbox(`UPDATE ${S}.rf_entity e SET data = jsonb_set(data, '{latest}', to_jsonb(${latest}))
        WHERE ${group} AND (${latest} OR data->'latest' IS DISTINCT FROM 'false'::jsonb)
          AND data->'latest' IS DISTINCT FROM to_jsonb(${latest})`),
      [id, tenantId, top.rows[0].version],
    );
  }

  async function getRow<E extends Entity>(c: Client | pg.Pool, entity: E, key: string, lock = false): Promise<EntityRow<E> | undefined> {
    const r = await c.query(`SELECT data FROM ${S}.rf_entity WHERE entity = $1 AND key = $2${lock ? ' FOR UPDATE' : ''}`, [entity, key]);
    return r.rows[0]?.data as EntityRow<E> | undefined;
  }

  // Search backend.
  const keyOrder = (entity: Entity, alias: string) => (entitySpec(entity).keyType === 'key' ? `${alias}.key::numeric` : `${alias}.key COLLATE "C"`);
  const textLanguageOf = (p: Predicate): void => {
    if (p.kind === 'text' && p.language !== undefined && p.language !== capabilities.textLanguage && p.language !== 'simple') {
      throw new StoreError('unsupported', `text language ${p.language} is not configured (this store uses ${capabilities.textLanguage})`);
    }
    if (p.kind === 'and' || p.kind === 'or') p.items.forEach(textLanguageOf);
    if (p.kind === 'not') textLanguageOf(p.item);
  };
  const search: SearchBackend = {
    id: 'postgres',
    async aggregate(entity: Entity, spec: AggregateSpec): Promise<AggregateGroup[]> {
      live();
      const fields = entitySpec(entity).fields;
      checkAggregate(entity, fields, spec);
      const sql = compileAggregate(S, entity, spec);
      const r = await pool.query(sql.text, sql.values);
      if (r.rows.length > spec.limit) throw new StoreError('invalid-query', `more than ${spec.limit} groups`);
      const types = [...spec.groupBy.map((f) => fields[f].type), ...(spec.bucket ? (['date'] as const) : [])];
      const typed = (type: string, v: unknown): Scalar | null => {
        if (v === null || v === undefined) return null;
        if (type === 'date') return (v instanceof Date ? v : new Date(String(v))).toISOString();
        if (type === 'int') return Number(v);
        if (type === 'bool') return v === true || v === 'true';
        return String(v);
      };
      const groups = r.rows
        .filter((row) => !(spec.groupBy.length === 0 && !spec.bucket && Number(row.n) === 0))
        .map((row) => ({
          values: types.map((t, i) => typed(t, row[`g${i}`])),
          count: Number(row.n),
          ...(spec.distinct ? { distinct: Number(row.d) } : {}),
          ...(spec.latest ? { latest: row.latest ? new Date(row.latest).toISOString() : null } : {}),
        }));
      return sortGroups(groups, types);
    },
    async search<E extends Entity>(entity: E, query: NormalizedQuery): Promise<BackendPage<E>> {
      live();
      textLanguageOf(query.where);
      const compiled = compileSearch(S, entity, query);
      const [rows, count] = await Promise.all([pool.query(compiled.rows.text, compiled.rows.values), pool.query(compiled.count.text, compiled.count.values)]);
      const data = rows.rows.map((r) => r.data as EntityRow<E>);
      if (compiled.reverse) data.reverse();
      const n = count.rows[0].n as number;
      return { rows: data, total: Math.min(n, query.totalCap), capped: n > query.totalCap };
    },
    async get<E extends Entity>(entity: E, key: string) {
      live();
      return getRow(pool, entity, key);
    },
  };

  const reader: SearchBackend = external ?? search;

  /** Index outbox rows into the external backend in id order. Each document carries its newest outbox id as an external
   * version, so a slower concurrent drain can never overwrite a newer document with an older row. */
  async function syncSearch(signal?: AbortSignal, writer?: string): Promise<number> {
    if (!external) return 0;
    live();
    const backend = external;
    let total = 0;
    let refusal: BulkError | undefined;
    let after = '0';
    let refreshToken: string | undefined;
    const refused: string[] = [];
    signal?.throwIfAborted();
    const high = (await pool.query(`SELECT max(id) AS high FROM ${S}.rf_search_outbox`)).rows[0]?.high ?? '0';
    let pendingOnly = false;
    for (;;) {
      signal?.throwIfAborted();
      const owner = randomUUID();
      const claim = await rawTx(async (c) => {
        const taken = await c.query(
          `SELECT id, entity, key, writer FROM ${S}.rf_search_outbox
           WHERE id > $1 AND (lease_until IS NULL OR lease_until <= clock_timestamp())
           ${pendingOnly ? 'AND writer = $2 AND id <> ALL($3::bigint[])' : 'AND id <= $2'}
           ORDER BY id LIMIT 500 FOR UPDATE SKIP LOCKED`,
          pendingOnly ? [after, writer, refused] : [after, high],
        );
        if (taken.rows.length === 0) {
          // Another drain may have taken this write, even behind our cursor. Check before reading its refresh marker.
          if (writer && (await c.query(`SELECT 1 FROM ${S}.rf_search_outbox WHERE writer = $1 AND id <> ALL($2::bigint[]) LIMIT 1`, [writer, refused])).rows.length)
            return 'pending';
          if (immediate) refreshToken = (await c.query(`SELECT value FROM ${S}.rf_meta WHERE name = 'search_refresh'`)).rows[0]?.value;
          return undefined;
        }
        const latest = new Map<string, { entity: Entity; key: string; version: number }>();
        for (const r of taken.rows) {
          const ref = `${r.entity}\u0000${r.key}`;
          const version = Number(r.id);
          if ((latest.get(ref)?.version ?? -1) < version) latest.set(ref, { entity: r.entity, key: r.key, version });
        }
        const refs = [...latest.values()];
        const rows = await c.query(
          `SELECT e.entity, e.key, e.data FROM ${S}.rf_entity e JOIN unnest($1::text[], $2::text[]) AS w(entity, key) ON e.entity = w.entity AND e.key = w.key`,
          [refs.map((r) => r.entity), refs.map((r) => r.key)],
        );
        const found = new Map(rows.rows.map((r) => [`${r.entity}\u0000${r.key}`, r.data as EntityRow<Entity>]));
        const ids = taken.rows.map((r) => r.id);
        // Start the send deadline before the database starts the lease, leaving time for cancellation.
        const stopAt = performance.now() + SEARCH_SEND_MS;
        const deadline = AbortSignal.timeout(SEARCH_SEND_MS);
        await c.query(
          `UPDATE ${S}.rf_search_outbox SET owner = $2, lease_until = clock_timestamp() + $3 * interval '1 millisecond'
          WHERE id = ANY($1::bigint[])`,
          [ids, owner, SEARCH_LEASE_MS],
        );
        return { taken, refs, found, ids, deadline, stopAt };
      });
      if (!claim) break;
      if (claim === 'pending') {
        pendingOnly = true;
        after = '0';
        await new Promise((resolve) => setTimeout(resolve, pollMs));
        continue;
      }
      const { taken, refs, found, ids, deadline, stopAt } = claim;
      const cancel = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const release = (c: Client | pg.Pool) =>
        c.query(`UPDATE ${S}.rf_search_outbox SET owner = NULL, lease_until = NULL WHERE id = ANY($1::bigint[]) AND owner = $2`, [ids, owner]);
      try {
        const present = refs.filter((r) => found.has(`${r.entity}\u0000${r.key}`));
        const absent = refs.filter((r) => !found.has(`${r.entity}\u0000${r.key}`));
        const retry = new Set<number>();
        let failure: BulkError | undefined;
        async function send(batch: typeof refs, write: () => Promise<void>) {
          cancel.throwIfAborted();
          // A stalled event loop can resume this continuation before running the timeout.
          if (performance.now() >= stopAt) throw new StoreError('unavailable', 'search send deadline passed');
          try {
            await write();
          } catch (error) {
            if (!(error instanceof BulkError)) throw error;
            failure = error;
            for (const i of error.failed) retry.add(batch[i].version);
          }
        }
        await send(present, () =>
          backend.upsert(
            present.map((r) => ({ ...r, row: found.get(`${r.entity}\u0000${r.key}`) as EntityRow<Entity> })),
            cancel,
          ),
        );
        await send(absent, () =>
          backend.remove(
            absent.map((r) => [r.entity, r.key, r.version] as const),
            cancel,
          ),
        );
        cancel.throwIfAborted();
        const done = taken.rows.filter((r) => !retry.has(Number(r.id)));
        await rawTx(async (c) => {
          const ack = await c.query(`DELETE FROM ${S}.rf_search_outbox WHERE id = ANY($1::bigint[]) AND owner = $2 AND lease_until > clock_timestamp()`, [
            done.map((r) => r.id),
            owner,
          ]);
          if (ack.rowCount !== done.length) throw new StoreError('conflict', 'search claim expired');
          if (retry.size) await release(c);
          // Commit the refresh obligation with the deletion. An older refresh must not clear a newer batch.
          if ((immediate || done.some((r) => r.writer)) && refs.length > retry.size) {
            await c.query(`INSERT INTO ${S}.rf_meta (name, value) VALUES ('search_refresh', $1) ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value`, [randomUUID()]);
          }
        });
        if (writer && retry.size) {
          for (const r of taken.rows) if (r.writer === writer && retry.has(Number(r.id))) refused.push(r.id);
        }
        total += refs.length - retry.size;
        after = ids[ids.length - 1];
        refusal ??= failure;
      } catch (error) {
        await release(pool).catch(() => undefined);
        throw error;
      }
    }
    if (refreshToken) {
      await backend.refresh(signal);
      await rawTx((c) => c.query(`DELETE FROM ${S}.rf_meta WHERE name = 'search_refresh' AND value = $1`, [refreshToken]));
    }
    if (refusal) throw refusal;
    return total;
  }

  function rankSql(entity: Entity, query: RankedTextQuery): { text: string; values: unknown[] } {
    const { predicate, limit, from } = compileRankedQuery(entity, query);
    textLanguageOf(predicate);
    const params = new Params();
    const where = [`t.entity = ${params.add(entity)}`, textPredicate(S, params, 't', entity, predicate)];
    if (query.tenantIds) where.push(`t.tenant_id = ANY(${params.add([...query.tenantIds])}::text[])`);
    const all = entitySpec(entity).text;
    const stored = predicate.fields.length === all.length && predicate.fields.every((f, i) => f === all[i]);
    const words = predicate.mode === 'match' || predicate.mode === 'prefix';
    let tsqParam: string | undefined;
    const tsq = () => {
      tsqParam ??= `${S}.rf_tsquery(${params.add(query.query)}::text, ${predicate.mode === 'prefix'})`;
      return tsqParam;
    };
    const rum = words && stored && !predicate.language && ranking === 'rum';
    const source = () => `FROM ${S}.rf_entity t WHERE ${where.join(' AND ')}`;
    const page = `LIMIT ${limit} OFFSET ${from}`;
    if (rum) {
      // RUM can order by distance alone. Keep all ties at the boundary for the outer key sort.
      const candidates = `SELECT t.data, t.key, t.search_tsv <=> ${tsq()} AS distance ${source()}
        ORDER BY distance FETCH FIRST ${BigInt(from) + BigInt(limit)} ROWS WITH TIES`;
      return { text: `SELECT t.data, (1 / (1 + t.distance))::float8 AS score FROM (${candidates}) t ORDER BY t.distance, ${keyOrder(entity, 't')} ${page}`, values: params.values };
    }
    let score: string;
    if (words && stored && !predicate.language && ranking === 'bm25') {
      where.push(`t.id @@@ paradedb.match('search_fold', ${params.add(query.query)}::text)`);
      score = 'paradedb.score(t.id)';
    } else if (words) {
      const tsv = stored ? 't.search_tsv' : `to_tsvector('simple'::regconfig, ${S}.rf_words(concat_ws(' ', ${predicate.fields.map((f) => `t.data->>'${f}'`).join(', ')})))`;
      score = `ts_rank_cd(${tsv}, ${tsq()})`;
    } else {
      const fold = stored ? 't.search_fold' : `${S}.rf_fold(concat_ws(' ', ${predicate.fields.map((f) => `t.data->>'${f}'`).join(', ')}))`;
      score = `public.word_similarity(${S}.rf_fold(${params.add(query.query)}::text), ${fold})`;
    }
    return {
      text: `SELECT t.data, (${score})::float8 AS score ${source()} ORDER BY score DESC, ${keyOrder(entity, 't')} ${page}`,
      values: params.values,
    };
  }

  async function rank<E extends Entity>(entity: E, query: RankedTextQuery): Promise<RankedHit<E>[]> {
    live();
    const sql = rankSql(entity, query);
    const r = await pool.query(sql.text, sql.values);
    const hits = r.rows.map((row) => ({ row: row.data as EntityRow<E>, score: Number(row.score) }));
    return hits.sort(rankedOrder(entitySpec(entity)));
  }

  const boundLocks = (c: Client) => c.query("SET LOCAL lock_timeout = '5s'");
  const queueStarts = (c: Client, id: string, tenantId: string) =>
    c.query(
      `INSERT INTO ${S}.rf_pending_start (tenant_id, process_id) VALUES ($1, $2)
      ON CONFLICT (tenant_id, process_id) DO UPDATE SET dirty = true`,
      [tenantId, id],
    );
  async function renewStarts(c: Client, id: string, tenantId: string, owner: string, timers: readonly string[] = []) {
    const r = await c.query(
      `UPDATE ${S}.rf_pending_start SET lease_until = clock_timestamp() + $4 * interval '1 millisecond',
      timers = ARRAY(SELECT DISTINCT unnest(timers || $5::text[]))
      WHERE tenant_id = $1 AND process_id = $2 AND owner = $3 AND NOT dirty AND lease_until > clock_timestamp() RETURNING timers`,
      [tenantId, id, owner, START_LEASE_MS, timers],
    );
    if (!r.rowCount) throw new StoreError('conflict', 'start registration superseded');
    return r.rows[0].timers as string[];
  }

  async function operation(c: Client | pg.Pool, id: string) {
    return (await c.query(`SELECT value FROM ${S}.rf_operation WHERE operation_id=$1`, [id])).rows[0]?.value;
  }

  async function reservedDefinition(c: Client | pg.Pool, instanceKey: string): Promise<string | undefined> {
    return (await c.query(`SELECT definition_key FROM ${S}.rf_start_reservation WHERE instance_key = $1`, [instanceKey])).rows[0]?.definition_key;
  }

  async function latestVersion(c: Client | pg.Pool, entity: Entity, id: string, tenantId: string, activeOnly = false) {
    live();
    const r = await c.query(
      `SELECT data FROM ${S}.rf_entity WHERE entity = $1 AND data->>$2 = $3 AND data->>'tenantId' = $4 AND (NOT $5::boolean OR data->>'state' = 'ACTIVE') ORDER BY (data->>'version')::int DESC LIMIT 1`,
      [entity, VERSIONED[entity], id, tenantId, activeOnly],
    );
    return r.rows[0]?.data;
  }

  const projections: ProjectionStore = {
    async reservedDefinition(instanceKey) {
      live();
      return reservedDefinition(pool, instanceKey);
    },
    async readClock() {
      live();
      return (await operation(pool, 'clock')) ?? { pinnedAtMs: null, revision: 0 };
    },
    async setClock(pinnedAtMs) {
      live();
      const result = await pool.query(
        `INSERT INTO ${S}.rf_operation AS o (operation_id,value) VALUES ('clock',$1::jsonb)
        ON CONFLICT (operation_id) DO UPDATE SET value=jsonb_set(EXCLUDED.value,'{revision}',to_jsonb((o.value->>'revision')::bigint+1))
        RETURNING value`,
        [json({ pinnedAtMs, revision: 1 })],
      );
      return result.rows[0].value;
    },
    async decision(key) {
      live();
      return operation(pool, `decision:${key}`);
    },
    async commitDecision(answer, rows) {
      return tx(async (c) => {
        const id = `decision:${answer.decisionEvaluationKey}`;
        const inserted = await c.query(`INSERT INTO ${S}.rf_operation (operation_id,value) VALUES ($1,$2::jsonb) ON CONFLICT DO NOTHING`, [id, json(answer)]);
        if (!inserted.rowCount) return operation(c, id);
        for (const row of rows) {
          validateRow('decisionInstance', row);
          await putRow(c, 'decisionInstance', row);
        }
        return answer;
      });
    },
    async reserveStart(definitionKey, instanceKey, intent) {
      await rawTx(async (c) => {
        // PostgreSQL must serialize the active version lookup with deployments, group before row.
        if (intent === 'timer') {
          const before = await getRow(c, 'processDefinition', definitionKey);
          if (before) await lockGroups(c, new Set([versionGroup('processDefinition', before) as string]));
        }
        const row = (await c.query(`SELECT data FROM ${S}.rf_entity WHERE entity = 'processDefinition' AND key = $1 FOR SHARE`, [definitionKey])).rows[0]?.data;
        const prior = (await reservedDefinition(c, instanceKey)) ?? (await getRow(c, 'processInstance', instanceKey))?.processDefinitionKey;
        if (prior === definitionKey) return;
        if (prior) throw new StoreError('conflict', 'instance already reserved');
        if (!row) throw new StoreError('not-found', 'process definition not found');
        if (row.state !== 'ACTIVE') throw new StoreError('invalid-state', 'process definition is not active');
        if (intent === 'timer') {
          const latest = await latestVersion(c, 'processDefinition', row.processDefinitionId, row.tenantId, true);
          if (latest?.processDefinitionKey !== definitionKey) throw new StoreError('invalid-state', 'timer definition is no longer the latest active version');
        }
        await c.query(`INSERT INTO ${S}.rf_start_reservation(instance_key,definition_key,reserved_at) VALUES ($1,$2,$3)`, [instanceKey, definitionKey, clock()]);
        // Projection can remove the winning reservation before this insert reaches the unique index.
        const instance = await getRow(c, 'processInstance', instanceKey);
        if (instance) {
          if (instance.processDefinitionKey !== definitionKey) throw new StoreError('conflict', 'instance already started');
          await c.query(`DELETE FROM ${S}.rf_start_reservation WHERE instance_key = $1`, [instanceKey]);
        }
      });
    },
    async drainDefinition(key, onlyIfDraining) {
      await tx(async (c) => {
        await boundLocks(c);
        const before = await getRow(c, 'processDefinition', key);
        if (!before) return;
        const group = versionGroup('processDefinition', before) as string;
        await lockGroups(c, new Set([group]));
        const row = await getRow(c, 'processDefinition', key, true);
        if (!row || (onlyIfDraining && row.state !== 'DRAINING')) return;
        // One snapshot sees either the reservation or the instance that replaced it.
        const busy = await c.query(
          `SELECT 1 FROM ${S}.rf_start_reservation WHERE definition_key=$1 AND reserved_at > $2
          UNION ALL SELECT 1 FROM ${S}.rf_entity WHERE entity='processInstance' AND data->>'processDefinitionKey'=$1
            AND data->>'state' IN ('ACTIVE','SUSPENDED') LIMIT 1`,
          [key, clock() - START_RESERVATION_MS],
        );
        if (busy.rowCount) {
          if (row.state === 'DRAINING') return;
          await putRow(c, 'processDefinition', { ...row, state: 'DRAINING' });
        } else {
          await c.query(withOutbox(`DELETE FROM ${S}.rf_entity e WHERE entity='processDefinition' AND key=$1`), [key]);
          await refreshLatest(c, group);
        }
        await queueStarts(c, row.processDefinitionId, row.tenantId);
      });
    },
    async apply(records: readonly ProjectionRecord[], context: ApplyContext) {
      return tx(async (c) => {
        const first = Array.isArray(records) ? records[0]?.processInstanceKey : undefined;
        let mark: number | undefined;
        if (typeof first === 'string') {
          await c.query(`INSERT INTO ${S}.rf_watermark (process_instance_key, sequence) VALUES ($1, -1) ON CONFLICT DO NOTHING`, [first]);
          const r = await c.query(`SELECT sequence FROM ${S}.rf_watermark WHERE process_instance_key = $1 FOR UPDATE`, [first]);
          const seq = Number(r.rows[0].sequence);
          mark = seq < 0 ? undefined : seq;
        }
        const plan = planApply(records, () => mark);
        if (plan.processInstanceKey === null || plan.records.length === 0) return { applied: 0, skipped: plan.skipped, ignored: 0, unknown: 0 };
        const refs = rowsNeeded(plan.records, context);
        const loaded = new Map<string, EntityRow<Entity>>();
        if (refs.length > 0) {
          const r = await c.query(
            `SELECT e.entity, e.key, e.data FROM ${S}.rf_entity e JOIN unnest($1::text[], $2::text[]) AS w(entity, key) ON e.entity = w.entity AND e.key = w.key FOR UPDATE OF e`,
            [refs.map((x) => x[0]), refs.map((x) => x[1])],
          );
          for (const row of r.rows) loaded.set(`${row.entity}\u0000${row.key}`, row.data);
        }
        const projection = project(plan.records, context, (entity, key) => loaded.get(`${entity}\u0000${key}`));
        for (const { entity, key, row } of projection.rows) {
          await putRow(c, entity, row as Record<string, unknown>);
          if (entity === 'processInstance') await c.query(`DELETE FROM ${S}.rf_start_reservation WHERE instance_key=$1`, [key]);
        }
        for (const key of projection.canceledJobs) {
          await lockJob(c, key);
          const job = (await getRow(c, 'job', key, true)) as JobRow | undefined;
          if (job) await putRow(c, 'job', cancelJob(job, clock()));
          else await c.query(`INSERT INTO ${S}.rf_job_cancellation (job_key) VALUES ($1) ON CONFLICT DO NOTHING`, [key]);
        }
        if (plan.mark !== null) await c.query(`UPDATE ${S}.rf_watermark SET sequence = $2 WHERE process_instance_key = $1`, [plan.processInstanceKey, plan.mark]);
        return { applied: plan.records.length, skipped: plan.skipped, ignored: projection.ignored, unknown: projection.unknown };
      });
    },
    async write(rows: readonly RowWrite[]) {
      const planned = planRowWrites(rows);
      const parents = reusedRequirements(planned);
      await tx(async (c) => {
        await boundLocks(c);
        // Serialize writers of one versioned definition group (sorted, so two writers never wait on each other in a cycle).
        const groups = new Set<string>();
        for (const { write, key } of planned) {
          const row = 'delete' in write ? ((await getRow(c, write.entity, key)) as Record<string, unknown> | undefined) : (write.row as Record<string, unknown>);
          const g = row ? versionGroup(write.entity, row) : undefined;
          if (g) groups.add(g);
        }
        await lockGroups(c, groups);
        if (parents.length) {
          const held = await c.query(`SELECT key FROM ${S}.rf_entity WHERE entity = 'decisionRequirements' AND key = ANY($1::text[]) ORDER BY key FOR SHARE`, [parents]);
          if (held.rows.length !== parents.length) throw new StoreError('conflict', 'decision requirements no longer exist');
        }
        for (const { write, key } of planned) {
          if ('delete' in write) continue;
          const idField = VERSIONED[write.entity];
          if (!idField) continue;
          const row = write.row as Record<string, unknown>;
          const clash = await c.query(
            `SELECT key FROM ${S}.rf_entity WHERE entity = $1 AND data->>$2 = $3 AND data->>'tenantId' = $4 AND (data->>'version')::int = $5 AND key <> $6 LIMIT 1`,
            [write.entity, idField, row[idField], row.tenantId, row.version, key],
          );
          if (clash.rows.length > 0) throw new StoreError('conflict', `${write.entity} ${String(row[idField])} version ${String(row.version)} already exists`);
        }
        for (const { write, key } of planned) {
          if ('delete' in write) {
            await c.query(`DELETE FROM ${S}.rf_entity WHERE entity = $1 AND key = $2`, [write.entity, key]);
            if (external) await c.query(`INSERT INTO ${S}.rf_search_outbox (entity, key) VALUES ($1, $2)`, [write.entity, key]);
          } else await putRow(c, write.entity, write.row as Record<string, unknown>);
        }
        for (const g of groups) {
          await refreshLatest(c, g);
          const [entity, id, tenantId] = JSON.parse(g);
          if (entity === 'processDefinition') await queueStarts(c, id, tenantId);
        }
      });
    },
    async pendingStarts() {
      live();
      const r = await pool.query(
        `SELECT tenant_id AS "tenantId", process_id AS "bpmnProcessId" FROM ${S}.rf_pending_start WHERE (dirty AND owner IS NULL) OR lease_until <= clock_timestamp()`,
      );
      return r.rows;
    },
    async claimStarts(id, tenantId) {
      return rawTx(async (c) => {
        await boundLocks(c);
        const owner = randomUUID();
        const r = await c.query(
          `INSERT INTO ${S}.rf_pending_start AS p (tenant_id, process_id, dirty, owner, lease_until)
          VALUES ($1, $2, false, $3, clock_timestamp() + $4 * interval '1 millisecond')
          ON CONFLICT (tenant_id, process_id) DO UPDATE SET dirty = false, owner = excluded.owner, lease_until = excluded.lease_until
          WHERE p.lease_until IS NULL OR p.lease_until <= clock_timestamp()`,
          [tenantId, id, owner, START_LEASE_MS],
        );
        return r.rowCount ? owner : undefined;
      });
    },
    async renewStarts(id, tenantId, owner, timers) {
      return rawTx(async (c) => {
        await boundLocks(c);
        return renewStarts(c, id, tenantId, owner, timers);
      });
    },
    async finishStarts(id, tenantId, owner, installed) {
      return rawTx(async (c) => {
        await boundLocks(c);
        const r = await c.query(
          `UPDATE ${S}.rf_pending_start SET owner = NULL, lease_until = NULL,
          timers = CASE WHEN dirty THEN timers ELSE coalesce($4::text[], timers) END
          WHERE tenant_id = $1 AND process_id = $2 AND owner = $3 RETURNING dirty`,
          [tenantId, id, owner, installed],
        );
        if (installed && r.rows[0]?.dirty === false) return true;
        // A newer definition committed during a schedule call, or a late reply outlived our lease.
        await queueStarts(c, id, tenantId);
        return false;
      });
    },
    async latestVersion(entity, id, tenantId, activeOnly = false) {
      return latestVersion(pool, entity, id, tenantId, activeOnly);
    },
    async search(entity, query, compileOptions) {
      live();
      const compiled = compileCamundaQuery(entity, query, compileOptions);
      const normalized = entity === 'resource' ? await resourceSearch(projections, compiled, compileOptions?.tenantIds) : compiled;
      return formatCamundaPage(entity, normalized, await reader.search(entity, normalized));
    },
    query: (entity, query) => reader.search(entity, query),
    aggregate: (entity, spec) => reader.aggregate(entity, spec),
    rank: (entity, query) => (external ? external.rank(entity, query) : rank(entity, query)),
    get: (entity, key) => search.get(entity, key),
    allocateKeys: allocate,
    async conditionalPlan(operationId, proposal) {
      live();
      const id = `keys:${operationId}`;
      if (proposal) {
        const saved = await pool.query(
          `UPDATE ${S}.rf_operation SET value = jsonb_set(value, '{plan}', $2::jsonb)
           WHERE operation_id = $1 AND NOT (value ? 'plan')`,
          [id, json(proposal)],
        );
        if (saved.rowCount) return proposal;
      }
      const block = await operation(pool, id);
      if (proposal && !block) throw new StoreError('not-found', 'Missing conditional evaluation key');
      return block?.plan;
    },
    async deleteProcessInstance(processInstanceKey) {
      assertKey(processInstanceKey, 'processInstanceKey');
      return tx(async (c) => {
        const pi = (await getRow(c, 'processInstance', processInstanceKey, true)) as Record<string, unknown> | undefined;
        if (pi?.state === 'ACTIVE' || pi?.state === 'SUSPENDED') throw new StoreError('invalid-state', `process instance ${processInstanceKey} is still active`);
        if ((await c.query(`SELECT 1 FROM ${S}.rf_active_start WHERE process_instance_key=$1`, [processInstanceKey])).rowCount)
          throw new StoreError('invalid-state', 'keyed start release is pending');
        await c.query(
          `DELETE FROM ${S}.rf_operation WHERE operation_id IN
            (SELECT 'decision:' || (data->>'decisionEvaluationKey') FROM ${S}.rf_entity WHERE entity = 'decisionInstance' AND process_instance_key = $1)`,
          [processInstanceKey],
        );
        const deleted: { entity: string; key: string }[] = [];
        const jobEvents = await c.query(
          `DELETE FROM ${S}.rf_entity WHERE entity = 'jobEvent' AND data->>'jobKey' IN (SELECT key FROM ${S}.rf_entity WHERE entity = 'job' AND process_instance_key = $1) RETURNING entity, key`,
          [processInstanceKey],
        );
        deleted.push(...(jobEvents.rows as { entity: string; key: string }[]));
        await c.query(`DELETE FROM ${S}.rf_job_outcome WHERE job_key IN (SELECT key FROM ${S}.rf_entity WHERE entity = 'job' AND process_instance_key = $1)`, [processInstanceKey]);
        await c.query(`DELETE FROM ${S}.rf_subscription WHERE data->>'processInstanceKey' = $1`, [processInstanceKey]);
        await c.query(`DELETE FROM ${S}.rf_delivery WHERE data->'target'->'subscription'->>'processInstanceKey' = $1 OR data->'target'->'keys'->>'start' = $1`, [
          processInstanceKey,
        ]);
        // The watermark row stays: replayed records of a deleted instance must keep being skipped, so the marker
        // lives as long as the schema. One row per deleted instance. Keeping it also removes a lock-order inversion
        // with a concurrent apply, which locks the watermark row before the instance row.
        const rows = await c.query(
          `DELETE FROM ${S}.rf_entity WHERE process_instance_key = $1 OR (entity = 'correlatedMessageSubscription' AND data->>'processInstanceKey' = $1) RETURNING entity, key`,
          [processInstanceKey],
        );
        deleted.push(...(rows.rows as { entity: string; key: string }[]));
        if (external && deleted.length > 0) {
          await c.query(`INSERT INTO ${S}.rf_search_outbox (entity, key) SELECT * FROM unnest($1::text[], $2::text[])`, [deleted.map((r) => r.entity), deleted.map((r) => r.key)]);
        }
        return pi !== undefined || deleted.length > 0;
      });
    },
    async deleteDecisionInstance(decisionEvaluationKey) {
      assertKey(decisionEvaluationKey, 'decisionEvaluationKey');
      return tx(async (c) => {
        await c.query(`DELETE FROM ${S}.rf_operation WHERE operation_id = $1`, [`decision:${decisionEvaluationKey}`]);
        const rows = await c.query(`DELETE FROM ${S}.rf_entity WHERE entity = 'decisionInstance' AND data->>'decisionEvaluationKey' = $1 RETURNING key`, [decisionEvaluationKey]);
        if (external && rows.rows.length > 0) {
          await c.query(`INSERT INTO ${S}.rf_search_outbox (entity, key) SELECT 'decisionInstance', k FROM unnest($1::text[]) AS k`, [rows.rows.map((r) => r.key as string)]);
        }
        return rows.rows.length;
      });
    },
    async deleteDecisionRequirements(decisionRequirementsKey) {
      assertKey(decisionRequirementsKey, 'decisionRequirementsKey');
      return tx(async (c) => {
        const parent = await c.query(`DELETE FROM ${S}.rf_entity WHERE entity = 'decisionRequirements' AND key = $1 RETURNING key`, [decisionRequirementsKey]);
        const children = await c.query(`DELETE FROM ${S}.rf_entity WHERE entity = 'decisionDefinition' AND data->>'decisionRequirementsKey' = $1 RETURNING key, data`, [
          decisionRequirementsKey,
        ]);
        const deleted: { entity: string; key: string }[] = [
          ...(children.rows as { key: string }[]).map((r) => ({ entity: 'decisionDefinition', key: r.key })),
          ...(parent.rows.length > 0 ? [{ entity: 'decisionRequirements', key: decisionRequirementsKey }] : []),
        ];
        if (external && deleted.length > 0) {
          await c.query(`INSERT INTO ${S}.rf_search_outbox (entity, key) SELECT * FROM unnest($1::text[], $2::text[])`, [deleted.map((r) => r.entity), deleted.map((r) => r.key)]);
        }
        const groups = new Set<string>();
        for (const row of children.rows as { data: Record<string, unknown> }[]) {
          const g = versionGroup('decisionDefinition', row.data);
          if (g) groups.add(g);
        }
        for (const g of groups) await refreshLatest(c, g);
        return children.rows.length;
      });
    },
  };

  // Jobs.
  const TERMINAL = [...TERMINAL_JOB_STATES];
  async function tryClaim(type: string, worker: string, max: number, lease: number, tenantIds: readonly string[] | undefined, withLease: boolean): Promise<JobRow[]> {
    return tx(async (c) => {
      const now = clock();
      const params: unknown[] = [type, TERMINAL, iso(now), max];
      let tenant = '';
      if (tenantIds) {
        params.push([...tenantIds]);
        tenant = ` AND tenant_id = ANY($${params.length}::text[])`;
      }
      const leased = withLease ? '' : ` AND coalesce((data->>'leased')::boolean, false) = false`;
      const r = await c.query(
        `SELECT data FROM ${S}.rf_entity WHERE entity = 'job' AND data->>'type' = $1 AND NOT (data->>'state' = ANY($2::text[]))
           AND (data->>'retries')::int > 0
           AND (data->>'deadline' IS NULL OR ${instantSql(S, "data->>'deadline'")} <= $3::timestamptz)
           AND (data->>'retryAt' IS NULL OR ${instantSql(S, "data->>'retryAt'")} <= $3::timestamptz)${leased}${tenant}
         ORDER BY (data->>'priority')::int DESC, (data->>'jobKey')::numeric LIMIT $4 FOR UPDATE SKIP LOCKED`,
        params,
      );
      const candidates = r.rows.map(({ data }) => data as JobRow).filter((row) => isClaimable(row, now, withLease));
      if (!candidates.length) return [];
      const at = clock();
      const claimed = candidates.map((row) => claimJob(row, worker, lease, at, randomUUID(), withLease));
      await c.query(
        withOutbox(`UPDATE ${S}.rf_entity e SET data = jobs.data, search_text = jobs.search_text
          FROM unnest($1::text[], $2::jsonb[], $3::text[]) AS jobs(key, data, search_text)
          WHERE e.entity = 'job' AND e.key = jobs.key`),
        [claimed.map((row) => row.jobKey), claimed.map(json), claimed.map((row) => searchText('job', row))],
      );
      return claimed;
    });
  }

  /** Clear the job's task token when it is still `token`: that activity is complete or gone. */
  async function consumeToken(c: Client, jobKey: string, token: string): Promise<void> {
    const row = (await getRow(c, 'job', jobKey, true)) as JobRow | undefined;
    if (row && row.taskToken === token) await putRow(c, 'job', { ...row, taskToken: null } as unknown as Record<string, unknown>);
  }

  // A row lock alone cannot serialize cancellation with the first insert of a missing job.
  const lockJob = (c: Client, key: Key) => c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 19))', [`${S}:job:${key}`]);

  const jobs: JobTable = {
    async insert(input: JobInsert) {
      return tx(async (c) => {
        const now = clock();
        assertKey(input?.jobKey, 'jobKey');
        await lockJob(c, input.jobKey);
        const existing = await getRow(c, 'job', input.jobKey, true);
        let row = existing ? reinsertJob(existing as JobRow, input, now) : newJobRow(input, now);
        if (!existing && (await c.query(`DELETE FROM ${S}.rf_job_cancellation WHERE job_key = $1 RETURNING job_key`, [input.jobKey])).rows.length) row = cancelJob(row, now);
        await putRow(c, 'job', row as unknown as Record<string, unknown>);
        if (!existing) await putRow(c, 'jobEvent', jobEvent('CREATED', (await allocate(1)).start, row, '', now));
        return row;
      });
    },
    async claim(type, worker, max, lease, waitMs, claimOptions) {
      live();
      checkClaimArgs(type, worker, max, lease, waitMs);
      const deadline = Date.now() + waitMs;
      const signal = claimOptions?.signal;
      for (;;) {
        if (signal?.aborted) return [];
        const got = await tryClaim(type, worker, max, lease, claimOptions?.tenantIds, claimOptions?.withLease === true);
        const remaining = deadline - Date.now();
        if (got.length > 0 || remaining <= 0 || closed) return got;
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', done);
            resolve();
          };
          const timer = setTimeout(done, Math.min(remaining, pollMs));
          signal?.addEventListener('abort', done);
        });
      }
    },
    async resolve(jobKey: Key, outcome: JobOutcome) {
      assertKey(jobKey, 'jobKey');
      const outcomeId = (await allocate(1)).start;
      const eventKey = (await allocate(1)).start;
      return tx(async (c) => {
        const before = (await getRow(c, 'job', jobKey, true)) as JobRow | undefined;
        const now = clock();
        const t = transitionJob(before, outcome, now);
        await putRow(c, 'job', t.row as unknown as Record<string, unknown>);
        const kind = eventKindOf(outcome);
        if (kind && before) {
          const error =
            outcome.kind === 'error'
              ? { code: outcome.errorCode, message: outcome.errorMessage ?? null }
              : outcome.kind === 'fail'
                ? { message: outcome.errorMessage ?? null }
                : undefined;
          await putRow(c, 'jobEvent', jobEvent(kind, eventKey, t.row, before.worker, now, error));
        }
        if (t.report) await c.query(`INSERT INTO ${S}.rf_job_outcome (outcome_id, job_key, outcome) VALUES ($1, $2, $3::jsonb)`, [outcomeId, jobKey, json(outcome)]);
        return t.row;
      });
    },
    async migrate(update) {
      checkJobMigration(update);
      return tx(async (c) => {
        const now = clock();
        const before = (await getRow(c, 'job', update.jobKey, true)) as JobRow | undefined;
        const updated = migrateJob(before, update, now);
        if (!updated) return undefined;
        await putRow(c, 'job', updated as unknown as Record<string, unknown>);
        return updated;
      });
    },
    async get(jobKey) {
      live();
      return (await getRow(pool, 'job', jobKey)) as JobRow | undefined;
    },
    async pendingOutcomes(limit) {
      live();
      // The oldest outcome of each job whose row holds a live task token; later outcomes of a job wait for its next activity.
      const r = await pool.query(
        `SELECT * FROM (
           SELECT DISTINCT ON (o.job_key) o.outcome_id, o.job_key, o.outcome, e.data FROM ${S}.rf_job_outcome o
           JOIN ${S}.rf_entity e ON e.entity = 'job' AND e.key = o.job_key
           ORDER BY o.job_key, o.outcome_id::numeric) first
         WHERE first.data->>'taskToken' IS NOT NULL ORDER BY first.outcome_id::numeric LIMIT $1`,
        [limit],
      );
      return r.rows.map(
        (row): PendingOutcome => ({ outcomeId: row.outcome_id, jobKey: row.job_key, outcome: row.outcome, job: row.data, taskToken: (row.data as JobRow).taskToken as string }),
      );
    },
    async acknowledgeOutcome(outcomeId, handedToken) {
      await tx(async (c) => {
        const gone = await c.query(`DELETE FROM ${S}.rf_job_outcome WHERE outcome_id = $1 RETURNING job_key`, [outcomeId]);
        if (gone.rows.length === 0) return;
        await consumeToken(c, gone.rows[0].job_key, handedToken);
      });
    },
    async releaseToken(jobKey, token) {
      await tx((c) => consumeToken(c, jobKey, token));
    },
  };

  // Correlation.
  const lockPartition = (c: Client, tenantId: string, name: string, correlationKey: string) =>
    c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 7))', [`${S}:${partition(tenantId, name, correlationKey)}`]);
  const lockProcess = (c: Client, tenantId: string, bpmnProcessId: string) =>
    c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 11))', [`${S}:${tenantId}:${bpmnProcessId}`]);
  const openSubscriptions = async (c: Client, tenantId: string, name: string, correlationKey: string): Promise<Subscription[]> =>
    (
      await c.query(
        `SELECT data FROM ${S}.rf_subscription WHERE status = 'open' AND kind = 'message' AND tenant_id = $1 AND name = $2 AND correlation_key = $3 ORDER BY id::numeric FOR UPDATE`,
        [tenantId, name, correlationKey],
      )
    ).rows.map((r) => r.data);
  const messageStarts = async (c: Client, tenantId: string, name: string): Promise<StartSubscription[]> =>
    (await c.query(`SELECT data FROM ${S}.rf_start WHERE kind = 'message' AND tenant_id = $1 AND name = $2`, [tenantId, name])).rows.map((r) => r.data);
  const activeProcesses = async (c: Client, tenantId: string, correlationKey: string): Promise<Set<string>> =>
    correlationKey === ''
      ? new Set()
      : new Set(
          (await c.query(`SELECT bpmn_process_id FROM ${S}.rf_active_start WHERE tenant_id = $1 AND correlation_key = $2`, [tenantId, correlationKey])).rows.map(
            (r) => r.bpmn_process_id as string,
          ),
        );
  const correlatedSet = async (c: Client, messageKey: string): Promise<Set<string>> =>
    new Set((await c.query(`SELECT bpmn_process_id FROM ${S}.rf_message_correlation WHERE message_key = $1`, [messageKey])).rows.map((r) => r.bpmn_process_id as string));
  const setSubState = async (c: Client, sub: Subscription, state: string, now: number) => {
    if (sub.kind === 'message') await putRow(c, 'messageSubscription', subscriptionSearchRow(sub, state, now) as unknown as Record<string, unknown>);
  };
  const setSubStatus = (c: Client, id: string, status: 'open' | 'reserved' | 'closed') => c.query(`UPDATE ${S}.rf_subscription SET status = $2 WHERE id = $1`, [id, status]);
  const insertMessage = (c: Client, m: MessageRow) =>
    c.query(
      `INSERT INTO ${S}.rf_message (message_key, tenant_id, name, correlation_key, message_id, ttl_ms, expires_at, data) VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::jsonb)`,
      [m.messageKey, m.tenantId, m.name, m.correlationKey, m.messageId ?? null, m.timeToLiveMs, m.expiresAt, json(m)],
    );
  const cleanup = (c: Client, messageKey: string, now: number) =>
    c.query(
      `WITH gone AS (DELETE FROM ${S}.rf_message m WHERE m.message_key = $1 AND NOT (m.ttl_ms > 0 AND m.expires_at > $2::timestamptz)
         AND NOT EXISTS (SELECT 1 FROM ${S}.rf_delivery d WHERE d.message_key = m.message_key AND d.state = 'pending') RETURNING m.message_key)
       DELETE FROM ${S}.rf_message_correlation WHERE message_key IN (SELECT message_key FROM gone)`,
      [messageKey, iso(now)],
    );

  async function recordCorrelation(c: Client, message: MessageRow, target: DeliveryTarget, now: number): Promise<void> {
    const id = (await allocate(1)).start;
    await putRow(c, 'correlatedMessageSubscription', correlatedRow(id, message, target, now) as unknown as Record<string, unknown>);
  }

  /** Record a delivery; undefined when the message already reached that process (the unique correlation row). */
  async function deliver(c: Client, m: MessageRow, target: DeliveryTarget, now: number, activeStart?: unknown): Promise<Delivery | undefined> {
    const bpmnProcessId = target.kind === 'instance' ? target.subscription.bpmnProcessId : target.start.bpmnProcessId;
    const ins = await c.query(`INSERT INTO ${S}.rf_message_correlation (message_key, bpmn_process_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [m.messageKey, bpmnProcessId]);
    if (ins.rowCount === 0) return undefined;
    const deliveryId = (await allocate(1)).start;
    const delivery: Delivery = { deliveryId, message: m, target };
    if (target.kind === 'instance') await setSubStatus(c, target.subscription.id, 'reserved');
    await c.query(
      `INSERT INTO ${S}.rf_delivery (delivery_id, message_key, state, lease_until, bpmn_process_id, active_start, data) VALUES ($1, $2, 'pending', $3::timestamptz, $4, $5::jsonb, $6::jsonb)`,
      [deliveryId, m.messageKey, iso(now + leaseMs), bpmnProcessId, activeStart === undefined ? null : json(activeStart), json(delivery)],
    );
    return delivery;
  }

  async function startDelivery(c: Client, m: MessageRow, start: StartSubscription, now: number): Promise<Delivery | undefined> {
    const keys = await allocate(startBlock);
    let activeStart: unknown;
    if (m.correlationKey !== '') {
      const ins = await c.query(
        `INSERT INTO ${S}.rf_active_start (tenant_id, bpmn_process_id, correlation_key, process_instance_key) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [start.tenantId, start.bpmnProcessId, m.correlationKey, keys.start],
      );
      if (ins.rowCount === 0) return undefined;
      activeStart = { tenantId: start.tenantId, bpmnProcessId: start.bpmnProcessId, correlationKey: m.correlationKey, processInstanceKey: keys.start };
    }
    return deliver(c, m, { kind: 'start', start, keys }, now, activeStart);
  }

  async function route(c: Client, input: MessageInput, now: number): Promise<{ m: MessageRow; out: Delivery[] }> {
    const m = messageRow(input, (await allocate(1)).start, now);
    await insertMessage(c, m);
    const out: Delivery[] = [];
    const correlated = new Set<string>();
    for (const sub of selectInstanceTargets(await openSubscriptions(c, input.tenantId, input.name, input.correlationKey), correlated)) {
      const d = await deliver(c, m, { kind: 'instance', subscription: sub }, now);
      if (d) {
        out.push(d);
        correlated.add(sub.bpmnProcessId);
      }
    }
    const starts = selectStarts(
      await messageStarts(c, input.tenantId, input.name),
      correlated,
      input.correlationKey,
      await activeProcesses(c, input.tenantId, input.correlationKey),
    );
    for (const start of starts) {
      const d = await startDelivery(c, m, start, now);
      if (d) out.push(d);
    }
    return { m, out };
  }

  async function nextBuffered(c: Client, sub: Subscription, now: number): Promise<MessageRow | undefined> {
    const r = await c.query(
      `SELECT m.data FROM ${S}.rf_message m WHERE m.tenant_id = $1 AND m.name = $2 AND m.correlation_key = $3 AND m.ttl_ms > 0 AND m.expires_at > $4::timestamptz
         AND NOT EXISTS (SELECT 1 FROM ${S}.rf_message_correlation x WHERE x.message_key = m.message_key AND x.bpmn_process_id = $5)
       ORDER BY m.message_key::numeric LIMIT 1`,
      [sub.tenantId, sub.name, sub.correlationKey ?? '', iso(now), sub.bpmnProcessId],
    );
    return r.rows[0]?.data;
  }

  async function loadDelivery(c: Client, deliveryId: string) {
    const r = await c.query(`SELECT state, bpmn_process_id, active_start, data FROM ${S}.rf_delivery WHERE delivery_id = $1`, [deliveryId]);
    if (r.rows.length === 0) throw new StoreError('not-found', `delivery ${deliveryId} not found`);
    const d = r.rows[0].data as Delivery;
    await lockPartition(c, d.message.tenantId, d.message.name, d.message.correlationKey);
    const locked = await c.query(`SELECT state, bpmn_process_id, active_start, data FROM ${S}.rf_delivery WHERE delivery_id = $1 FOR UPDATE`, [deliveryId]);
    if (locked.rows.length === 0) throw new StoreError('not-found', `delivery ${deliveryId} not found`);
    const row = locked.rows[0];
    return { state: row.state as string, bpmnProcessId: row.bpmn_process_id as string, activeStart: row.active_start, delivery: row.data as Delivery };
  }

  const subscriptionRow = async (c: Client, id: string) => {
    const r = await c.query(`SELECT status, data FROM ${S}.rf_subscription WHERE id = $1 FOR UPDATE`, [id]);
    return r.rows[0] as { status: 'open' | 'reserved' | 'closed'; data: Subscription } | undefined;
  };

  const correlation: CorrelationTable = {
    async publish(input) {
      checkMessage(input);
      return tx(async (c): Promise<PublishResult> => {
        await lockPartition(c, input.tenantId, input.name, input.correlationKey);
        const now = clock();
        const id = input.operationId === undefined ? undefined : `publish:${input.operationId}`;
        if (id) {
          await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 17))', [`${S}:${id}`]);
          const done = await operation(c, id);
          if (done !== undefined) return replayPublication(done, input);
        }
        async function finish(messageKey: Key, duplicate: boolean, deliveries: Delivery[] = []) {
          const outcome = publicationOutcome(input, messageKey, duplicate);
          if (id) await c.query(`INSERT INTO ${S}.rf_operation (operation_id, value) VALUES ($1, $2::jsonb)`, [id, json(outcome)]);
          return { ...outcome, deliveries };
        }
        if (input.messageId !== undefined) {
          const dup = await c.query(
            `SELECT message_key FROM ${S}.rf_message WHERE tenant_id = $1 AND name = $2 AND correlation_key = $3 AND message_id = $4 AND ttl_ms > 0 AND expires_at > $5::timestamptz LIMIT 1`,
            [input.tenantId, input.name, input.correlationKey, input.messageId, iso(now)],
          );
          if (dup.rows.length > 0) return finish(dup.rows[0].message_key, true);
        }
        const { m, out } = await route(c, input, now);
        if (input.timeToLiveMs === 0 && out.length === 0) await c.query(`DELETE FROM ${S}.rf_message WHERE message_key = $1`, [m.messageKey]);
        return finish(m.messageKey, false, out);
      });
    },
    async correlate(input) {
      checkMessage({ ...input, timeToLiveMs: 0 }, false);
      return tx(async (c): Promise<CorrelateResult | undefined> => {
        await lockPartition(c, input.tenantId, input.name, input.correlationKey);
        const now = clock();
        const { m, out } = await route(c, { ...input, timeToLiveMs: 0 }, now);
        if (out.length === 0) {
          await c.query(`DELETE FROM ${S}.rf_message WHERE message_key = $1`, [m.messageKey]);
          return undefined;
        }
        return { messageKey: m.messageKey, deliveries: out, primary: primaryDelivery(out) };
      });
    },
    async subscribe(sub) {
      checkSubscription(sub);
      return tx(async (c) => {
        if (sub.kind === 'message') await lockPartition(c, sub.tenantId, sub.name, sub.correlationKey ?? '');
        const existing = await c.query(`SELECT data, drained FROM ${S}.rf_subscription WHERE id = $1 FOR UPDATE`, [sub.id]);
        if (existing.rows.length > 0) {
          if (!sameSubscription(existing.rows[0].data, sub)) throw new StoreError('conflict', `subscription ${sub.id} exists with different content`);
          return (existing.rows[0].drained as MessageRow | null) ?? undefined;
        }
        const now = clock();
        let drained: MessageRow | undefined;
        let status: 'open' | 'closed' = 'open';
        if (sub.kind === 'message') {
          drained = await nextBuffered(c, sub, now);
          if (drained && isInterrupting(sub)) {
            await c.query(`INSERT INTO ${S}.rf_message_correlation (message_key, bpmn_process_id) VALUES ($1, $2)`, [drained.messageKey, sub.bpmnProcessId]);
            await recordCorrelation(c, drained, { kind: 'instance', subscription: sub }, now);
            status = 'closed';
          }
        }
        await c.query(
          `INSERT INTO ${S}.rf_subscription (id, kind, tenant_id, name, correlation_key, bpmn_process_id, status, data, drained) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb)`,
          [sub.id, sub.kind, sub.tenantId, sub.name, sub.correlationKey ?? '', sub.bpmnProcessId, status, json(sub), status === 'closed' ? json(drained) : null],
        );
        await setSubState(c, sub, status === 'closed' ? 'CORRELATED' : 'CREATED', now);
        if (drained && status === 'open') return deliver(c, drained, { kind: 'instance', subscription: sub }, now);
        return drained;
      });
    },
    async unsubscribe(id) {
      assertKey(id, 'subscription id');
      await tx(async (c) => {
        const s = await subscriptionRow(c, id);
        if (!s || s.status === 'closed') return;
        await setSubStatus(c, id, 'closed');
        await setSubState(c, s.data, 'DELETED', clock());
      });
    },
    async migrate(update) {
      checkSubscriptionMigration(update);
      return tx(async (c) => {
        const s = await subscriptionRow(c, update.id);
        if (!s || s.status === 'closed') return undefined;
        const updated = migrateSubscription(s.data, update);
        await c.query(`UPDATE ${S}.rf_subscription SET bpmn_process_id = $2, data = $3::jsonb WHERE id = $1`, [update.id, updated.bpmnProcessId, json(updated)]);
        if (updated.kind === 'message') {
          const current = (await getRow(c, 'messageSubscription', updated.id, true)) as EntityRow<'messageSubscription'> | undefined;
          await setSubState(c, updated, current?.messageSubscriptionState ?? 'CREATED', clock());
        }
        return updated;
      });
    },
    async acknowledge(deliveryId) {
      return tx(async (c) => {
        const d = await loadDelivery(c, deliveryId);
        if (d.state !== 'pending') return undefined;
        await c.query(`UPDATE ${S}.rf_delivery SET state = 'acked' WHERE delivery_id = $1`, [deliveryId]);
        const now = clock();
        await recordCorrelation(c, d.delivery.message, d.delivery.target, now);
        let next: Delivery | undefined;
        if (d.delivery.target.kind === 'instance') {
          const s = await subscriptionRow(c, d.delivery.target.subscription.id);
          if (s && s.status === 'reserved') {
            await setSubState(c, s.data, 'CORRELATED', now);
            if (isInterrupting(s.data)) await setSubStatus(c, s.data.id, 'closed');
            else {
              await setSubStatus(c, s.data.id, 'open');
              const m = await nextBuffered(c, s.data, now);
              if (m) next = await deliver(c, m, { kind: 'instance', subscription: s.data }, now);
            }
          }
        }
        await cleanup(c, d.delivery.message.messageKey, now);
        return next;
      });
    },
    async reject(deliveryId) {
      return tx(async (c) => {
        const d = await loadDelivery(c, deliveryId);
        if (d.state !== 'pending') return undefined;
        await c.query(`UPDATE ${S}.rf_delivery SET state = 'rejected' WHERE delivery_id = $1`, [deliveryId]);
        const now = clock();
        const message = d.delivery.message;
        await c.query(`DELETE FROM ${S}.rf_message_correlation WHERE message_key = $1 AND bpmn_process_id = $2`, [message.messageKey, d.bpmnProcessId]);
        let next: Delivery | undefined;
        if (d.delivery.target.kind === 'start') {
          const a = d.activeStart as { tenantId: string; bpmnProcessId: string; correlationKey: string; processInstanceKey: string } | null;
          if (a) {
            await c.query(`DELETE FROM ${S}.rf_active_start WHERE tenant_id = $1 AND bpmn_process_id = $2 AND correlation_key = $3 AND process_instance_key = $4`, [
              a.tenantId,
              a.bpmnProcessId,
              a.correlationKey,
              a.processInstanceKey,
            ]);
          }
        } else {
          const rejected = d.delivery.target.subscription;
          const s = await subscriptionRow(c, rejected.id);
          if (s && s.status !== 'closed') {
            await setSubStatus(c, rejected.id, 'closed');
            await setSubState(c, s.data, 'DELETED', now);
          }
          const alive = await c.query(`SELECT 1 FROM ${S}.rf_message WHERE message_key = $1`, [message.messageKey]);
          if (alive.rows.length > 0) {
            const others = (await openSubscriptions(c, rejected.tenantId, rejected.name, rejected.correlationKey ?? '')).filter((o) => o.bpmnProcessId === rejected.bpmnProcessId);
            const [target] = selectInstanceTargets(others, await correlatedSet(c, message.messageKey));
            if (target) next = await deliver(c, message, { kind: 'instance', subscription: target }, now);
          }
        }
        await cleanup(c, message.messageKey, now);
        return next;
      });
    },
    async replaceStartSubscriptions(bpmnProcessId, tenantId, list, owner) {
      for (const s of list) checkStart(s, bpmnProcessId, tenantId);
      await tx(async (c) => {
        await boundLocks(c);
        await lockProcess(c, tenantId, bpmnProcessId);
        if (owner) await renewStarts(c, bpmnProcessId, tenantId, owner);
        const now = clock();
        const old = await c.query(`DELETE FROM ${S}.rf_start WHERE tenant_id = $1 AND bpmn_process_id = $2 RETURNING data`, [tenantId, bpmnProcessId]);
        for (const { data } of old.rows)
          if ((data as StartSubscription).kind === 'message') await putRow(c, 'messageSubscription', startSearchRow(data, 'DELETED', now) as unknown as Record<string, unknown>);
        for (const [position, s] of list.entries()) {
          await c.query(`INSERT INTO ${S}.rf_start (tenant_id, bpmn_process_id, position, kind, name, data) VALUES ($1, $2, $3, $4, $5, $6::jsonb)`, [
            tenantId,
            bpmnProcessId,
            position,
            s.kind,
            s.name,
            json(s),
          ]);
          if (s.kind === 'message') await putRow(c, 'messageSubscription', startSearchRow(s, 'CREATED', now) as unknown as Record<string, unknown>);
        }
      });
    },
    async signalTargets(name, tenantId, signalKey) {
      return rawTx(async (c) => {
        const id = `signal:${signalKey}`;
        if (signalKey !== undefined) {
          await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 17))', [`${S}:${id}`]);
          const saved = await operation(c, id);
          if (saved) return saved;
        }
        const result = await c.query(
          `SELECT
          ARRAY(SELECT data FROM ${S}.rf_subscription WHERE kind='signal' AND status<>'closed' AND name=$1 AND tenant_id=$2 ORDER BY id::numeric) AS subscriptions,
          ARRAY(SELECT data FROM ${S}.rf_start WHERE kind='signal' AND name=$1 AND tenant_id=$2 ORDER BY bpmn_process_id, position) AS starts`,
          [name, tenantId],
        );
        const targets = result.rows[0];
        if (signalKey !== undefined) await c.query(`INSERT INTO ${S}.rf_operation (operation_id,value) VALUES ($1,$2::jsonb)`, [id, json(targets)]);
        return targets;
      });
    },
    async releaseStart(processInstanceKey) {
      assertKey(processInstanceKey, 'processInstanceKey');
      return tx(async (c) => {
        const found = await c.query(`SELECT tenant_id, bpmn_process_id, correlation_key FROM ${S}.rf_active_start WHERE process_instance_key = $1`, [processInstanceKey]);
        if (found.rows.length === 0) return undefined;
        const { tenant_id: tenantId, bpmn_process_id: bpmnProcessId, correlation_key: correlationKey } = found.rows[0];
        await lockProcess(c, tenantId, bpmnProcessId);
        const starts = (await c.query(`SELECT data FROM ${S}.rf_start WHERE kind = 'message' AND tenant_id = $1 AND bpmn_process_id = $2`, [tenantId, bpmnProcessId])).rows.map(
          (r) => r.data as StartSubscription,
        );
        const names = [...new Set(starts.map((s) => s.name))].sort();
        for (const name of names) await lockPartition(c, tenantId, name, correlationKey);
        if (!(await c.query(`DELETE FROM ${S}.rf_active_start WHERE process_instance_key = $1`, [processInstanceKey])).rowCount) return undefined;
        if (names.length === 0) return undefined;
        const now = clock();
        const r = await c.query(
          `SELECT m.data FROM ${S}.rf_message m WHERE m.tenant_id = $1 AND m.correlation_key = $2 AND m.name = ANY($3::text[]) AND m.ttl_ms > 0 AND m.expires_at > $4::timestamptz
             AND NOT EXISTS (SELECT 1 FROM ${S}.rf_message_correlation x WHERE x.message_key = m.message_key AND x.bpmn_process_id = $5)
           ORDER BY m.message_key::numeric LIMIT 1`,
          [tenantId, correlationKey, names, iso(now), bpmnProcessId],
        );
        if (r.rows.length === 0) return undefined;
        const m = r.rows[0].data as MessageRow;
        return startDelivery(c, m, starts.find((s) => s.name === m.name) as StartSubscription, now);
      });
    },
    async sweep(): Promise<SweepResult> {
      return tx(async (c) => {
        const now = clock();
        const re = await c.query(
          `UPDATE ${S}.rf_delivery SET lease_until = $2::timestamptz WHERE state = 'pending' AND lease_until <= $1::timestamptz RETURNING delivery_id, data`,
          [iso(now), iso(now + leaseMs)],
        );
        const gone = await c.query(
          `WITH gone AS (DELETE FROM ${S}.rf_message m WHERE NOT (m.ttl_ms > 0 AND m.expires_at > $1::timestamptz)
             AND NOT EXISTS (SELECT 1 FROM ${S}.rf_delivery d WHERE d.message_key = m.message_key AND d.state = 'pending') RETURNING m.message_key, m.ttl_ms),
           c AS (DELETE FROM ${S}.rf_message_correlation WHERE message_key IN (SELECT message_key FROM gone))
           SELECT count(*) FILTER (WHERE ttl_ms > 0)::int AS n FROM gone`,
          [iso(now)],
        );
        await c.query(`DELETE FROM ${S}.rf_delivery WHERE state <> 'pending'`);
        const redeliveries = re.rows.map((r) => r.data as Delivery).sort((a, b) => (BigInt(a.deliveryId) < BigInt(b.deliveryId) ? -1 : 1));
        return { expiredMessages: gone.rows[0].n as number, redeliveries };
      });
    },
  };

  return {
    projections,
    jobs,
    correlation,
    capabilities,
    search: reader,
    syncSearch,
    sql: { search: (entity, query) => compileSearch(S, entity, query).rows, rank: rankSql },
    schema: S,
    pool,
    async seedRows(rows) {
      await tx(async (c) => {
        const groups = new Set<string>();
        for (const { entity, row } of rows) {
          const valid = validateRow(entity, row);
          rowKey(entity, valid);
          const g = versionGroup(entity, valid as Record<string, unknown>);
          if (g) groups.add(g);
        }
        await lockGroups(c, groups);
        for (const { entity, row } of rows) await putRow(c, entity, row as Record<string, unknown>);
        // Seeded definitions get their latest flag like written ones (OpenSearch filters on it).
        for (const g of groups) await refreshLatest(c, g);
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      await keyPool.end();
      if (ownsPool) await pool.end();
    },
  };
}
