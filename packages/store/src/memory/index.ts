// The in-memory store: every operation runs synchronously between awaits, so each is atomic. For tests and single
// process development; it passes the same contract suite as PostgreSQL.
import { compileCamundaQuery, formatCamundaPage } from '../camunda.js';
import { planApply } from '../core/apply.js';
import {
  checkMessage,
  checkStart,
  checkSubscription,
  isAlive,
  messageRow,
  sameSubscription,
  selectInstanceTargets,
  selectStarts,
  startSearchRow,
  subscriptionSearchRow,
} from '../core/correlation.js';
import { checkClaimArgs, claimJob, isClaimable, newJobRow, reinsertJob, transitionJob } from '../core/jobs.js';
import type { CorrelationTable, Delivery, DeliveryTarget, MessageRow, PublishResult, StartSubscription, Subscription, SweepResult } from '../correlation.js';
import type { Entity, EntityRow } from '../entities.js';
import { StoreError } from '../errors.js';
import type { JobInsert, JobOutcome, JobRow, JobTable, PendingOutcome } from '../jobs.js';
import { assertKey, assertKeyCount, compareKeys, FIRST_KEY, type Key, type KeyBlock } from '../keys.js';
import type { ProjectionRecord } from '../records.js';
import { DEFAULT_CLAIM_POLL_MS, DEFAULT_DELIVERY_LEASE_MS, DEFAULT_START_KEY_BLOCK, type ProjectionStore, type RiceFlowStore, type StoreOptions } from '../store.js';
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

interface SubState {
  sub: Subscription;
  open: boolean;
  drained?: MessageRow;
}

interface MessageState {
  row: MessageRow;
  correlated: Set<string>;
}

const activeKey = (tenantId: string, bpmnProcessId: string, correlationKey: string) => JSON.stringify([tenantId, bpmnProcessId, correlationKey]);

export function createMemoryStore(options: StoreOptions = {}): RiceFlowStore {
  const clock = options.clock ?? Date.now;
  const leaseMs = options.deliveryLeaseMs ?? DEFAULT_DELIVERY_LEASE_MS;
  const startBlock = options.startKeyBlockSize ?? DEFAULT_START_KEY_BLOCK;
  const pollMs = options.claimPollMs ?? DEFAULT_CLAIM_POLL_MS;
  const tables = createTables();
  const search = createMemorySearch(tables);
  const marks = new Map<string, number>();
  let nextKey = FIRST_KEY;
  let closed = false;

  const live = () => {
    if (closed) throw new StoreError('unavailable', 'the store is closed');
  };
  const allocate = (count: number): KeyBlock => {
    assertKeyCount(count);
    const start = nextKey;
    nextKey += BigInt(count);
    return { start: String(start), count };
  };
  const put = <E extends Entity>(entity: E, key: string, row: EntityRow<E>) => table(tables, entity).set(key, row as EntityRow<Entity>);

  const projections: ProjectionStore = {
    async apply(records: readonly ProjectionRecord[]) {
      live();
      const plan = planApply(records, marks);
      for (const { record, key } of plan.writes) {
        if (record.op === 'upsert') put(record.entity, key, record.row);
        else table(tables, record.entity).delete(key);
      }
      for (const [pik, seq] of plan.marks) marks.set(pik, seq);
      return { applied: plan.writes.length, skipped: plan.skipped };
    },
    async search(entity, query, compileOptions) {
      live();
      const normalized = compileCamundaQuery(entity, query, compileOptions);
      return formatCamundaPage(entity, normalized, await search.search(entity, normalized));
    },
    async query(entity, query) {
      live();
      return search.search(entity, query);
    },
    async rank(entity, query) {
      live();
      return search.rank(entity, query);
    },
    async get(entity, key) {
      live();
      return search.get(entity, key);
    },
    async allocateKeys(count) {
      live();
      return allocate(count);
    },
  };

  // Jobs.
  const jobsTable = () => table(tables, 'job') as Map<string, JobRow>;
  const pending = new Map<string, PendingOutcome>();
  const waiters = new Set<() => void>();
  const wake = () => {
    for (const w of [...waiters]) w();
  };

  const tryClaim = (type: string, worker: string, max: number, lease: number, tenantIds?: readonly string[]): JobRow[] => {
    const now = clock();
    const candidates = [...jobsTable().values()]
      .filter((row) => row.type === type && isClaimable(row, now) && (!tenantIds || tenantIds.includes(row.tenantId)))
      .sort((a, b) => b.priority - a.priority || compareKeys(a.jobKey, b.jobKey))
      .slice(0, max);
    return candidates.map((row) => {
      const claimed = claimJob(row, worker, lease, now);
      jobsTable().set(row.jobKey, claimed);
      return claimed;
    });
  };

  const jobs: JobTable = {
    async insert(input: JobInsert) {
      live();
      const now = clock();
      const existing = jobsTable().get(input?.jobKey);
      const row = existing ? reinsertJob(existing, input, now) : newJobRow(input, now);
      jobsTable().set(row.jobKey, row);
      wake();
      return row;
    },
    async claim(type, worker, max, lease, waitMs, claimOptions) {
      live();
      checkClaimArgs(type, worker, max, lease, waitMs);
      const deadline = Date.now() + waitMs;
      for (;;) {
        const got = tryClaim(type, worker, max, lease, claimOptions?.tenantIds);
        const remaining = deadline - Date.now();
        if (got.length > 0 || remaining <= 0 || closed) return got;
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            waiters.delete(done);
            resolve();
          };
          const timer = setTimeout(done, Math.min(remaining, pollMs));
          waiters.add(done);
        });
      }
    },
    async resolve(jobKey: Key, outcome: JobOutcome) {
      live();
      assertKey(jobKey, 'jobKey');
      const t = transitionJob(jobsTable().get(jobKey), outcome, clock());
      jobsTable().set(jobKey, t.row);
      if (t.report) pending.set(jobKey, { jobKey, taskToken: t.row.taskToken ?? null, outcome, job: t.row });
      if (outcome.kind === 'fail' || outcome.kind === 'updateRetries') wake();
      return t.row;
    },
    async get(jobKey) {
      live();
      return jobsTable().get(jobKey);
    },
    async pendingOutcomes(limit) {
      live();
      return [...pending.values()].sort((a, b) => compareKeys(a.jobKey, b.jobKey)).slice(0, limit);
    },
    async acknowledgeOutcome(jobKey) {
      live();
      pending.delete(jobKey);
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

  const openSubscriptions = (tenantId: string, name: string, correlationKey: string) =>
    [...subs.values()]
      .filter((s) => s.open && s.sub.kind === 'message' && s.sub.tenantId === tenantId && s.sub.name === name && (s.sub.correlationKey ?? '') === correlationKey)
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

  const correlation: CorrelationTable = {
    async publish(input) {
      live();
      checkMessage(input);
      const now = clock();
      if (input.messageId !== undefined) {
        for (const m of messages.values()) {
          const r = m.row;
          if (r.messageId === input.messageId && r.tenantId === input.tenantId && r.name === input.name && r.correlationKey === input.correlationKey && isAlive(r, now)) {
            return { messageKey: r.messageKey, duplicate: true, deliveries: [], buffered: true } satisfies PublishResult;
          }
        }
      }
      const m: MessageState = { row: messageRow(input, allocate(1).start, now), correlated: new Set() };
      const out: Delivery[] = [];
      for (const sub of selectInstanceTargets(openSubscriptions(input.tenantId, input.name, input.correlationKey), m.correlated)) {
        out.push(deliver(m, { kind: 'instance', subscription: sub }, now));
      }
      for (const start of selectStarts(messageStarts(input.tenantId, input.name), m.correlated, input.correlationKey, activeProcesses(input.tenantId, input.correlationKey))) {
        out.push(startDelivery(m, start, now));
      }
      if (input.timeToLiveMs > 0 || out.length > 0) messages.set(m.row.messageKey, m);
      return { messageKey: m.row.messageKey, duplicate: false, deliveries: out, buffered: input.timeToLiveMs > 0 };
    },
    async correlate(input) {
      live();
      checkMessage({ ...input, timeToLiveMs: 0 }, false);
      const now = clock();
      const subsOpen = openSubscriptions(input.tenantId, input.name, input.correlationKey).sort((a, b) => compareKeys(a.id, b.id));
      const startsOk = selectStarts(messageStarts(input.tenantId, input.name), new Set(), input.correlationKey, activeProcesses(input.tenantId, input.correlationKey));
      if (subsOpen.length === 0 && startsOk.length === 0) return undefined;
      const m: MessageState = { row: messageRow({ ...input, timeToLiveMs: 0 }, allocate(1).start, now), correlated: new Set() };
      messages.set(m.row.messageKey, m);
      return subsOpen.length > 0 ? deliver(m, { kind: 'instance', subscription: subsOpen[0] }, now) : startDelivery(m, startsOk[0], now);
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
      const state: SubState = { sub, open: true };
      subs.set(sub.id, state);
      if (sub.kind === 'message') {
        const ck = sub.correlationKey ?? '';
        const candidates = [...messages.values()]
          .filter((m) => m.row.tenantId === sub.tenantId && m.row.name === sub.name && m.row.correlationKey === ck && isAlive(m.row, now) && !m.correlated.has(sub.bpmnProcessId))
          .sort((a, b) => compareKeys(a.row.messageKey, b.row.messageKey));
        if (candidates.length > 0) {
          candidates[0].correlated.add(sub.bpmnProcessId);
          state.drained = candidates[0].row;
        }
        setSubState(sub, state.drained ? 'CORRELATED' : 'CREATED', now);
      }
      return state.drained;
    },
    async unsubscribe(id) {
      live();
      assertKey(id, 'subscription id');
      const s = subs.get(id);
      if (!s?.open) return;
      s.open = false;
      setSubState(s.sub, 'DELETED', clock());
    },
    async acknowledge(deliveryId) {
      live();
      const d = deliveries.get(deliveryId);
      if (!d) throw new StoreError('not-found', `delivery ${deliveryId} not found`);
      if (d.state !== 'pending') return;
      d.state = 'acked';
      const now = clock();
      if (d.delivery.target.kind === 'instance') {
        const s = subs.get(d.delivery.target.subscription.id);
        if (s?.open) setSubState(s.sub, 'CORRELATED', now);
      }
      cleanup(d.delivery.message.messageKey, now);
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
        if (s?.open) {
          s.open = false;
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
    async replaceStartSubscriptions(bpmnProcessId, tenantId, list) {
      live();
      for (const s of list) checkStart(s, bpmnProcessId, tenantId);
      const now = clock();
      const key = JSON.stringify([tenantId, bpmnProcessId]);
      for (const old of starts.get(key) ?? []) if (old.kind === 'message') subRows().set(old.subscriptionKey, startSearchRow(old, 'DELETED', now) as EntityRow<Entity>);
      starts.set(key, [...list]);
      for (const s of list) if (s.kind === 'message') subRows().set(s.subscriptionKey, startSearchRow(s, 'CREATED', now) as EntityRow<Entity>);
    },
    async signalTargets(name, tenantId) {
      live();
      return {
        subscriptions: [...subs.values()]
          .filter((s) => s.open && s.sub.kind === 'signal' && s.sub.name === name && s.sub.tenantId === tenantId)
          .map((s) => s.sub)
          .sort((a, b) => compareKeys(a.id, b.id)),
        starts: [...starts.values()].flat().filter((s) => s.kind === 'signal' && s.name === name && s.tenantId === tenantId),
      };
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
    async close() {
      closed = true;
      wake();
    },
  };
}
