// The store surface units U11, U12 and U15 build on (plan contract C6).
import type { EngineOptions, Json } from '@moabualruz/rice-flow-bpmn-runtime';
import type { CamundaSearchBody, CamundaSearchResult, CompileOptions } from './camunda.js';
import type { CorrelationTable } from './correlation.js';
import type { Entity, EntityRow } from './entities.js';
import type { JobTable } from './jobs.js';
import type { Key, KeyBlock } from './keys.js';
import type { AggregateGroup, AggregateSpec, BackendPage, NormalizedQuery, TextQuery } from './query.js';
import type { ApplyContext, ApplyResult, ProjectionRecord, RowWrite } from './records.js';

export type SearchQuery = CamundaSearchBody;
export type SearchPage = CamundaSearchResult;

/** Limit and from must be non-negative safe integers. They default to 10 and 0 respectively. */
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

export interface StoredDecision {
  readonly decisionEvaluationKey: Key;
  readonly decisionDefinitionKey: Key;
  readonly decisionDefinitionVersion: number;
  readonly output: Json;
  readonly failure?: string;
}

export interface PlannedConditionalStart {
  readonly definitionKey: Key;
  readonly processDefinitionVersion: number;
  readonly irSha256: string;
  readonly bpmnProcessId: string;
  readonly startEvent: string;
  readonly options?: EngineOptions;
  readonly keyBlock: KeyBlock;
}

export interface SharedClock {
  readonly pinnedAtMs: number | null;
  readonly revision: number;
}

export interface ProjectionStore {
  /** Commit the first answer and its history together. Retries read the same answer. */
  decision(key: Key): Promise<StoredDecision | undefined>;
  commitDecision(answer: StoredDecision, rows: readonly EntityRow<'decisionInstance'>[]): Promise<StoredDecision>;
  /** Hold an active definition until the first instance row replaces its reservation, for at most `START_RESERVATION_MS`. A retry of a start that already runs changes nothing. */
  reserveStart(definitionKey: Key, instanceKey: Key, intent?: 'timer'): Promise<void>;
  reservedDefinition(instanceKey: Key): Promise<Key | undefined>;
  /** Check primary rows and reservations under the definition lock. Completion only finishes an existing drain. */
  drainDefinition(key: Key, onlyIfDraining?: boolean): Promise<void>;
  readClock(): Promise<SharedClock>;
  setClock(pinnedAtMs: number | null): Promise<SharedClock>;
  /** One instance's engine records with their batch context; idempotent on (processInstanceKey, sequence), atomic. */
  apply(records: readonly ProjectionRecord[], context: ApplyContext): Promise<ApplyResult>;
  /** Rows no workflow projects (definitions, forms, deployments, decision instances); idempotent by key, atomic. A
   * second key for an existing (definition id, tenant, version) is refused (`conflict`); the `latest` flag of definitions
   * is maintained here. */
  write(rows: readonly RowWrite[]): Promise<void>;
  /** Camunda `/v2` search: filter, sort, from/limit or after/before paging. */
  search(entity: Entity, query: SearchQuery, options?: CompileOptions): Promise<SearchPage>;
  /** A normalized query straight to the search backend (rice-flow native surfaces). */
  query<E extends Entity>(entity: E, query: NormalizedQuery): Promise<BackendPage<E>>;
  /** Grouped counts (statistics endpoints), served by the search backend. */
  aggregate(entity: Entity, spec: AggregateSpec): Promise<AggregateGroup[]>;
  /** Relevance ranked text search (rice-flow native; not a Camunda endpoint). Equal scores use ascending entity key order before paging. */
  rank<E extends Entity>(entity: E, query: RankedTextQuery): Promise<RankedHit<E>[]>;
  get<E extends Entity>(entity: E, key: string): Promise<EntityRow<E> | undefined>;
  /** The highest version of a versioned definition, read from the primary store (never a lagging search index). */
  latestVersion<E extends 'processDefinition' | 'decisionDefinition' | 'decisionRequirements' | 'form' | 'resource'>(
    entity: E,
    id: string,
    tenantId: string,
    activeOnly?: boolean,
  ): Promise<EntityRow<E> | undefined>;
  /** Changes to a process definition queue its starts in the same transaction. A short lease serializes
   * reconciliation across servers without holding a database transaction over schedule calls. */
  pendingStarts(): Promise<{ bpmnProcessId: string; tenantId: string }[]>;
  claimStarts(bpmnProcessId: string, tenantId: string): Promise<string | undefined>;
  /** Remember possible schedule ids before creating them. Only a successful finish can discard retired ids. */
  renewStarts(bpmnProcessId: string, tenantId: string, owner: string, timers?: readonly string[]): Promise<readonly string[]>;
  finishStarts(bpmnProcessId: string, tenantId: string, owner: string, installed?: readonly string[]): Promise<boolean>;
  /** A fresh key block; with `operationId`, the same block for every call with that id (a retried activity). */
  allocateKeys(count: number, operationId?: string): Promise<KeyBlock>;
  /** Read the plan on an allocated evaluation block. The first proposal wins, including an empty list. */
  conditionalPlan(operationId: string, proposal?: readonly PlannedConditionalStart[]): Promise<readonly PlannedConditionalStart[] | undefined>;
  /** Delete every row of a completed or terminated process instance; refuses active, suspended or pending keyed release (`invalid-state`), idempotent when absent. */
  deleteProcessInstance(processInstanceKey: Key): Promise<boolean>;
  /** Delete every decisionInstance row for a decision evaluation key; returns deleted row count. */
  deleteDecisionInstance(decisionEvaluationKey: Key): Promise<number>;
  /** Delete a decision requirements together with every decision definition that belongs to it, read from the primary store; returns deleted decision definition count, idempotent when absent. */
  deleteDecisionRequirements(decisionRequirementsKey: Key): Promise<number>;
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

export const START_LEASE_MS = 30_000;
/** How long a start that never wrote its first row can hold back the removal of its definition. Longer than any outage a queued start should survive. */
export const START_RESERVATION_MS = 7 * 86_400_000;
export const DEFAULT_DELIVERY_LEASE_MS = 30_000;
export const DEFAULT_START_KEY_BLOCK = 1000;
export const DEFAULT_CLAIM_POLL_MS = 100;
