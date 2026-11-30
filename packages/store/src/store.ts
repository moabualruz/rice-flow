// The store surface units U11, U12 and U15 build on (plan contract C6).
import type { CamundaSearchBody, CamundaSearchResult, CompileOptions } from './camunda.js';
import type { CorrelationTable } from './correlation.js';
import type { Entity, EntityRow } from './entities.js';
import type { JobTable } from './jobs.js';
import type { KeyBlock } from './keys.js';
import type { BackendPage, NormalizedQuery, TextQuery } from './query.js';
import type { ApplyContext, ApplyResult, ProjectionRecord, RowWrite } from './records.js';

export type SearchQuery = CamundaSearchBody;
export type SearchPage = CamundaSearchResult;

export interface RankedTextQuery extends TextQuery {
  readonly limit?: number;
  readonly from?: number;
  readonly tenantIds?: readonly string[];
}

export interface RankedHit<E extends Entity> {
  readonly row: EntityRow<E>;
  /** Backend relevance score: comparable within one result only. */
  readonly score: number;
}

export interface ProjectionStore {
  /** One instance's engine records with their batch context; idempotent on (processInstanceKey, sequence), atomic. */
  apply(records: readonly ProjectionRecord[], context: ApplyContext): Promise<ApplyResult>;
  /** Rows no workflow projects (definitions, forms, deployments, decision instances); idempotent by key, atomic. */
  write(rows: readonly RowWrite[]): Promise<void>;
  /** Camunda `/v2` search: filter, sort, from/limit or after/before paging. */
  search(entity: Entity, query: SearchQuery, options?: CompileOptions): Promise<SearchPage>;
  /** A normalized query straight to the search backend (rice-flow native surfaces). */
  query<E extends Entity>(entity: E, query: NormalizedQuery): Promise<BackendPage<E>>;
  /** Relevance ranked text search (rice-flow native; not a Camunda endpoint). */
  rank<E extends Entity>(entity: E, query: RankedTextQuery): Promise<RankedHit<E>[]>;
  get<E extends Entity>(entity: E, key: string): Promise<EntityRow<E> | undefined>;
  allocateKeys(count: number): Promise<KeyBlock>;
}

export interface RiceFlowStore {
  readonly projections: ProjectionStore;
  readonly jobs: JobTable;
  readonly correlation: CorrelationTable;
  close(): Promise<void>;
}

export interface StoreOptions {
  /** Milliseconds since the epoch; every time-dependent rule reads it (leases, back-off, time to live). */
  readonly clock?: () => number;
  /** Lease of an unacknowledged message delivery. Default 30000. */
  readonly deliveryLeaseMs?: number;
  /** Keys allocated for an instance a message start creates. Default 1000. */
  readonly startKeyBlockSize?: number;
  /** Poll interval of a waiting job claim. Default 100. */
  readonly claimPollMs?: number;
}

export const DEFAULT_DELIVERY_LEASE_MS = 30_000;
export const DEFAULT_START_KEY_BLOCK = 1000;
export const DEFAULT_CLAIM_POLL_MS = 100;
