// The in-memory store: every operation runs synchronously between awaits, so each is atomic. For tests and single
// process development; it passes the same contract suite as PostgreSQL.
import { randomUUID } from 'node:crypto';
import { compileCamundaQuery, formatCamundaPage } from '../camunda.js';
import { checkVersionClash, LATEST_FLAGGED, planApply, planRowWrites, reusedRequirements, VERSIONED, versionGroup } from '../core/apply.js';
import {
  checkMessage,
  checkStart,
  checkSubscription,
  checkSubscriptionMigration,
  correlatedRow,
  isAlive,
  isInterrupting,
  messageRow,
  migrateSubscription,
  primaryDelivery,
  publicationOutcome,
  replayPublication,
  sameSubscription,
  selectInstanceTargets,
  selectStarts,
  startSearchRow,
  subscriptionSearchRow,
} from '../core/correlation.js';
import { cancelJob, checkClaimArgs, checkJobMigration, claimJob, eventKindOf, isClaimable, jobEvent, migrateJob, newJobRow, reinsertJob, transitionJob } from '../core/jobs.js';
import { project, rowsNeeded } from '../core/project.js';
import { resourceSearch } from '../core/resource-search.js';
import type {
  CorrelationTable,
  Delivery,
  DeliveryTarget,
  MessageInput,
  MessageRow,
  PublishResult,
  SignalTargets,
  StartSubscription,
  Subscription,
  SweepResult,
} from '../correlation.js';
import { ENTITY_NAMES, type Entity, type EntityRow } from '../entities.js';
import { StoreError } from '../errors.js';
import type { JobInsert, JobOutcome, JobRow, JobTable, PendingOutcome } from '../jobs.js';
import { assertKey, assertKeyCount, compareKeys, FIRST_KEY, type Key, type KeyBlock, makeBlock } from '../keys.js';
import type { ApplyContext, ProjectionRecord, RowWrite } from '../records.js';
import { rowKey, validateRow } from '../rows.js';
import {
  DEFAULT_CLAIM_POLL_MS,
  DEFAULT_DELIVERY_LEASE_MS,
  DEFAULT_START_KEY_BLOCK,
  type PlannedConditionalStart,
  type ProjectionStore,
  type RiceFlowStore,
  type SharedClock,
  START_LEASE_MS,
  START_RESERVATION_MS,
  type StoredDecision,
  type StoreOptions,
} from '../store.js';
import { createMemorySearch, createTables, table } from './search.js';

export { createMemorySearch, createTables } from './search.js';

interface DeliveryState {
  delivery: Delivery;
  state: 'pending' | 'acked' | 'rejected';
  leaseUntil: number;
  /** Process id this delivery correlated the message to. */
  bpmnProcessId: string;
  /** The active-start key this delivery created, released on reject. */
  activeStart?: string;
}

type SubStatus = 'open' | 'reserved' | 'closed';

interface SubState {
  sub: Subscription;
  status: SubStatus;
  drained?: MessageRow;
}

interface MessageState {
  row: MessageRow;
  correlated: Set<string>;
}

const activeKey = (tenantId: string, bpmnProcessId: string, correlationKey: string) => JSON.stringify([tenantId, bpmnProcessId, correlationKey]);

export interface MemoryStore extends RiceFlowStore {
  /** Put rows straight into the tables, bypassing projection: test fixtures for search. */
  seedRows(rows: readonly { readonly entity: Entity; readonly row: unknown }[]): Promise<void>;
}

export function createMemoryStore(options: StoreOptions = {}): MemoryStore {
  const clock = options.clock ?? Date.now;
  const leaseMs = options.deliveryLeaseMs ?? DEFAULT_DELIVERY_LEASE_MS;
  const startBlock = options.startKeyBlockSize ?? DEFAULT_START_KEY_BLOCK;
  const pollMs = options.claimPollMs ?? DEFAULT_CLAIM_POLL_MS;
  const tables = createTables();
  const search = createMemorySearch(tables);
  const marks = new Map<string, number>();
  /** Idempotent operations of retried callers: key blocks and published message keys by operation id. */
  const operations = new Map<string, unknown>();
  let nextKey = FIRST_KEY;
  let closed = false;

  const live = () => {
    if (closed) throw new StoreError('unavailable', 'the store is closed');
  };
  const allocate = (count: number): KeyBlock => {
    assertKeyCount(count);
    const start = nextKey;
    nextKey += BigInt(count);
    return makeBlock(start, count);
  };
  const put = <E extends Entity>(entity: E, key: string, row: EntityRow<E>) => table(tables, entity).set(key, row as EntityRow<Entity>);

  const registrations = new Map<string, { bpmnProcessId: string; tenantId: string; dirty: boolean; owner?: string; until: number; timers?: readonly string[] }>();
  function queueStarts(bpmnProcessId: string, tenantId: string) {
    const key = JSON.stringify([tenantId, bpmnProcessId]);
    registrations.set(key, { bpmnProcessId, tenantId, until: 0, ...registrations.get(key), dirty: true });
  }
  function renewStarts(bpmnProcessId: string, tenantId: string, owner: string) {
    const item = registrations.get(JSON.stringify([tenantId, bpmnProcessId]));
    if (item?.owner !== owner || item.dirty || item.until <= clock()) throw new StoreError('conflict', 'start registration superseded');
    item.until = clock() + START_LEASE_MS;
    return item;
  }
  const reservations = new Map<string, { readonly definitionKey: string; readonly at: number }>();
  let sharedClock: SharedClock = { pinnedAtMs: null, revision: 0 };
  function latestVersion(entity: Entity, id: string, tenantId: string, activeOnly = false) {
    live();
    const idField = VERSIONED[entity] as string;
    let best: Record<string, unknown> | undefined;
    for (const r of table(tables, entity).values()) {
      const row = r as Record<string, unknown>;
      if ((!activeOnly || row.state === 'ACTIVE') && row[idField] === id && row.tenantId === tenantId && (!best || Number(row.version) > Number(best.version))) best = row;
    }
    return best;
  }

  const projections: ProjectionStore = {
    async readClock() {
      live();
      return { ...sharedClock };
    },
    async setClock(pinnedAtMs) {
      live();
      sharedClock = { pinnedAtMs, revision: sharedClock.revision + 1 };
      return { ...sharedClock };
    },
    async decision(key) {
      live();
      return structuredClone(operations.get(`decision:${key}`) as StoredDecision | undefined);
    },
    async commitDecision(answer, rows) {
      live();
      const key = `decision:${answer.decisionEvaluationKey}`;
      const prior = operations.get(key) as StoredDecision | undefined;
      if (prior) return structuredClone(prior);
      const snapshot = structuredClone(answer);
      const planned = planRowWrites(rows.map((row) => ({ entity: 'decisionInstance', row })));
      for (const [i, { key }] of planned.entries()) put('decisionInstance', key, rows[i]);
      operations.set(key, snapshot);
      return answer;
    },
    async reservedDefinition(instanceKey) {
      live();
      return reservations.get(instanceKey)?.definitionKey;
    },
    async reserveStart(definitionKey, instanceKey, intent) {
      live();
      const instance = table(tables, 'processInstance').get(instanceKey) as EntityRow<'processInstance'> | undefined;
      const prior = reservations.get(instanceKey)?.definitionKey ?? instance?.processDefinitionKey;
      if (prior === definitionKey) return;
      if (prior) throw new StoreError('conflict', 'instance already reserved');
      const definition = table(tables, 'processDefinition').get(definitionKey) as EntityRow<'processDefinition'> | undefined;
      if (!definition) throw new StoreError('not-found', 'process definition not found');
      if (definition.state !== 'ACTIVE') throw new StoreError('invalid-state', 'process definition is not active');
      if (intent === 'timer') {
        const latest = latestVersion('processDefinition', definition.processDefinitionId, definition.tenantId, true);
        if (latest?.processDefinitionKey !== definitionKey) throw new StoreError('invalid-state', 'timer definition is no longer the latest active version');
      }
      reservations.set(instanceKey, { definitionKey, at: clock() });
    },
    async drainDefinition(key, onlyIfDraining) {
      live();
      const row = table(tables, 'processDefinition').get(key) as EntityRow<'processDefinition'> | undefined;
      if (!row || (onlyIfDraining && row.state !== 'DRAINING')) return;
      const busy =
        [...reservations.values()].some((held) => held.definitionKey === key && held.at > clock() - START_RESERVATION_MS) ||
        [...table(tables, 'processInstance').values()].some((item) => {
          const instance = item as EntityRow<'processInstance'>;
          return instance.processDefinitionKey === key && (instance.state === 'ACTIVE' || instance.state === 'SUSPENDED');
        });
      if (busy && row.state === 'DRAINING') return;
      return projections.write([busy ? { entity: 'processDefinition', row: { ...row, state: 'DRAINING' } } : { entity: 'processDefinition', key, delete: true }]);
    },
    async apply(records: readonly ProjectionRecord[], context: ApplyContext) {
      live();
      const plan = planApply(records, (pik) => marks.get(pik));
      if (plan.processInstanceKey === null || plan.records.length === 0) return { applied: 0, skipped: plan.skipped, ignored: 0, unknown: 0 };
      const loaded = new Map(rowsNeeded(plan.records, context).map(([entity, key]) => [`${entity}\u0000${key}`, table(tables, entity).get(key)]));
      const projection = project(plan.records, context, (entity, key) => loaded.get(`${entity}\u0000${key}`));
      for (const { entity, key, row } of projection.rows) {
        put(entity, key, row);
        if (entity === 'processInstance') reservations.delete(key);
      }
      for (const key of projection.canceledJobs) {
        const job = jobsTable().get(key);
        if (job) jobsTable().set(key, cancelJob(job, clock()));
        else canceledJobs.add(key);
      }
      if (plan.mark !== null) marks.set(plan.processInstanceKey, plan.mark);
      return { applied: plan.records.length, skipped: plan.skipped, ignored: projection.ignored, unknown: projection.unknown };
    },
    async write(rows: readonly RowWrite[]) {
      live();
      const planned = planRowWrites(rows);
      for (const key of reusedRequirements(planned)) {
        if (!table(tables, 'decisionRequirements').has(key)) throw new StoreError('conflict', 'decision requirements no longer exist');
      }
      for (const { write, key } of planned) {
        if (!('delete' in write))
          checkVersionClash(write.entity, key, write.row as Record<string, unknown>, table(tables, write.entity).values() as Iterable<Record<string, unknown>>);
      }
      const groups = new Set<string>();
      for (const { write, key } of planned) {
        const t = table(tables, write.entity);
        const before = t.get(key) as Record<string, unknown> | undefined;
        if ('delete' in write) t.delete(key);
        else put(write.entity, key, write.row as EntityRow<Entity>);
        for (const row of [before, 'delete' in write ? undefined : (write.row as Record<string, unknown>)]) {
          const g = row && LATEST_FLAGGED.includes(write.entity) ? versionGroup(write.entity, row) : undefined;
          if (g) groups.add(g);
        }
      }
      for (const g of groups) {
        const [entity, id, tenantId] = JSON.parse(g) as [Entity, string, string];
        if (entity === 'processDefinition') queueStarts(id, tenantId);
        const idField = VERSIONED[entity] as string;
        const members = [...table(tables, entity).entries()].filter(
          ([, r]) => (r as Record<string, unknown>)[idField] === id && (r as Record<string, unknown>).tenantId === tenantId,
        );
        const top = Math.max(...members.map(([, r]) => Number((r as Record<string, unknown>).version)));
        for (const [k, r] of members) table(tables, entity).set(k, { ...r, latest: Number((r as Record<string, unknown>).version) === top } as EntityRow<Entity>);
      }
    },
    async pendingStarts() {
      live();
      return [...registrations.values()].filter((r) => (r.dirty || r.owner) && r.until <= clock()).map(({ bpmnProcessId, tenantId }) => ({ bpmnProcessId, tenantId }));
    },
    async claimStarts(bpmnProcessId, tenantId) {
      live();
      const key = JSON.stringify([tenantId, bpmnProcessId]);
      if ((registrations.get(key)?.until ?? 0) > clock()) return undefined;
      const owner = randomUUID();
      registrations.set(key, { bpmnProcessId, tenantId, owner, dirty: false, until: clock() + START_LEASE_MS, timers: registrations.get(key)?.timers });
      return owner;
    },
    async renewStarts(bpmnProcessId, tenantId, owner, timers = []) {
      live();
      const item = renewStarts(bpmnProcessId, tenantId, owner);
      item.timers = [...new Set([...(item.timers ?? []), ...timers])];
      return item.timers;
    },
    async finishStarts(bpmnProcessId, tenantId, owner, installed) {
      live();
      const key = JSON.stringify([tenantId, bpmnProcessId]);
      const item = registrations.get(key);
      if (item?.owner === owner) {
        item.owner = undefined;
        item.until = 0;
        if (installed && !item.dirty) {
          item.timers = installed;
          return true;
        }
      }
      queueStarts(bpmnProcessId, tenantId);
      return false;
    },
    async latestVersion(entity, id, tenantId, activeOnly) {
      return latestVersion(entity, id, tenantId, activeOnly) as EntityRow<typeof entity> | undefined;
    },
    async search(entity, query, compileOptions) {
      live();
      const compiled = compileCamundaQuery(entity, query, compileOptions);
      const normalized = entity === 'resource' ? await resourceSearch(projections, compiled, compileOptions?.tenantIds) : compiled;
      return formatCamundaPage(entity, normalized, await search.search(entity, normalized));
    },
    async query(entity, query) {
      live();
      return search.search(entity, query);
    },
    async aggregate(entity, spec) {
      live();
      return search.aggregate(entity, spec);
    },
    async rank(entity, query) {
      live();
      return search.rank(entity, query);
    },
    async get(entity, key) {
      live();
      return search.get(entity, key);
    },
    async allocateKeys(count, operationId) {
      live();
      if (operationId === undefined) return allocate(count);
      const claimed = operations.get(`keys:${operationId}`) as KeyBlock | undefined;
      if (claimed) return { start: claimed.start, end: claimed.end };
      const block = allocate(count);
      operations.set(`keys:${operationId}`, block);
      return block;
    },
    async conditionalPlan(operationId, proposal) {
      live();
      const id = `keys:${operationId}`;
      const block = operations.get(id) as (KeyBlock & { plan?: readonly PlannedConditionalStart[] }) | undefined;
      if (!proposal || block?.plan) return structuredClone(block?.plan);
      if (!block) throw new StoreError('not-found', 'Missing conditional evaluation key');
      operations.set(id, { ...block, plan: structuredClone(proposal) });
      return proposal;
    },
    async deleteProcessInstance(processInstanceKey) {
      live();
      assertKey(processInstanceKey, 'processInstanceKey');
      const pi = table(tables, 'processInstance').get(processInstanceKey) as Record<string, unknown> | undefined;
      if (pi?.state === 'ACTIVE' || pi?.state === 'SUSPENDED') throw new StoreError('invalid-state', `process instance ${processInstanceKey} is still active`);
      if (activeByInstance.has(processInstanceKey)) throw new StoreError('invalid-state', 'keyed start release is pending');
      let deleted = pi !== undefined;
      const deletedJobKeys = new Set<string>();
      for (const entity of ENTITY_NAMES) {
        if (entity === 'jobEvent' || entity === 'batchOperationItem') continue;
        const t = table(tables, entity);
        for (const [k, row] of [...t.entries()]) {
          const r = row as Record<string, unknown>;
          if (r.processInstanceKey === processInstanceKey || (entity === 'processInstance' && k === processInstanceKey)) {
            if (entity === 'decisionInstance') operations.delete(`decision:${r.decisionEvaluationKey}`);
            if (entity === 'job') deletedJobKeys.add(k);
            t.delete(k);
            deleted = true;
          }
        }
      }
      if (deletedJobKeys.size > 0) {
        const eventTable = table(tables, 'jobEvent');
        for (const [k, row] of [...eventTable.entries()]) {
          if (deletedJobKeys.has(String((row as Record<string, unknown>).jobKey))) eventTable.delete(k);
        }
        for (const [id, p] of [...pending.entries()]) {
          if (deletedJobKeys.has(p.jobKey)) pending.delete(id);
        }
      }
      const deletedSubIds = new Set<string>();
      for (const [id, s] of [...subs.entries()]) {
        if (s.sub.processInstanceKey === processInstanceKey) {
          deletedSubIds.add(id);
          subs.delete(id);
        }
      }
      for (const [id, d] of [...deliveries.entries()]) {
        const target = d.delivery.target;
        if ((target.kind === 'instance' && deletedSubIds.has(target.subscription.id)) || (target.kind === 'start' && target.keys.start === processInstanceKey)) {
          deliveries.delete(id);
        }
      }
      // The high-water mark stays: replayed records of a deleted instance must keep being skipped, so the
      // marker lives as long as the schema. One entry per deleted instance.
      return deleted;
    },
    async deleteDecisionInstance(decisionEvaluationKey) {
      live();
      assertKey(decisionEvaluationKey, 'decisionEvaluationKey');
      operations.delete(`decision:${decisionEvaluationKey}`);
      const t = table(tables, 'decisionInstance');
      let count = 0;
      for (const [k, row] of [...t.entries()]) {
        if ((row as Record<string, unknown>).decisionEvaluationKey === decisionEvaluationKey) {
          t.delete(k);
          count++;
        }
      }
      return count;
    },
    async deleteDecisionRequirements(decisionRequirementsKey) {
      live();
      assertKey(decisionRequirementsKey, 'decisionRequirementsKey');
      const decisions = table(tables, 'decisionDefinition');
      let count = 0;
      const groups = new Set<string>();
      for (const [k, row] of [...decisions.entries()]) {
        const r = row as Record<string, unknown>;
        if (r.decisionRequirementsKey !== decisionRequirementsKey) continue;
        decisions.delete(k);
        count++;
        const g = versionGroup('decisionDefinition', r);
        if (g) groups.add(g);
      }
      table(tables, 'decisionRequirements').delete(decisionRequirementsKey);
      for (const g of groups) {
        const [entity, id, tenantId] = JSON.parse(g) as [Entity, string, string];
        const idField = VERSIONED[entity] as string;
        const members = [...table(tables, entity).entries()].filter(
          ([, r]) => (r as Record<string, unknown>)[idField] === id && (r as Record<string, unknown>).tenantId === tenantId,
        );
        if (members.length === 0) continue;
        const top = Math.max(...members.map(([, r]) => Number((r as Record<string, unknown>).version)));
        for (const [k, r] of members) decisions.set(k, { ...r, latest: Number((r as Record<string, unknown>).version) === top } as EntityRow<Entity>);
      }
      return count;
    },
  };

  // Jobs.
  const canceledJobs = new Set<Key>();
  const jobsTable = () => table(tables, 'job') as Map<string, JobRow>;
  const recordEvent = (event: Record<string, unknown>) => put('jobEvent', String(event.eventKey), event as EntityRow<'jobEvent'>);
  const pending = new Map<string, { outcomeId: Key; jobKey: Key; outcome: JobOutcome }>();
  const waiters = new Set<() => void>();
  const wake = () => {
    for (const w of [...waiters]) w();
  };

  const tryClaim = (type: string, worker: string, max: number, lease: number, tenantIds?: readonly string[], withLease = false): JobRow[] => {
    const now = clock();
    const candidates = [...jobsTable().values()]
      .filter((row) => row.type === type && isClaimable(row, now, withLease) && (!tenantIds || tenantIds.includes(row.tenantId)))
      .sort((a, b) => b.priority - a.priority || compareKeys(a.jobKey, b.jobKey))
      .slice(0, max);
    const at = clock();
    return candidates.map((row) => {
      const claimed = claimJob(row, worker, lease, at, randomUUID(), withLease);
      jobsTable().set(row.jobKey, claimed);
      return claimed;
    });
  };

  const jobs: JobTable = {
    async insert(input: JobInsert) {
      live();
      const now = clock();
      const existing = jobsTable().get(input?.jobKey);
      const registered = existing ? reinsertJob(existing, input, now) : newJobRow(input, now);
      const row = canceledJobs.delete(registered.jobKey) ? cancelJob(registered, now) : registered;
      jobsTable().set(row.jobKey, row);
      if (!existing) recordEvent(jobEvent('CREATED', allocate(1).start, row, '', now));
      wake();
      return row;
    },
    async claim(type, worker, max, lease, waitMs, claimOptions) {
      live();
      checkClaimArgs(type, worker, max, lease, waitMs);
      const deadline = Date.now() + waitMs;
      const signal = claimOptions?.signal;
      for (;;) {
        if (signal?.aborted) return [];
        const got = tryClaim(type, worker, max, lease, claimOptions?.tenantIds, claimOptions?.withLease === true);
        const remaining = deadline - Date.now();
        if (got.length > 0 || remaining <= 0 || closed) return got;
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            waiters.delete(done);
            signal?.removeEventListener('abort', done);
            resolve();
          };
          const timer = setTimeout(done, Math.min(remaining, pollMs));
          waiters.add(done);
          signal?.addEventListener('abort', done);
        });
      }
    },
    async resolve(jobKey: Key, outcome: JobOutcome) {
      live();
      assertKey(jobKey, 'jobKey');
      const now = clock();
      const before = jobsTable().get(jobKey);
      const t = transitionJob(before, outcome, now);
      jobsTable().set(jobKey, t.row);
      const kind = eventKindOf(outcome);
      if (kind && before) {
        const error =
          outcome.kind === 'error'
            ? { code: outcome.errorCode, message: outcome.errorMessage ?? null }
            : outcome.kind === 'fail'
              ? { message: outcome.errorMessage ?? null }
              : undefined;
        recordEvent(jobEvent(kind, allocate(1).start, t.row, before.worker, now, error));
      }
      if (t.report) {
        const outcomeId = allocate(1).start;
        pending.set(outcomeId, { outcomeId, jobKey, outcome });
      }
      if (outcome.kind === 'fail' || outcome.kind === 'updateRetries' || outcome.kind === 'update' || outcome.kind === 'release') wake();
      return t.row;
    },
    async migrate(update) {
      live();
      checkJobMigration(update);
      const now = clock();
      const updated = migrateJob(jobsTable().get(update.jobKey), update, now);
      if (!updated) return undefined;
      jobsTable().set(update.jobKey, updated);
      return updated;
    },
    async get(jobKey) {
      live();
      return jobsTable().get(jobKey);
    },
    async pendingOutcomes(limit) {
      live();
      const seen = new Set<string>();
      const out: PendingOutcome[] = [];
      for (const p of [...pending.values()].sort((a, b) => compareKeys(a.outcomeId, b.outcomeId))) {
        if (seen.has(p.jobKey)) continue;
        seen.add(p.jobKey);
        const job = jobsTable().get(p.jobKey) as JobRow;
        if (!job.taskToken) continue;
        out.push({ ...p, taskToken: job.taskToken, job });
        if (out.length >= limit) break;
      }
      return out;
    },
    async acknowledgeOutcome(outcomeId, handedToken) {
      live();
      const p = pending.get(outcomeId);
      if (!p) return;
      pending.delete(outcomeId);
      const job = jobsTable().get(p.jobKey);
      if (job && job.taskToken === handedToken) jobsTable().set(p.jobKey, { ...job, taskToken: null });
    },
    async releaseToken(jobKey, token) {
      live();
      const job = jobsTable().get(jobKey);
      if (job && job.taskToken === token) jobsTable().set(jobKey, { ...job, taskToken: null });
    },
  };

  // Correlation.
  const messages = new Map<string, MessageState>();
  const subs = new Map<string, SubState>();
  const starts = new Map<string, StartSubscription[]>();
  const active = new Map<string, string>();
  const activeByInstance = new Map<string, string>();
  const deliveries = new Map<string, DeliveryState>();
  const subRows = () => table(tables, 'messageSubscription');
  const recordCorrelation = (message: MessageRow, target: DeliveryTarget, now: number) => {
    const id = allocate(1).start;
    put('correlatedMessageSubscription', id, correlatedRow(id, message, target, now) as EntityRow<'correlatedMessageSubscription'>);
  };

  const openSubscriptions = (tenantId: string, name: string, correlationKey: string) =>
    [...subs.values()]
      .filter((s) => s.status === 'open' && s.sub.kind === 'message' && s.sub.tenantId === tenantId && s.sub.name === name && (s.sub.correlationKey ?? '') === correlationKey)
      .map((s) => s.sub);
  const messageStarts = (tenantId: string, name: string) => [...starts.values()].flat().filter((s) => s.kind === 'message' && s.tenantId === tenantId && s.name === name);
  const activeProcesses = (tenantId: string, correlationKey: string) => {
    const out = new Set<string>();
    if (correlationKey === '') return out;
    for (const key of active.keys()) {
      const [t, p, c] = JSON.parse(key) as string[];
      if (t === tenantId && c === correlationKey) out.add(p);
    }
    return out;
  };
  const hasPending = (messageKey: string) => [...deliveries.values()].some((d) => d.state === 'pending' && d.delivery.message.messageKey === messageKey);
  const cleanup = (messageKey: string, now: number) => {
    const m = messages.get(messageKey);
    if (m && !isAlive(m.row, now) && !hasPending(messageKey)) messages.delete(messageKey);
  };
  const setSubState = (sub: Subscription, state: string, now: number) => {
    if (sub.kind === 'message') subRows().set(sub.id, subscriptionSearchRow(sub, state, now) as EntityRow<Entity>);
  };

  const deliver = (m: MessageState, target: DeliveryTarget, now: number, activeStart?: string): Delivery => {
    const deliveryId = allocate(1).start;
    const delivery: Delivery = { deliveryId, message: m.row, target };
    const bpmnProcessId = target.kind === 'instance' ? target.subscription.bpmnProcessId : target.start.bpmnProcessId;
    m.correlated.add(bpmnProcessId);
    if (target.kind === 'instance') (subs.get(target.subscription.id) as SubState).status = 'reserved';
    deliveries.set(deliveryId, { delivery, state: 'pending', leaseUntil: now + leaseMs, bpmnProcessId, activeStart });
    return delivery;
  };
  const startDelivery = (m: MessageState, start: StartSubscription, now: number): Delivery => {
    const keys = allocate(startBlock);
    let key: string | undefined;
    if (m.row.correlationKey !== '') {
      key = activeKey(start.tenantId, start.bpmnProcessId, m.row.correlationKey);
      active.set(key, keys.start);
      activeByInstance.set(keys.start, key);
    }
    return deliver(m, { kind: 'start', start, keys }, now, key);
  };
  /** Deliver a new message to every eligible target: one open subscription per process, then starts. */
  const route = (input: MessageInput, now: number): { m: MessageState; out: Delivery[] } => {
    const m: MessageState = { row: messageRow(input, allocate(1).start, now), correlated: new Set() };
    const out: Delivery[] = [];
    for (const sub of selectInstanceTargets(openSubscriptions(input.tenantId, input.name, input.correlationKey), m.correlated)) {
      out.push(deliver(m, { kind: 'instance', subscription: sub }, now));
    }
    for (const start of selectStarts(messageStarts(input.tenantId, input.name), m.correlated, input.correlationKey, activeProcesses(input.tenantId, input.correlationKey))) {
      out.push(startDelivery(m, start, now));
    }
    return { m, out };
  };
  /** The oldest live buffered message a subscription may take. */
  const nextBuffered = (sub: Subscription, now: number) =>
    [...messages.values()]
      .filter(
        (m) =>
          m.row.tenantId === sub.tenantId &&
          m.row.name === sub.name &&
          m.row.correlationKey === (sub.correlationKey ?? '') &&
          isAlive(m.row, now) &&
          !m.correlated.has(sub.bpmnProcessId),
      )
      .sort((a, b) => compareKeys(a.row.messageKey, b.row.messageKey))[0];

  const correlation: CorrelationTable = {
    async publish(input) {
      live();
      checkMessage(input);
      const now = clock();
      const id = input.operationId === undefined ? undefined : `publish:${input.operationId}`;
      if (id && operations.has(id)) return replayPublication(operations.get(id), input);
      function finish(messageKey: Key, duplicate: boolean, deliveries: Delivery[] = []): PublishResult {
        const outcome = publicationOutcome(input, messageKey, duplicate);
        if (id) operations.set(id, outcome);
        return { ...outcome, deliveries };
      }
      if (input.messageId !== undefined) {
        for (const m of messages.values()) {
          const r = m.row;
          if (r.messageId === input.messageId && r.tenantId === input.tenantId && r.name === input.name && r.correlationKey === input.correlationKey && isAlive(r, now)) {
            return finish(r.messageKey, true);
          }
        }
      }
      const { m, out } = route(input, now);
      if (input.timeToLiveMs > 0 || out.length > 0) messages.set(m.row.messageKey, m);
      return finish(m.row.messageKey, false, out);
    },
    async correlate(input) {
      live();
      checkMessage({ ...input, timeToLiveMs: 0 }, false);
      const now = clock();
      const { m, out } = route({ ...input, timeToLiveMs: 0 }, now);
      if (out.length === 0) return undefined;
      messages.set(m.row.messageKey, m);
      return { messageKey: m.row.messageKey, deliveries: out, primary: primaryDelivery(out) };
    },
    async subscribe(sub) {
      live();
      checkSubscription(sub);
      const existing = subs.get(sub.id);
      if (existing) {
        if (!sameSubscription(existing.sub, sub)) throw new StoreError('conflict', `subscription ${sub.id} exists with different content`);
        return existing.drained;
      }
      const now = clock();
      const state: SubState = { sub, status: 'open' };
      subs.set(sub.id, state);
      if (sub.kind === 'message') {
        const m = nextBuffered(sub, now);
        if (m) {
          if (!isInterrupting(sub)) {
            setSubState(sub, 'CREATED', now);
            return deliver(m, { kind: 'instance', subscription: sub }, now);
          }
          m.correlated.add(sub.bpmnProcessId);
          state.drained = m.row;
          recordCorrelation(m.row, { kind: 'instance', subscription: sub }, now);
          state.status = 'closed';
        }
        setSubState(sub, state.drained ? 'CORRELATED' : 'CREATED', now);
      }
      return state.drained;
    },
    async unsubscribe(id) {
      live();
      assertKey(id, 'subscription id');
      const s = subs.get(id);
      if (!s || s.status === 'closed') return;
      s.status = 'closed';
      setSubState(s.sub, 'DELETED', clock());
    },
    async migrate(update) {
      live();
      checkSubscriptionMigration(update);
      const s = subs.get(update.id);
      if (!s || s.status === 'closed') return undefined;
      const updated = migrateSubscription(s.sub, update);
      s.sub = updated;
      if (updated.kind === 'message') {
        const current = subRows().get(updated.id) as EntityRow<'messageSubscription'> | undefined;
        setSubState(updated, current?.messageSubscriptionState ?? 'CREATED', clock());
      }
      return updated;
    },
    async acknowledge(deliveryId) {
      live();
      const d = deliveries.get(deliveryId);
      if (!d) throw new StoreError('not-found', `delivery ${deliveryId} not found`);
      if (d.state !== 'pending') return undefined;
      d.state = 'acked';
      const now = clock();
      recordCorrelation(d.delivery.message, d.delivery.target, now);
      let next: Delivery | undefined;
      if (d.delivery.target.kind === 'instance') {
        const s = subs.get(d.delivery.target.subscription.id);
        if (s && s.status === 'reserved') {
          setSubState(s.sub, 'CORRELATED', now);
          if (isInterrupting(s.sub)) s.status = 'closed';
          else {
            s.status = 'open';
            const m = nextBuffered(s.sub, now);
            if (m) next = deliver(m, { kind: 'instance', subscription: s.sub }, now);
          }
        }
      }
      cleanup(d.delivery.message.messageKey, now);
      return next;
    },
    async reject(deliveryId) {
      live();
      const d = deliveries.get(deliveryId);
      if (!d) throw new StoreError('not-found', `delivery ${deliveryId} not found`);
      if (d.state !== 'pending') return undefined;
      d.state = 'rejected';
      const now = clock();
      const m = messages.get(d.delivery.message.messageKey);
      m?.correlated.delete(d.bpmnProcessId);
      let next: Delivery | undefined;
      if (d.delivery.target.kind === 'start') {
        if (d.activeStart) {
          const pik = active.get(d.activeStart);
          active.delete(d.activeStart);
          if (pik) activeByInstance.delete(pik);
        }
      } else {
        const rejected = d.delivery.target.subscription;
        const s = subs.get(rejected.id);
        if (s && s.status !== 'closed') {
          s.status = 'closed';
          setSubState(s.sub, 'DELETED', now);
        }
        if (m) {
          const others = openSubscriptions(rejected.tenantId, rejected.name, rejected.correlationKey ?? '').filter((o) => o.bpmnProcessId === rejected.bpmnProcessId);
          const [target] = selectInstanceTargets(others, m.correlated);
          if (target) next = deliver(m, { kind: 'instance', subscription: target }, now);
        }
      }
      cleanup(d.delivery.message.messageKey, now);
      return next;
    },
    async replaceStartSubscriptions(bpmnProcessId, tenantId, list, owner) {
      if (owner) renewStarts(bpmnProcessId, tenantId, owner);
      live();
      for (const s of list) checkStart(s, bpmnProcessId, tenantId);
      const now = clock();
      const key = JSON.stringify([tenantId, bpmnProcessId]);
      for (const old of starts.get(key) ?? []) if (old.kind === 'message') subRows().set(old.subscriptionKey, startSearchRow(old, 'DELETED', now) as EntityRow<Entity>);
      starts.set(key, [...list]);
      for (const s of list) if (s.kind === 'message') subRows().set(s.subscriptionKey, startSearchRow(s, 'CREATED', now) as EntityRow<Entity>);
    },
    async signalTargets(name, tenantId, signalKey) {
      live();
      const id = `signal:${signalKey}`;
      if (signalKey !== undefined && operations.has(id)) return structuredClone(operations.get(id) as SignalTargets);
      const targets = {
        subscriptions: [...subs.values()]
          .filter((s) => s.status !== 'closed' && s.sub.kind === 'signal' && s.sub.name === name && s.sub.tenantId === tenantId)
          .map((s) => s.sub)
          .sort((a, b) => compareKeys(a.id, b.id)),
        starts: [...starts.values()].flat().filter((s) => s.kind === 'signal' && s.name === name && s.tenantId === tenantId),
      };
      if (signalKey !== undefined) operations.set(id, structuredClone(targets));
      return targets;
    },
    async releaseStart(processInstanceKey) {
      live();
      assertKey(processInstanceKey, 'processInstanceKey');
      const key = activeByInstance.get(processInstanceKey);
      if (!key) return undefined;
      activeByInstance.delete(processInstanceKey);
      active.delete(key);
      const [tenantId, bpmnProcessId, correlationKey] = JSON.parse(key) as string[];
      const now = clock();
      const start = (starts.get(JSON.stringify([tenantId, bpmnProcessId])) ?? []).filter((s) => s.kind === 'message');
      const waiting = [...messages.values()]
        .filter(
          (m) =>
            m.row.tenantId === tenantId &&
            m.row.correlationKey === correlationKey &&
            isAlive(m.row, now) &&
            !m.correlated.has(bpmnProcessId) &&
            start.some((s) => s.name === m.row.name),
        )
        .sort((a, b) => compareKeys(a.row.messageKey, b.row.messageKey));
      if (waiting.length === 0) return undefined;
      const m = waiting[0];
      const s = start.find((x) => x.name === m.row.name) as StartSubscription;
      return startDelivery(m, s, now);
    },
    async sweep(): Promise<SweepResult> {
      live();
      const now = clock();
      const redeliveries: Delivery[] = [];
      for (const d of deliveries.values()) {
        if (d.state === 'pending' && d.leaseUntil <= now) {
          d.leaseUntil = now + leaseMs;
          redeliveries.push(d.delivery);
        }
      }
      let expiredMessages = 0;
      for (const [key, m] of [...messages]) {
        if (!isAlive(m.row, now) && !hasPending(key)) {
          messages.delete(key);
          if (m.row.timeToLiveMs > 0) expiredMessages++;
        }
      }
      for (const [id, d] of [...deliveries]) if (d.state !== 'pending') deliveries.delete(id);
      return { expiredMessages, redeliveries };
    },
  };

  return {
    projections,
    jobs,
    correlation,
    async seedRows(rows) {
      for (const { entity, row } of rows) put(entity, rowKey(entity, validateRow(entity, row)), validateRow(entity, row));
    },
    async close() {
      closed = true;
      wake();
    },
  };
}
