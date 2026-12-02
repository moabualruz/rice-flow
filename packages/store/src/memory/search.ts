// The in-memory search backend: the reference implementation of the normalized query semantics in `query.ts`.

import { compileTextPredicate } from '../camunda.js';
import { type Entity, type EntityRow, entitySpec } from '../entities.js';
import { StoreError } from '../errors.js';
import { compareKeys } from '../keys.js';
import type { AggregateGroup, AggregateSpec, BackendPage, NormalizedQuery, Predicate, Scalar, SearchBackend, SortSpec, SortValues, TextMode } from '../query.js';
import { parseInstant } from '../rows.js';
import { bucketStart, checkAggregate, compareForSort, conditionMatches, sortGroups, textMatcher, words } from '../semantics.js';
import type { RankedHit, RankedTextQuery } from '../store.js';

export type Tables = Map<Entity, Map<string, EntityRow<Entity>>>;

export function createTables(): Tables {
  return new Map();
}

export function table(tables: Tables, entity: Entity): Map<string, EntityRow<Entity>> {
  let t = tables.get(entity);
  if (!t) {
    t = new Map();
    tables.set(entity, t);
  }
  return t;
}

type Row = Record<string, unknown>;

function sameValue(a: unknown, b: unknown): boolean {
  return a !== null && a !== undefined && b !== null && b !== undefined && String(a) === String(b);
}

function evaluate(tables: Tables, entity: Entity, row: Row, p: Predicate): boolean {
  switch (p.kind) {
    case 'all':
      return true;
    case 'and':
      return p.items.every((item) => evaluate(tables, entity, row, item));
    case 'or':
      return p.items.some((item) => evaluate(tables, entity, row, item));
    case 'not':
      return !evaluate(tables, entity, row, p.item);
    case 'field':
      return conditionMatches(entitySpec(entity).fields[p.field], row[p.field], p.cond);
    case 'containsAll': {
      const items = Array.isArray(row[p.field]) ? (row[p.field] as string[]) : [];
      return p.values.every((v) => items.includes(v));
    }
    case 'related': {
      for (const other of table(tables, p.entity).values()) {
        const o = other as Row;
        if (p.on.every(([local, remote]) => sameValue(row[local], o[remote])) && evaluate(tables, p.entity, o, p.where)) return true;
      }
      return false;
    }
    case 'latest': {
      const version = row[p.version] as number;
      for (const other of table(tables, entity).values()) {
        const o = other as Row;
        if (p.group.every((g) => o[g] === row[g]) && (o[p.version] as number) > version) return false;
      }
      return true;
    }
    case 'text':
      if (p.language !== undefined) throw new StoreError('unsupported', 'the memory store supports the simple text configuration only');
      return textMatcher(p.query, p.mode)(p.fields.map((f) => row[f]).filter((v): v is string => typeof v === 'string'));
  }
}

function sortValues(row: Row, sort: readonly SortSpec[]): SortValues {
  return sort.map((s) => (row[s.field] ?? null) as SortValues[number]);
}

function compareTuples(entity: Entity, sort: readonly SortSpec[], a: SortValues, b: SortValues): number {
  const spec = entitySpec(entity);
  for (let i = 0; i < sort.length; i++) {
    const c = compareForSort(spec.fields[sort[i].field].type, a[i], b[i], sort[i].order);
    if (c !== 0) return c;
  }
  return 0;
}

export function createMemorySearch(tables: Tables): SearchBackend & { rank<E extends Entity>(entity: E, query: RankedTextQuery): Promise<RankedHit<E>[]> } {
  return {
    id: 'memory',
    async search<E extends Entity>(entity: E, query: NormalizedQuery): Promise<BackendPage<E>> {
      const matching = [...table(tables, entity).values()].filter((row) => evaluate(tables, entity, row as Row, query.where)) as Row[];
      const keyed = matching.map((row) => ({ row, values: sortValues(row, query.sort) }));
      keyed.sort((x, y) => compareTuples(entity, query.sort, x.values, y.values));
      let rows: Row[];
      const page = query.page;
      if (page.mode === 'offset') rows = keyed.slice(page.from, page.from + page.limit).map((x) => x.row);
      else if (page.mode === 'after')
        rows = keyed
          .filter((x) => compareTuples(entity, query.sort, x.values, page.values) > 0)
          .slice(0, page.limit)
          .map((x) => x.row);
      else {
        const before = keyed.filter((x) => compareTuples(entity, query.sort, x.values, page.values) < 0);
        rows = (page.limit === 0 ? [] : before.slice(-page.limit)).map((x) => x.row);
      }
      return { rows: rows as unknown as EntityRow<E>[], total: Math.min(matching.length, query.totalCap), capped: matching.length > query.totalCap };
    },
    async aggregate(entity: Entity, spec: AggregateSpec): Promise<AggregateGroup[]> {
      const fields = entitySpec(entity).fields;
      checkAggregate(entity, fields, spec);
      const groups = new Map<string, { values: (Scalar | null)[]; count: number; seen: Set<string>; latest: string | null }>();
      for (const r of table(tables, entity).values()) {
        const row = r as Row;
        if (!evaluate(tables, entity, row, spec.where)) continue;
        const values = spec.groupBy.map((f) => (row[f] ?? null) as Scalar | null);
        if (spec.bucket) {
          const at = row[spec.bucket.field];
          if (typeof at !== 'string') continue;
          values.push(bucketStart(at, spec.bucket.ms));
        }
        const id = JSON.stringify(values);
        let g = groups.get(id);
        if (!g) {
          if (groups.size >= spec.limit) throw new StoreError('invalid-query', `more than ${spec.limit} groups`);
          g = { values, count: 0, seen: new Set(), latest: null };
          groups.set(id, g);
        }
        g.count++;
        if (spec.distinct && row[spec.distinct] !== null && row[spec.distinct] !== undefined) g.seen.add(String(row[spec.distinct]));
        const at = spec.latest ? row[spec.latest] : undefined;
        if (typeof at === 'string' && (g.latest === null || parseInstant(at) > parseInstant(g.latest))) g.latest = at;
      }
      const types = [...spec.groupBy.map((f) => fields[f].type), ...(spec.bucket ? (['date'] as const) : [])];
      return sortGroups(
        [...groups.values()].map((g) => ({
          values: g.values,
          count: g.count,
          ...(spec.distinct ? { distinct: g.seen.size } : {}),
          ...(spec.latest ? { latest: g.latest } : {}),
        })),
        types,
      );
    },
    async get<E extends Entity>(entity: E, key: string): Promise<EntityRow<E> | undefined> {
      return table(tables, entity).get(key) as EntityRow<E> | undefined;
    },
    async rank<E extends Entity>(entity: E, query: RankedTextQuery): Promise<RankedHit<E>[]> {
      const predicate = compileTextPredicate(entity, query) as Extract<Predicate, { kind: 'text' }>;
      const terms = words(query.query);
      const spec = entitySpec(entity);
      const hits: { row: Row; score: number }[] = [];
      for (const row of table(tables, entity).values()) {
        const r = row as Row;
        if (query.tenantIds && !query.tenantIds.includes(String(r.tenantId))) continue;
        if (!evaluate(tables, entity, r, predicate)) continue;
        hits.push({
          row: r,
          score: score(
            predicate.mode,
            terms,
            predicate.fields.map((f) => r[f]).filter((v): v is string => typeof v === 'string'),
          ),
        });
      }
      hits.sort((a, b) => b.score - a.score || compareKeys(String(a.row[spec.key]), String(b.row[spec.key])));
      const from = query.from ?? 0;
      return hits.slice(from, from + (query.limit ?? 10)).map((h) => ({ row: h.row as unknown as EntityRow<E>, score: h.score }));
    },
  };
}

/** Term frequency over the matched fields: the reference relevance, comparable within one result. */
function score(mode: TextMode, terms: readonly string[], values: readonly string[]): number {
  const ws = values.flatMap(words);
  if (ws.length === 0) return 0;
  let hits = 0;
  for (const t of terms) for (const w of ws) if (mode === 'prefix' ? w.startsWith(t) : w === t) hits++;
  return hits / ws.length;
}
