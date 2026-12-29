// The OpenSearch search backend: an `ExternalSearchBackend` the PostgreSQL store feeds through its outbox. It speaks the
// OpenSearch REST API with `fetch` (no client dependency) and holds the normalized query semantics of `query.ts`:
// keyword fields compare by code point, `missing: _last` both ways, `must_not` for neq and notIn so missing values match,
// keyset paging compiled to range clauses (search_after cannot express null tuples). Text search reads per-field values
// the adapter derives in TypeScript (words, folded text, Soundex codes), so match, prefix, substring, fuzzy and phonetic
// select exactly what the reference does; `language` matches go through an analyzed English field.
import { compileTextPredicate } from '../camunda.js';
import { LATEST_FLAGGED } from '../core/apply.js';
import { ENTITY_NAMES, type Entity, type EntityRow, entitySpec, type FieldSpec } from '../entities.js';
import { BulkError, StoreError } from '../errors.js';
import { compareKeys } from '../keys.js';
import type { AggregateGroup, AggregateSpec, BackendPage, Condition, ExternalSearchBackend, NormalizedQuery, Predicate, Scalar, SortSpec, SortValues } from '../query.js';
import { checkAggregate, fuzzyBudget, JSON_NUMBER, normalizeText, scalarMatches, sortableDecimal, sortGroups, soundex, textPrefix, words } from '../semantics.js';
import type { RankedHit, RankedTextQuery } from '../store.js';

export interface OpenSearchOptions {
  /** Base URL, for example `http://127.0.0.1:9200`. */
  readonly node: string;
  /** Index name prefix; one index per entity. Default `rice-flow`. */
  readonly indexPrefix?: string;
  /** Extra request headers (for example an Authorization header the caller reads from its secret store). */
  readonly headers?: Readonly<Record<string, string>>;
  /** Per request, including the response body. Default 30,000 ms, as in the official client. */
  readonly requestTimeoutMs?: number;
  /** Cancel all requests for this backend. */
  readonly signal?: AbortSignal;
  readonly fetch?: typeof fetch;
}

export interface OpenSearchBackend extends ExternalSearchBackend {
  /** Delete this backend's indices (tests and rebuilds). */
  drop(): Promise<void>;
  /** The request body a search sends, for inspection. */
  body(entity: Entity, query: NormalizedQuery): Promise<Record<string, unknown>>;
}

type Json = Record<string, unknown>;
const KEYWORD = { type: 'keyword', ignore_above: 8191 };
const MAX_TERMS = 65_536;

const F = (field: string) => `f.${field}`;
const T = (field: string, kind: 'words' | 'fold' | 'soundex' | 'text') => `t.${field}.${kind}`;

function luceneWildcard(camunda: string): string {
  let out = '';
  const chars = Array.from(camunda);
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (c === '\\' && i + 1 < chars.length && (chars[i + 1] === '*' || chars[i + 1] === '?' || chars[i + 1] === '\\')) out += `\\${chars[++i]}`;
    else if (c === '\\') out += '\\\\';
    else out += c;
  }
  return out;
}

const escapeWildcard = (literal: string) => literal.replace(/[\\*?]/g, (c) => `\\${c}`);

function fieldMapping(spec: FieldSpec): Json | undefined {
  switch (spec.type) {
    case 'key':
      return { type: 'long', fields: { s: KEYWORD } };
    case 'int':
      return { type: 'long' };
    case 'bool':
      return { type: 'boolean' };
    case 'date':
      return { type: 'date', format: 'strict_date_optional_time||epoch_millis' };
    case 'json':
      return undefined;
    default:
      return KEYWORD;
  }
}

function mappings(entity: Entity): Json {
  const spec = entitySpec(entity);
  const f: Json = {};
  for (const [name, field] of Object.entries(spec.fields)) {
    if (field.storedOnly) continue;
    const m = fieldMapping(field);
    if (m) f[name] = m;
    // Numeric variable values as an exact, byte-ordered string (a double would merge 2^53 and 2^53 + 1).
    if (field.type === 'value') f[`${name}__num`] = KEYWORD;
  }
  const t: Json = {};
  for (const name of spec.text) {
    t[name] = {
      properties: {
        words: KEYWORD,
        fold: KEYWORD,
        soundex: KEYWORD,
        text: { type: 'text', analyzer: 'rf_english' },
      },
    };
  }
  return { dynamic: 'strict', properties: { row: { type: 'object', enabled: false }, f: { properties: f }, t: { properties: t } } };
}

const SETTINGS = {
  analysis: {
    filter: { rf_english_stem: { type: 'stemmer', language: 'english' } },
    analyzer: { rf_english: { type: 'custom', tokenizer: 'standard', filter: ['lowercase', 'asciifolding', 'rf_english_stem'] } },
  },
};

export function document(entity: Entity, row: EntityRow<Entity>): Json {
  const spec = entitySpec(entity);
  const source = row as Record<string, unknown>;
  const f: Json = {};
  for (const [name, field] of Object.entries(spec.fields)) {
    const v = source[name];
    if (field.storedOnly || field.type === 'json' || v === undefined || v === null) continue;
    if (field.type === 'list' && Array.isArray(v) && v.length === 0) continue;
    f[name] = v;
    if (field.type === 'value' && typeof v === 'string' && JSON_NUMBER.test(v)) f[`${name}__num`] = sortableDecimal(v);
  }
  const t: Json = {};
  for (const name of spec.text) {
    const v = source[name];
    if (typeof v !== 'string' || v.length === 0) continue;
    const ws = words(v);
    t[name] = { words: [...new Set(ws)], fold: normalizeText(v), soundex: [...new Set(ws.map(soundex).filter((c) => c !== ''))], text: v };
  }
  return { row, f, t };
}

const bool = (clauses: Json): Json => ({ bool: clauses });
const MATCH_NONE: Json = { match_none: {} };
const MATCH_ALL: Json = { match_all: {} };

function scalar(spec: FieldSpec, v: Scalar): Scalar {
  return spec.type === 'key' ? String(v) : v;
}

/**
 * A list field matches by element: neq and notIn need no element to match, and every positive operator must hold for the
 * same element. Each clause on a multi-valued keyword field matches any element on its own, so positive operators
 * combine before they reach OpenSearch: eq or in fix the candidate values and the others filter them here.
 */
function listCondition(path: string, cond: Condition): Json[] {
  const out: Json[] = [];
  if (cond.exists !== undefined) out.push(cond.exists ? { exists: { field: path } } : bool({ must_not: [{ exists: { field: path } }] }));
  if (cond.neq !== undefined) out.push(bool({ must_not: [{ term: { [path]: String(cond.neq) } }] }));
  if (cond.notIn !== undefined && cond.notIn.length > 0) out.push(bool({ must_not: [{ terms: { [path]: cond.notIn.map(String) } }] }));
  const rest: Condition = {
    ...(cond.like !== undefined ? { like: cond.like } : {}),
    ...(cond.gt !== undefined ? { gt: cond.gt } : {}),
    ...(cond.gte !== undefined ? { gte: cond.gte } : {}),
    ...(cond.lt !== undefined ? { lt: cond.lt } : {}),
    ...(cond.lte !== undefined ? { lte: cond.lte } : {}),
  };
  const ranged = rest.gt !== undefined || rest.gte !== undefined || rest.lt !== undefined || rest.lte !== undefined;
  if (cond.eq !== undefined || cond.in !== undefined) {
    let candidates = cond.eq !== undefined ? [String(cond.eq)] : (cond.in?.map(String) ?? []);
    if (cond.eq !== undefined && cond.in !== undefined) candidates = candidates.filter((c) => cond.in?.some((i) => String(i) === c));
    candidates = candidates.filter((c) => scalarMatches('string', c, rest));
    out.push(candidates.length === 0 ? MATCH_NONE : { terms: { [path]: candidates } });
  } else if (rest.like !== undefined && ranged) {
    throw new StoreError('unsupported', 'a list filter cannot combine $like with a range on the same element');
  } else if (rest.like !== undefined) {
    out.push({ wildcard: { [path]: { value: luceneWildcard(rest.like), case_insensitive: false } } });
  } else if (ranged) {
    // One range clause holds all bounds, so they apply to the same element.
    const range: Json = {};
    for (const op of ['gt', 'gte', 'lt', 'lte'] as const) if (rest[op] !== undefined) range[op] = String(rest[op]);
    out.push({ range: { [path]: range } });
  }
  return out;
}

function condition(entity: Entity, field: string, cond: Condition): Json[] {
  const spec = entitySpec(entity).fields[field];
  if (!spec || spec.storedOnly || spec.type === 'json') throw new StoreError('invalid-query', `${entity}.${field} is not filterable`);
  const path = F(field);
  const out: Json[] = [];
  const v = (x: Scalar) => scalar(spec, x);
  if (spec.type === 'list') return listCondition(path, cond);
  if (cond.exists !== undefined) out.push(cond.exists ? { exists: { field: path } } : bool({ must_not: [{ exists: { field: path } }] }));
  if (cond.eq !== undefined) out.push({ term: { [path]: v(cond.eq) } });
  if (cond.neq !== undefined) out.push(bool({ must_not: [{ term: { [path]: v(cond.neq) } }] }));
  if (cond.in !== undefined) out.push(cond.in.length === 0 ? MATCH_NONE : { terms: { [path]: cond.in.map(v) } });
  if (cond.notIn !== undefined && cond.notIn.length > 0) out.push(bool({ must_not: [{ terms: { [path]: cond.notIn.map(v) } }] }));
  if (cond.like !== undefined) out.push({ wildcard: { [spec.type === 'key' ? `${path}.s` : path]: { value: luceneWildcard(cond.like), case_insensitive: false } } });
  for (const op of ['gt', 'gte', 'lt', 'lte'] as const) {
    const x = cond[op];
    if (x === undefined) continue;
    if (spec.type === 'value' && JSON_NUMBER.test(String(x))) out.push({ range: { [`${path}__num`]: { [op]: sortableDecimal(String(x)) } } });
    else out.push({ range: { [path]: { [op]: v(x) } } });
  }
  return out;
}

interface BulkResult {
  readonly status: number;
  readonly error?: unknown;
}

export function createOpenSearchBackend(options: OpenSearchOptions): OpenSearchBackend {
  const base = options.node.replace(/\/+$/, '');
  const prefix = options.indexPrefix ?? 'rice-flow';
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(prefix)) throw new StoreError('invalid-argument', 'indexPrefix must be a lower case OpenSearch index name');
  const timeout = options.requestTimeoutMs ?? 30_000;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) throw new StoreError('invalid-argument', 'requestTimeoutMs must be a positive timer interval');
  const doFetch = options.fetch ?? fetch;
  const index = (entity: Entity) => `${prefix}-${entity.toLowerCase()}`;

  async function call(method: string, path: string, body?: unknown, ndjson = false, cancel?: AbortSignal): Promise<{ status: number; json: Json }> {
    const signals = [AbortSignal.timeout(timeout)];
    if (options.signal) signals.push(options.signal);
    if (cancel) signals.push(cancel);
    const signal = AbortSignal.any(signals);
    signal.throwIfAborted();
    // An injected fetch can return a body that is independent of the request signal.
    const stopped = new Promise<never>((_, reject) => {
      signal.onabort = () => reject(signal.reason);
    });
    let response: Response;
    let text: string;
    try {
      response = await Promise.race([
        doFetch(`${base}${path}`, {
          signal,
          method,
          headers: { 'content-type': ndjson ? 'application/x-ndjson' : 'application/json', ...options.headers },
          body: body === undefined ? undefined : ndjson ? (body as string) : JSON.stringify(body),
        }),
        stopped,
      ]);
      text = await Promise.race([response.text(), stopped]);
    } finally {
      signal.onabort = null;
    }
    let json: Json = {};
    try {
      json = text ? (JSON.parse(text) as Json) : {};
    } catch {
      json = { raw: text };
    }
    if (response.status >= 500) {
      const error = json.error as { root_cause?: { reason?: string }[]; reason?: string } | undefined;
      const reason = error?.root_cause?.[0]?.reason ?? error?.reason ?? '';
      throw new StoreError('unavailable', `OpenSearch ${method} ${path} answered ${response.status}${reason ? `: ${textPrefix(reason, 300)}` : ''}`);
    }
    return { status: response.status, json };
  }

  /** A request whose refusal (4xx) is a failure like any other. */
  async function demand(method: string, path: string, signal?: AbortSignal): Promise<Json> {
    const r = await call(method, path, undefined, false, signal);
    if (r.status >= 400) throw new StoreError('unavailable', `OpenSearch ${method} ${path} answered ${r.status}`);
    return r.json;
  }

  async function search(entity: Entity, body: Json): Promise<Json> {
    const r = await call('POST', `/${index(entity)}/_search`, body);
    if (r.status >= 400) {
      const reason = textPrefix(JSON.stringify((r.json.error as Json | undefined)?.root_cause ?? r.json.error ?? r.json), 300);
      throw new StoreError(r.status === 400 ? 'invalid-query' : 'unavailable', `OpenSearch search failed: ${reason}`);
    }
    // OpenSearch answers 200 with what it found when shards fail or time runs out: that is not the whole result.
    const shards = r.json._shards as { failed?: number } | undefined;
    if (shards?.failed !== 0 || r.json.timed_out === true) throw new StoreError('unavailable', `OpenSearch search failed: incomplete answer from ${index(entity)}`);
    return r.json;
  }

  /** Send one entry per bulk action; a version conflict (a newer write already indexed) and a missing delete target are
   * success. The caller forgets what was sent, so an answer that does not account for every action is a failure. */
  async function bulk(lines: readonly string[], signal?: AbortSignal): Promise<void> {
    const r = await call('POST', '/_bulk', `${lines.join('\n')}\n`, true, signal);
    if (r.status === 413) {
      if (lines.length === 1) throw new BulkError(`OpenSearch bulk failed: 413 for ${lines[0].split('\n', 1)[0]}`, [0]);
      const half = Math.floor(lines.length / 2);
      const failed: number[] = [];
      let message = '';
      for (const [start, end] of [
        [0, half],
        [half, lines.length],
      ]) {
        try {
          await bulk(lines.slice(start, end), signal);
        } catch (error) {
          if (!(error instanceof BulkError)) throw error;
          message ||= error.message;
          for (const i of error.failed) failed.push(start + i);
        }
      }
      if (failed.length) throw new BulkError(message, failed);
      return;
    }
    if (r.status >= 400) throw new StoreError('unavailable', `OpenSearch bulk failed: ${r.status}`);
    const items = r.json.items as { index?: BulkResult; delete?: BulkResult }[] | undefined;
    if (!Array.isArray(items) || items.length !== lines.length) throw new StoreError('unavailable', 'OpenSearch bulk failed: the answer does not account for every document');
    const failed = items.flatMap((item, i) => {
      const status = item.index?.status ?? item.delete?.status;
      return status !== undefined && ((status >= 200 && status < 300) || status === 409 || (item.delete && status === 404)) ? [] : [i];
    });
    if (failed.length) throw new BulkError(`OpenSearch bulk failed: ${textPrefix(JSON.stringify(items[failed[0]]), 300)}`, failed);
  }

  // Key fields aggregate on their keyword copy, so 64-bit values never pass through a JSON number.
  /** Distinct values of a field over the documents a query selects (composite aggregation, paged). */
  async function distinct(entity: Entity, field: string, query: Json): Promise<Scalar[]> {
    const out: Scalar[] = [];
    let after: Json | undefined;
    for (;;) {
      const r = await search(entity, {
        size: 0,
        query,
        aggs: {
          v: {
            composite: {
              size: 1000,
              sources: [{ v: { terms: { field: entitySpec(entity).fields[field]?.type === 'key' ? `${F(field)}.s` : F(field) } } }],
              ...(after ? { after } : {}),
            },
          },
        },
      });
      const agg = (r.aggregations as Json).v as { buckets: { key: { v: Scalar } }[]; after_key?: Json };
      for (const b of agg.buckets) out.push(b.key.v);
      if (out.length > MAX_TERMS) throw new StoreError('unsupported', `a related filter matched more than ${MAX_TERMS} values; narrow the search`);
      if (!agg.after_key || agg.buckets.length === 0) return out;
      after = agg.after_key;
    }
  }

  function text(p: Extract<Predicate, { kind: 'text' }>): Json {
    const any = (make: (field: string) => Json): Json => bool({ should: p.fields.map(make), minimum_should_match: 1 });
    if (p.language !== undefined) {
      if (p.language !== 'english') throw new StoreError('unsupported', `the OpenSearch backend has the english text configuration only, not ${p.language}`);
      if (words(p.query).length === 0) return MATCH_NONE;
      const type = p.mode === 'prefix' ? 'bool_prefix' : 'cross_fields';
      return { multi_match: { query: p.query, fields: p.fields.map((f) => T(f, 'text')), operator: 'and', type } };
    }
    if (p.mode === 'substring') return any((f) => ({ wildcard: { [T(f, 'fold')]: { value: `*${escapeWildcard(normalizeText(p.query))}*` } } }));
    const terms = words(p.query);
    if (terms.length === 0) return MATCH_NONE;
    if (p.mode === 'phonetic' && terms.some((t) => soundex(t) === '')) return MATCH_NONE;
    const per = (t: string): Json => {
      switch (p.mode) {
        case 'match':
          return any((f) => ({ term: { [T(f, 'words')]: t } }));
        case 'prefix':
          return any((f) => ({ prefix: { [T(f, 'words')]: t } }));
        case 'fuzzy':
          return any((f) => ({ fuzzy: { [T(f, 'words')]: { value: t, fuzziness: fuzzyBudget(t), transpositions: false, prefix_length: 0, max_expansions: 10_000 } } }));
        default:
          return any((f) => ({ term: { [T(f, 'soundex')]: soundex(t) } }));
      }
    };
    return bool({ must: terms.map(per) });
  }

  async function compile(entity: Entity, p: Predicate): Promise<Json> {
    switch (p.kind) {
      case 'all':
        return MATCH_ALL;
      case 'and':
        return p.items.length === 0 ? MATCH_ALL : bool({ must: await Promise.all(p.items.map((i) => compile(entity, i))) });
      case 'or':
        return p.items.length === 0 ? MATCH_NONE : bool({ should: await Promise.all(p.items.map((i) => compile(entity, i))), minimum_should_match: 1 });
      case 'not':
        return bool({ must_not: [await compile(entity, p.item)] });
      case 'field': {
        const parts = condition(entity, p.field, p.cond);
        return parts.length === 0 ? MATCH_ALL : bool({ must: parts });
      }
      case 'containsAll':
        return bool({ must: p.values.map((v) => ({ term: { [F(p.field)]: v } })) });
      case 'related': {
        if (p.on.length !== 1) throw new StoreError('unsupported', 'related filters join on one field pair');
        const [[local, remote]] = p.on;
        const values = await distinct(p.entity, remote, await compile(p.entity, p.where));
        return values.length === 0 ? MATCH_NONE : { terms: { [F(local)]: values.map(String) } };
      }
      case 'latest':
        // The primary store maintains the `latest` flag on definition rows, so the
        // latest-version filter is one term, never one clause per group.
        if (!(LATEST_FLAGGED as readonly string[]).includes(entity)) throw new StoreError('unsupported', `${entity} has no latest-version flag`);
        return { term: { [F('latest')]: true } };
      case 'text':
        return text(p);
    }
  }

  function sortClause(sort: readonly SortSpec[], reverse: boolean): Json[] {
    return sort.map((s) => {
      const asc = (s.order === 'ASC') !== reverse;
      return { [F(s.field)]: { order: asc ? 'asc' : 'desc', missing: reverse ? '_first' : '_last', unmapped_type: 'keyword' } };
    });
  }

  /** Documents strictly after (or before) the cursor tuple in the nulls-last order, as range and exists clauses. */
  function keyset(entity: Entity, sort: readonly SortSpec[], values: SortValues, after: boolean): Json {
    const spec = entitySpec(entity);
    const branches: Json[] = [];
    for (let i = 0; i < sort.length; i++) {
      const must: Json[] = [];
      for (let j = 0; j < i; j++) {
        const fs = spec.fields[sort[j].field];
        const v = values[j];
        must.push(v === null ? bool({ must_not: [{ exists: { field: F(sort[j].field) } }] }) : { term: { [F(sort[j].field)]: scalar(fs, v) } });
      }
      const fs = spec.fields[sort[i].field];
      const path = F(sort[i].field);
      const v = values[i];
      const greater = (sort[i].order === 'ASC') === after;
      const range = (x: Scalar): Json => ({ range: { [path]: { [greater ? 'gt' : 'lt']: scalar(fs, x) } } });
      if (after) {
        if (v === null) continue;
        must.push(bool({ should: [range(v), bool({ must_not: [{ exists: { field: path } }] })], minimum_should_match: 1 }));
      } else must.push(v === null ? { exists: { field: path } } : range(v));
      branches.push(bool({ must }));
    }
    return branches.length === 0 ? MATCH_NONE : bool({ should: branches, minimum_should_match: 1 });
  }

  async function body(entity: Entity, query: NormalizedQuery): Promise<Json> {
    const where = await compile(entity, query.where);
    const page = query.page;
    if (page.mode === 'offset') {
      return { query: where, sort: sortClause(query.sort, false), from: page.from, size: page.limit, track_total_hits: query.totalCap + 1 };
    }
    return {
      query: bool({ must: [where], filter: [keyset(entity, query.sort, page.values, page.mode === 'after')] }),
      sort: sortClause(query.sort, page.mode === 'before'),
      size: page.limit,
      track_total_hits: false,
    };
  }

  /**
   * Grouped counts through composite aggregations, paged to the end: every count is exact. A distinct count adds the
   * distinct field as the last composite source (a missing value is its own bucket, not counted) and counts its buckets
   * per group (a cardinality aggregation would be approximate). Key fields group on their keyword copy, so 64-bit values never pass through a JSON number.
   */
  async function aggregate(entity: Entity, spec: AggregateSpec): Promise<AggregateGroup[]> {
    const fields = entitySpec(entity).fields;
    checkAggregate(entity, fields, spec);
    const fieldOf = (f: string) => (fields[f].type === 'key' ? `${F(f)}.s` : F(f));
    const sources: Json[] = spec.groupBy.map((f, i) => ({ [`g${i}`]: { terms: { field: fieldOf(f), missing_bucket: true } } }));
    if (spec.bucket) sources.push({ b: { date_histogram: { field: F(spec.bucket.field), fixed_interval: `${spec.bucket.ms}ms` } } });
    if (spec.distinct) sources.push({ d: { terms: { field: fieldOf(spec.distinct), missing_bucket: true } } });
    const where = await compile(entity, spec.where);
    const query = spec.bucket ? bool({ must: [where], filter: [{ exists: { field: F(spec.bucket.field) } }] }) : where;
    const types = [...spec.groupBy.map((f) => fields[f].type), ...(spec.bucket ? (['date'] as const) : [])];
    const groups = new Map<string, { values: (Scalar | null)[]; count: number; distinct: number; latest: string | null }>();
    const typed = (type: string, v: unknown): Scalar | null => {
      if (v === null || v === undefined) return null;
      if (type === 'int') return Number(v);
      if (type === 'bool') return v === true || v === 1 || v === 'true';
      if (type === 'date') return new Date(Number(v)).toISOString();
      return String(v);
    };
    const subs: Json = spec.latest ? { latest: { max: { field: F(spec.latest) } } } : {};
    if (sources.length === 0) {
      const r = await search(entity, { size: 0, query, track_total_hits: true, aggs: subs });
      const n = ((r.hits as Json).total as { value: number }).value;
      if (n === 0) return [];
      const latest = (r.aggregations as Json | undefined)?.latest as { value_as_string?: string; value: number | null } | undefined;
      return [{ values: [], count: n, ...(spec.latest ? { latest: latest?.value === null || latest === undefined ? null : new Date(latest.value).toISOString() } : {}) }];
    }
    let after: Json | undefined;
    for (;;) {
      const r = await search(entity, {
        size: 0,
        query,
        aggs: { a: { composite: { size: 1000, sources, ...(after ? { after } : {}) }, ...(spec.latest ? { aggs: subs } : {}) } },
      });
      const agg = (r.aggregations as Json).a as { buckets: { key: Record<string, unknown>; doc_count: number; latest?: { value: number | null } }[]; after_key?: Json };
      for (const b of agg.buckets) {
        const values = [...spec.groupBy.map((f, i) => typed(fields[f].type, b.key[`g${i}`])), ...(spec.bucket ? [typed('date', b.key.b)] : [])];
        const id = JSON.stringify(values);
        let g = groups.get(id);
        if (!g) {
          if (groups.size >= spec.limit) throw new StoreError('invalid-query', `more than ${spec.limit} groups`);
          g = { values, count: 0, distinct: 0, latest: null };
          groups.set(id, g);
        }
        g.count += b.doc_count;
        if (spec.distinct && b.key.d !== null && b.key.d !== undefined) g.distinct += 1;
        const latest = b.latest?.value;
        if (latest !== null && latest !== undefined) {
          const iso = new Date(latest).toISOString();
          if (g.latest === null || iso > g.latest) g.latest = iso;
        }
      }
      // A short page is the last one. Asking past the last date_histogram bucket fails inside OpenSearch 2.19 (an
      // "Index 0 out of bounds" server error), so never ask for a page that cannot exist.
      if (!agg.after_key || agg.buckets.length < 1000) break;
      after = agg.after_key;
    }
    return sortGroups(
      [...groups.values()].map((g) => ({ values: g.values, count: g.count, ...(spec.distinct ? { distinct: g.distinct } : {}), ...(spec.latest ? { latest: g.latest } : {}) })),
      types,
    );
  }

  async function count(entity: Entity, query: NormalizedQuery): Promise<number> {
    const r = await search(entity, { size: 0, query: await compile(entity, query.where), track_total_hits: query.totalCap + 1 });
    return ((r.hits as Json).total as { value: number }).value;
  }

  const hitsOf = (r: Json) => ((r.hits as Json).hits as { _source: { row: EntityRow<Entity> }; _score: number | null }[]) ?? [];

  return {
    id: 'opensearch',
    body,
    aggregate,
    async ensure() {
      for (const entity of ENTITY_NAMES) {
        const exists = await call('HEAD', `/${index(entity)}`);
        if (exists.status === 200) {
          const update = await call('PUT', `/${index(entity)}/_mapping`, mappings(entity));
          if (update.status >= 400) throw new StoreError('unavailable', `could not update mapping for ${index(entity)}`);
          continue;
        }
        const r = await call('PUT', `/${index(entity)}`, { settings: { ...SETTINGS, 'index.max_result_window': 10_000 }, mappings: mappings(entity) });
        if (r.status >= 400 && (r.json.error as Json | undefined)?.type !== 'resource_already_exists_exception') {
          throw new StoreError('unavailable', `could not create index ${index(entity)}: ${textPrefix(JSON.stringify(r.json.error ?? r.json), 300)}`);
        }
      }
    },
    async drop() {
      await demand('DELETE', `/${prefix}-*`);
    },
    async upsert(rows, signal) {
      if (rows.length === 0) return;
      const lines: string[] = [];
      for (const { entity, key, row, version } of rows) {
        const versioned = version === undefined ? {} : { version, version_type: 'external' };
        const header = JSON.stringify({ index: { _index: index(entity), _id: key, ...versioned } });
        lines.push(`${header}\n${JSON.stringify(document(entity, row))}`);
      }
      await bulk(lines, signal);
    },
    async remove(refs, signal) {
      if (refs.length === 0) return;
      await bulk(
        refs.map(([entity, key, version]) =>
          JSON.stringify({ delete: { _index: index(entity), _id: key, ...(version === undefined ? {} : { version, version_type: 'external' }) } }),
        ),
        signal,
      );
    },
    async refresh(signal) {
      const result = await demand('POST', `/${prefix}-*/_refresh`, signal);
      const shards = result?._shards as { successful: number; failed: number } | undefined;
      // The total also counts replicas that have no node, so it says nothing about a failure.
      if (!shards || !(shards.successful > 0) || shards.failed !== 0) {
        throw new StoreError('unavailable', 'OpenSearch refresh failed: a shard failed or none answered');
      }
    },
    async search<E extends Entity>(entity: E, query: NormalizedQuery): Promise<BackendPage<E>> {
      const [result, n] = await Promise.all([search(entity, await body(entity, query)), query.page.mode === 'offset' ? Promise.resolve(-1) : count(entity, query)]);
      const total = n >= 0 ? n : ((result.hits as Json).total as { value: number }).value;
      const rows = hitsOf(result).map((h) => h._source.row as EntityRow<E>);
      if (query.page.mode === 'before') rows.reverse();
      return { rows, total: Math.min(total, query.totalCap), capped: total > query.totalCap };
    },
    async get<E extends Entity>(entity: E, key: string) {
      const r = await call('GET', `/${index(entity)}/_doc/${encodeURIComponent(key)}`);
      if (r.status === 404 && r.json.found === false) return undefined;
      if (r.status >= 400) throw new StoreError('unavailable', `OpenSearch could not read a document of ${index(entity)}: ${r.status}`);
      return (r.json._source as { row: EntityRow<E> } | undefined)?.row;
    },
    async rank<E extends Entity>(entity: E, query: RankedTextQuery): Promise<RankedHit<E>[]> {
      const predicate = compileTextPredicate(entity, query) as Extract<Predicate, { kind: 'text' }>;
      const filter: Json[] = [text(predicate)];
      if (query.tenantIds) filter.push({ terms: { [F('tenantId')]: [...query.tenantIds] } });
      const limit = query.limit ?? 10;
      const from = query.from ?? 0;
      const r = await search(entity, {
        query: bool({ filter, should: [{ multi_match: { query: query.query, fields: predicate.fields.map((f) => T(f, 'text')), type: 'most_fields' } }] }),
        sort: [{ _score: { order: 'desc' } }, { [F(entitySpec(entity).key)]: { order: 'asc' } }],
        from,
        size: limit,
      });
      const key = entitySpec(entity).key;
      return hitsOf(r)
        .map((h) => ({ row: h._source.row as EntityRow<E>, score: h._score ?? 0 }))
        .sort((a, b) => b.score - a.score || compareKeys(String((a.row as Record<string, unknown>)[key]), String((b.row as Record<string, unknown>)[key])));
    },
  };
}
