// The normalized query every search backend implements. The Camunda compiler (`camunda.ts`) produces it from a `/v2`
// search body; backends never see Camunda JSON. Semantics, which the shared contract suite pins for every backend:
//
// - `field` conditions are conjunctive. A missing or null value never satisfies eq, in, like or a range, and always
//   satisfies neq and notIn. `exists` is true when the value is not null (a list: not empty).
// - On a `list` field a condition matches elements: eq, in, like and ranges need some element to match; neq and notIn
//   need no element to match.
// - `like` uses `*` (any run) and `?` (one character); a backslash escapes either. Matching is case sensitive.
// - Strings compare by Unicode code point, numeric keys and ints as integers, dates as instants cut to milliseconds, false before true.
// - Sorting puts null values last in both directions. Every sort ends with the entity key ascending as tie breaker.
// - `related` is an exists test against another entity joined on field pairs.
// - `latest` keeps rows whose version field is the maximum within their group.
// - `text` is the rice-flow text search (not a Camunda filter); see `TextMode`.
import type { Entity, EntityRow } from './entities.js';

export type Scalar = string | number | boolean;

export interface Condition {
  readonly eq?: Scalar;
  readonly neq?: Scalar;
  readonly exists?: boolean;
  readonly in?: readonly Scalar[];
  readonly notIn?: readonly Scalar[];
  readonly like?: string;
  readonly gt?: Scalar;
  readonly gte?: Scalar;
  readonly lt?: Scalar;
  readonly lte?: Scalar;
}

/** Text search modes, each backed by a PostgreSQL extension and an OpenSearch analyzer:
 * - `match`: every query word occurs as a word, case and accent insensitive (tsvector with unaccent; OpenSearch match AND).
 * - `prefix`: every query word is a prefix of some word (tsquery `:*`; OpenSearch match_bool_prefix).
 * - `substring`: the query occurs inside the value, case and accent insensitive (pg_trgm index, OpenSearch wildcard).
 *   A substring that is empty after normalization matches nothing.
 * - `fuzzy`: some word is within the trigram similarity threshold of each query word (pg_trgm; OpenSearch fuzzy).
 * - `phonetic`: some word sounds like each query word by Soundex (fuzzystrmatch; a precomputed code in OpenSearch). */
export type TextMode = 'match' | 'prefix' | 'substring' | 'fuzzy' | 'phonetic';

export interface TextQuery {
  readonly query: string;
  readonly mode?: TextMode;
  /** Restrict to these text fields; default every text field of the entity. */
  readonly fields?: readonly string[];
  /** match and prefix only: a text search configuration with stemming (PostgreSQL: the store's configured language;
   * OpenSearch: `english`). Default `simple`. The memory reference supports `simple` only. */
  readonly language?: string;
}

export type Predicate =
  | { readonly kind: 'all' }
  | { readonly kind: 'and'; readonly items: readonly Predicate[] }
  | { readonly kind: 'or'; readonly items: readonly Predicate[] }
  | { readonly kind: 'not'; readonly item: Predicate }
  | { readonly kind: 'field'; readonly field: string; readonly cond: Condition }
  | { readonly kind: 'containsAll'; readonly field: string; readonly values: readonly string[] }
  | { readonly kind: 'related'; readonly entity: Entity; readonly on: readonly (readonly [local: string, remote: string])[]; readonly where: Predicate }
  | { readonly kind: 'latest'; readonly group: readonly string[]; readonly version: string }
  | { readonly kind: 'text'; readonly query: string; readonly mode: TextMode; readonly fields: readonly string[]; readonly language?: string };

export interface SortSpec {
  readonly field: string;
  readonly order: 'ASC' | 'DESC';
}

/** Sort values of one row, in sort order including the key tie breaker. */
export type SortValues = readonly (Scalar | null)[];

export type PageSpec =
  | { readonly mode: 'offset'; readonly from: number; readonly limit: number }
  | { readonly mode: 'after'; readonly values: SortValues; readonly limit: number }
  | { readonly mode: 'before'; readonly values: SortValues; readonly limit: number };

export interface NormalizedQuery {
  readonly where: Predicate;
  /** Always ends with the entity key ascending. */
  readonly sort: readonly SortSpec[];
  readonly page: PageSpec;
  /** totalItems is reported up to this cap; above it the result says `capped`. */
  readonly totalCap: number;
}

export interface BackendPage<E extends Entity> {
  /** Rows in sort order. For `before`, the `limit` rows immediately preceding the cursor, still in sort order. */
  readonly rows: readonly EntityRow<E>[];
  /** Matching rows ignoring the page, at most `totalCap`. */
  readonly total: number;
  /** True when more than `totalCap` rows match. */
  readonly capped: boolean;
}

/** A pluggable search backend. PostgreSQL is the default; OpenSearch and memory pass the same contract suite. */
export interface SearchBackend {
  readonly id: string;
  search<E extends Entity>(entity: E, query: NormalizedQuery): Promise<BackendPage<E>>;
  aggregate(entity: Entity, spec: AggregateSpec): Promise<AggregateGroup[]>;
  get<E extends Entity>(entity: E, key: string): Promise<EntityRow<E> | undefined>;
}

export const ALL: Predicate = { kind: 'all' };

/** A search backend kept outside the primary store (OpenSearch): the primary feeds it rows through its outbox. */
export interface ExternalSearchBackend extends SearchBackend {
  /** Create indices and mappings when missing. */
  ensure(): Promise<void>;
  /** Index rows. A `version` (external versioning) makes an older write lose to a newer one already indexed. */
  upsert(rows: readonly { readonly entity: Entity; readonly key: string; readonly row: EntityRow<Entity>; readonly version?: number }[], signal?: AbortSignal): Promise<void>;
  remove(refs: readonly (readonly [entity: Entity, key: string, version?: number])[], signal?: AbortSignal): Promise<void>;
  /** Make every indexed change visible to search. */
  refresh(signal?: AbortSignal): Promise<void>;
  rank<E extends Entity>(entity: E, query: import('./store.js').RankedTextQuery): Promise<import('./store.js').RankedHit<E>[]>;
}

/**
 * A grouped count: rows matching `where`, grouped by `groupBy` (and a time bucket), with an exact distinct count and a
 * latest date per group when asked. Groups come back sorted by their values (the field orders of `query.ts`; the time
 * bucket ascending), at most `limit` of them; more groups than that is an error, never a silent cut.
 */
export interface AggregateSpec {
  readonly where: Predicate;
  readonly groupBy: readonly string[];
  /** Count distinct non-null values of this field per group. */
  readonly distinct?: string;
  /** Group a date field into fixed windows of `ms` milliseconds; the window start (ISO) is the last group value. */
  readonly bucket?: { readonly field: string; readonly ms: number };
  /** The latest instant per group. Date group values and latest use UTC with three fractional digits. */
  readonly latest?: string;
  readonly limit: number;
}

export interface AggregateGroup {
  readonly values: readonly (Scalar | null)[];
  readonly count: number;
  readonly distinct?: number;
  readonly latest?: string | null;
}
