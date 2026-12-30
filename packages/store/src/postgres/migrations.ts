// PostgreSQL schema and migrations. Each migration runs once per schema, in order, inside a transaction, under a
// session advisory lock. Required extensions: pg_trgm, unaccent, fuzzystrmatch and btree_gin (contrib, trusted since
// PostgreSQL 13). Optional, enabled when available: rum (ranked text search index) and pg_search (ParadeDB BM25; AGPL-3.0,
// so never bundled: see the package README).
import type { PoolClient } from 'pg';
import { StoreError } from '../errors.js';
import { FIRST_KEY } from '../keys.js';

export const REQUIRED_EXTENSIONS = ['pg_trgm', 'unaccent', 'fuzzystrmatch', 'btree_gin'] as const;
export const OPTIONAL_EXTENSIONS = ['rum', 'pg_search'] as const;
export type OptionalExtension = (typeof OPTIONAL_EXTENSIONS)[number];

const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

export function checkIdentifier(value: string, what: string): string {
  if (!IDENT.test(value)) throw new StoreError('invalid-argument', `${what} must be a lower case SQL identifier`);
  return value;
}

/** The base schema. `S` is the store schema, `L` the text search configuration of the language column. */
function base(S: string, L: string): string {
  return `
CREATE SCHEMA IF NOT EXISTS ${S};

CREATE FUNCTION ${S}.rf_fold(text) RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
  AS $$ SELECT lower(public.unaccent('public.unaccent'::regdictionary, $1)) $$;
CREATE FUNCTION ${S}.rf_words(text) RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
  AS $$ SELECT btrim(regexp_replace(${S}.rf_fold($1), '[^[:alnum:]]+', ' ', 'g')) $$;
CREATE FUNCTION ${S}.rf_soundex_codes(text) RETURNS text[] LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
  AS $$ SELECT coalesce(array_agg(DISTINCT public.soundex(w)) FILTER (WHERE public.soundex(w) <> ''), '{}')
        FROM regexp_split_to_table(${S}.rf_words($1), ' ') AS w WHERE w <> '' $$;
CREATE FUNCTION ${S}.rf_tsquery(text, boolean) RETURNS tsquery LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
  AS $$ SELECT CASE WHEN count(*) = 0 THEN NULL
                    ELSE to_tsquery('simple'::regconfig, string_agg(w || CASE WHEN $2 THEN ':*' ELSE '' END, ' & ')) END
        FROM regexp_split_to_table(${S}.rf_words($1), ' ') AS w WHERE w <> '' $$;
CREATE FUNCTION ${S}.rf_instant(text) RETURNS timestamptz LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
  AS $$ SELECT $1::timestamptz $$;
CREATE FUNCTION ${S}.rf_like_escape(text) RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
  AS $$ SELECT replace(replace(replace($1, '\\', '\\\\'), '%', '\\%'), '_', '\\_') $$;

CREATE TABLE ${S}.rf_meta (name text PRIMARY KEY, value text NOT NULL);
INSERT INTO ${S}.rf_meta (name, value) VALUES ('text_language', '${L}');

CREATE TABLE ${S}.rf_key_counter (id int PRIMARY KEY CHECK (id = 1), next numeric(20, 0) NOT NULL);
INSERT INTO ${S}.rf_key_counter (id, next) VALUES (1, ${FIRST_KEY});

CREATE TABLE ${S}.rf_entity (
  id bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  entity text NOT NULL,
  key text NOT NULL,
  tenant_id text,
  process_instance_key text,
  data jsonb NOT NULL,
  search_text text NOT NULL DEFAULT '',
  search_tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, ${S}.rf_words(search_text))) STORED,
  search_tsv_lang tsvector GENERATED ALWAYS AS (to_tsvector('${L}'::regconfig, ${S}.rf_fold(search_text))) STORED,
  search_fold text GENERATED ALWAYS AS (${S}.rf_fold(search_text)) STORED,
  search_soundex text[] GENERATED ALWAYS AS (${S}.rf_soundex_codes(search_text)) STORED,
  PRIMARY KEY (entity, key)
);
-- btree_gin lets the entity discriminator share each GIN index with the text columns.
CREATE INDEX rf_entity_tsv ON ${S}.rf_entity USING gin (entity, search_tsv);
CREATE INDEX rf_entity_tsv_lang ON ${S}.rf_entity USING gin (entity, search_tsv_lang);
CREATE INDEX rf_entity_soundex ON ${S}.rf_entity USING gin (entity, search_soundex);
CREATE INDEX rf_entity_trgm ON ${S}.rf_entity USING gin (entity, search_fold public.gin_trgm_ops);
CREATE INDEX rf_entity_data ON ${S}.rf_entity USING gin (entity, data jsonb_path_ops);
CREATE INDEX rf_entity_instance ON ${S}.rf_entity (entity, process_instance_key);
CREATE INDEX rf_entity_key_order ON ${S}.rf_entity (entity, (key::numeric)) WHERE entity <> 'decisionInstance';
CREATE INDEX rf_entity_job_claim ON ${S}.rf_entity ((data->>'type'), ((data->>'priority')::int) DESC, ((data->>'jobKey')::numeric))
  WHERE entity = 'job';

-- Rows changed since the external search backend (OpenSearch) last indexed them; the id orders and versions them.
CREATE TABLE ${S}.rf_search_outbox (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, entity text NOT NULL, key text NOT NULL);
CREATE TABLE ${S}.rf_watermark (process_instance_key text PRIMARY KEY, sequence bigint NOT NULL);
CREATE TABLE ${S}.rf_job_outcome (outcome_id text PRIMARY KEY, job_key text NOT NULL, outcome jsonb NOT NULL);

CREATE TABLE ${S}.rf_message (
  message_key text PRIMARY KEY,
  tenant_id text NOT NULL,
  name text NOT NULL,
  correlation_key text NOT NULL,
  message_id text,
  ttl_ms bigint NOT NULL,
  expires_at timestamptz NOT NULL,
  data jsonb NOT NULL
);
CREATE INDEX rf_message_partition ON ${S}.rf_message (tenant_id, name, correlation_key, (message_key::numeric));
CREATE INDEX rf_message_expiry ON ${S}.rf_message (expires_at);
CREATE TABLE ${S}.rf_message_correlation (message_key text NOT NULL, bpmn_process_id text NOT NULL, PRIMARY KEY (message_key, bpmn_process_id));
CREATE TABLE ${S}.rf_subscription (
  id text PRIMARY KEY,
  kind text NOT NULL,
  tenant_id text NOT NULL,
  name text NOT NULL,
  correlation_key text NOT NULL,
  bpmn_process_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('open', 'reserved', 'closed')),
  data jsonb NOT NULL,
  drained jsonb
);
CREATE INDEX rf_subscription_open ON ${S}.rf_subscription (kind, tenant_id, name, correlation_key, (id::numeric)) WHERE status = 'open';
CREATE TABLE ${S}.rf_start (
  tenant_id text NOT NULL,
  bpmn_process_id text NOT NULL,
  position int NOT NULL,
  kind text NOT NULL,
  name text NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (tenant_id, bpmn_process_id, position)
);
CREATE INDEX rf_start_name ON ${S}.rf_start (kind, tenant_id, name);
CREATE TABLE ${S}.rf_active_start (
  tenant_id text NOT NULL,
  bpmn_process_id text NOT NULL,
  correlation_key text NOT NULL,
  process_instance_key text NOT NULL UNIQUE,
  PRIMARY KEY (tenant_id, bpmn_process_id, correlation_key)
);
CREATE TABLE ${S}.rf_delivery (
  delivery_id text PRIMARY KEY,
  message_key text NOT NULL,
  state text NOT NULL,
  lease_until timestamptz NOT NULL,
  bpmn_process_id text NOT NULL,
  active_start jsonb,
  data jsonb NOT NULL
);
CREATE INDEX rf_delivery_pending ON ${S}.rf_delivery (message_key) WHERE state = 'pending';
CREATE INDEX rf_delivery_lease ON ${S}.rf_delivery (lease_until) WHERE state = 'pending';
`;
}

export interface Migration {
  readonly version: number;
  readonly name: string;
  sql(schema: string, language: string): string;
}

/** One version per (definition id, tenant): a backstop for the write path's own check. */
function versionUniqueness(S: string): string {
  return [
    ['processDefinition', 'processDefinitionId'],
    ['decisionDefinition', 'decisionDefinitionId'],
    ['decisionRequirements', 'decisionRequirementsId'],
    ['form', 'formId'],
  ]
    .map(
      ([entity, id]) =>
        `CREATE UNIQUE INDEX rf_entity_version_${entity} ON ${S}.rf_entity ((data->>'${id}'), (data->>'tenantId'), ((data->>'version')::int)) WHERE entity = '${entity}';`,
    )
    .join('\n');
}

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: 'base', sql: base },
  {
    version: 2,
    name: 'version-uniqueness-and-operations',
    sql: (S) =>
      `${versionUniqueness(S)}\n-- Idempotent operations of retried callers: key blocks and published message keys by operation id.\nCREATE TABLE ${S}.rf_operation (operation_id text PRIMARY KEY, value jsonb NOT NULL);`,
  },
  {
    version: 3,
    name: 'resource-version-uniqueness',
    sql: (S) =>
      `CREATE UNIQUE INDEX rf_entity_version_resource ON ${S}.rf_entity ((data->>'resourceId'), (data->>'tenantId'), ((data->>'version')::int)) WHERE entity = 'resource';`,
  },
  {
    version: 4,
    name: 'pending-start-registrations',
    sql: (S) => `CREATE TABLE ${S}.rf_pending_start (
      tenant_id text NOT NULL, process_id text NOT NULL, dirty boolean NOT NULL DEFAULT true,
      owner uuid, lease_until timestamptz, timers text[] NOT NULL DEFAULT '{}', PRIMARY KEY (tenant_id, process_id)
    );`,
  },
  {
    version: 5,
    name: 'instance-key-order',
    sql: (S) => `CREATE INDEX rf_entity_instance_key_order ON ${S}.rf_entity (entity, process_instance_key, (key::numeric))
      WHERE entity <> 'decisionInstance' AND process_instance_key IS NOT NULL;`,
  },
  {
    version: 6,
    name: 'definition-latest-candidates',
    sql: (S) =>
      ['processDefinition', 'decisionDefinition']
        .map(
          (entity) =>
            `CREATE INDEX rf_entity_latest_${entity} ON ${S}.rf_entity ((data->>'${entity}Id'), (data->>'tenantId'))
       WHERE entity = '${entity}' AND data->'latest' IS DISTINCT FROM 'false'::jsonb;`,
        )
        .join('\n'),
  },
  {
    version: 7,
    name: 'job-cancellation',
    sql: (S) => `CREATE TABLE ${S}.rf_job_cancellation (job_key text PRIMARY KEY);`,
  },
  {
    version: 8,
    name: 'start-reservations',
    sql: (S) => `CREATE TABLE ${S}.rf_start_reservation (instance_key text PRIMARY KEY, definition_key text NOT NULL, reserved_at bigint NOT NULL);
      CREATE INDEX rf_reserved_definition ON ${S}.rf_start_reservation (definition_key);
      CREATE INDEX rf_open_definition ON ${S}.rf_entity ((data->>'processDefinitionKey'))
        WHERE entity = 'processInstance' AND data->>'state' IN ('ACTIVE','SUSPENDED');`,
  },
  {
    version: 9,
    name: 'search-outbox-claims',
    sql: (S) => `ALTER TABLE ${S}.rf_search_outbox
        ADD COLUMN owner uuid,
        ADD COLUMN lease_until timestamptz,
        ADD COLUMN writer uuid;
      ALTER TABLE ${S}.rf_search_outbox ALTER COLUMN writer SET DEFAULT nullif(current_setting('rice_flow.search_writer', true), '')::uuid;
      CREATE INDEX rf_search_writer ON ${S}.rf_search_outbox (writer) WHERE writer IS NOT NULL;`,
  },
];

async function extensionState(client: PoolClient, name: string): Promise<{ installed: boolean; available: boolean; schema: string | null }> {
  const r = await client.query(
    `SELECT (SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = $1) AS schema,
            EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = $1) AS available`,
    [name],
  );
  return { installed: r.rows[0].schema !== null, available: r.rows[0].available, schema: r.rows[0].schema };
}

/** Ensure an extension exists in `public`; optional ones report false when unavailable or not permitted. */
async function ensureExtension(client: PoolClient, name: string, optional: boolean): Promise<boolean> {
  const state = await extensionState(client, name);
  if (state.installed) {
    if (state.schema !== 'public' && !optional) throw new StoreError('unavailable', `extension ${name} must live in schema public, found ${state.schema}`);
    return true;
  }
  if (!state.available) {
    if (optional) return false;
    throw new StoreError('unavailable', `PostgreSQL extension ${name} is not available on the server`);
  }
  try {
    await client.query('SAVEPOINT rf_ext');
    await client.query(`CREATE EXTENSION IF NOT EXISTS ${name} WITH SCHEMA public`);
    await client.query('RELEASE SAVEPOINT rf_ext');
    return true;
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT rf_ext');
    if (optional) return false;
    throw new StoreError('unavailable', `could not create extension ${name}: ${(error as Error).message}`);
  }
}

export interface MigrationResult {
  readonly applied: readonly number[];
  readonly extensions: Readonly<Record<OptionalExtension, boolean>>;
  readonly language: string;
}

/** Bring a schema to the latest version and enable optional extensions with their indexes. */
export async function migrate(client: PoolClient, schema: string, language: string): Promise<MigrationResult> {
  const S = checkIdentifier(schema, 'schema');
  const L = checkIdentifier(language, 'text language');
  await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [`rice-flow-store:${S}`]);
  try {
    await client.query('BEGIN');
    try {
      for (const name of REQUIRED_EXTENSIONS) await ensureExtension(client, name, false);
      const extensions = { rum: await ensureExtension(client, 'rum', true), pg_search: await ensureExtension(client, 'pg_search', true) };
      await client.query(`CREATE SCHEMA IF NOT EXISTS ${S}`);
      await client.query(`CREATE TABLE IF NOT EXISTS ${S}.rf_migration (version int PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
      const done = new Set((await client.query(`SELECT version FROM ${S}.rf_migration`)).rows.map((r) => r.version as number));
      const applied: number[] = [];
      for (const m of MIGRATIONS) {
        if (done.has(m.version)) continue;
        await client.query(m.sql(S, L));
        await client.query(`INSERT INTO ${S}.rf_migration (version, name) VALUES ($1, $2)`, [m.version, m.name]);
        applied.push(m.version);
      }
      const stored = (await client.query(`SELECT value FROM ${S}.rf_meta WHERE name = 'text_language'`)).rows[0]?.value as string;
      if (extensions.rum) await client.query(`CREATE INDEX IF NOT EXISTS rf_entity_rum ON ${S}.rf_entity USING rum (search_tsv public.rum_tsvector_ops)`);
      if (extensions.pg_search) {
        await client.query('SAVEPOINT rf_bm25');
        try {
          await client.query(`CREATE INDEX IF NOT EXISTS rf_entity_bm25 ON ${S}.rf_entity USING bm25 (id, search_fold) WITH (key_field = 'id')`);
          await client.query('RELEASE SAVEPOINT rf_bm25');
        } catch {
          await client.query('ROLLBACK TO SAVEPOINT rf_bm25');
          extensions.pg_search = false;
        }
      }
      await client.query('COMMIT');
      return { applied, extensions, language: stored };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [`rice-flow-store:${S}`]);
  }
}
