// The Camunda 8.10 statistics endpoints over the store's grouped counts (`aggregate`, exact on every search backend).
//
// Shapes follow the Camunda documentation and the Apache-2.0 Camunda client types (see NOTICE); semantics the
// documentation leaves open are marked PROVISIONAL and are settled by the golden recordings of a real Camunda 8.10 run:
// which element types are wait states, whether definitions without active instances are listed, default sort orders,
// the cursor of cursor-paged statistics, and how a BPMN error counts in job statistics.
import { type AggregateGroup, compareCodePoints, compileFilter, type Entity, type Predicate, type RiceFlowStore, StoreError } from '@moabualruz/rice-flow-store';

const GROUP_LIMIT = 100_000;

export interface StatisticsPage {
  readonly totalItems: number;
  readonly hasMoreTotalItems: boolean;
  readonly startCursor: string | null;
  readonly endCursor: string | null;
}

export interface Paged<T> {
  readonly items: readonly T[];
  readonly page: StatisticsPage;
}

export interface ElementStatistics {
  readonly elementId: string;
  readonly active: number;
  readonly canceled: number;
  readonly incidents: number;
  readonly completed: number;
}

export interface StatusMetric {
  readonly count: number;
  readonly lastUpdatedAt: string | null;
}

type Body = Readonly<Record<string, unknown>> | undefined;
type OffsetPage = { readonly from?: number; readonly limit?: number };
type CursorPage = { readonly after?: string; readonly limit?: number };
type Sort = readonly { readonly field: string; readonly order?: string }[] | undefined;

const invalid = (message: string): never => {
  throw new StoreError('invalid-query', message);
};

const and = (...items: (Predicate | undefined)[]): Predicate => {
  const list = items.filter((p): p is Predicate => p !== undefined && p.kind !== 'all');
  return list.length === 0 ? { kind: 'all' } : list.length === 1 ? list[0] : { kind: 'and', items: list };
};
const eq = (field: string, value: string | number | boolean): Predicate => ({ kind: 'field', field, cond: { eq: value } });

/** Offset paging over a computed list, encoding cursors when `keyOf` is provided. */
function offsetPage<T>(items: readonly T[], page: OffsetPage | undefined, keyOf?: (item: T) => readonly unknown[]): Paged<T> {
  const from = page?.from ?? 0;
  const limit = page?.limit ?? 100;
  if (!Number.isInteger(from) || from < 0 || !Number.isInteger(limit) || limit < 0 || limit > 10_000) invalid('page from and limit must be non-negative integers');
  const slice = items.slice(from, from + limit);
  return {
    items: slice,
    page: {
      totalItems: items.length,
      hasMoreTotalItems: false,
      startCursor: keyOf && slice.length > 0 ? cursorOf(keyOf(slice[0])) : null,
      endCursor: keyOf && slice.length > 0 ? cursorOf(keyOf(slice[slice.length - 1])) : null,
    },
  };
}

/** Encodes a tuple as Base64 JSON; `{ rawKey }` values are emitted as bare 64-bit integer literals. */
const cursorOf = (key: readonly unknown[]): string => {
  const parts = key.map((v) => (v && typeof v === 'object' && 'rawKey' in v ? String((v as { rawKey: string }).rawKey) : JSON.stringify(v)));
  return Buffer.from(`[${parts.join(',')}]`, 'utf8').toString('base64');
};
const rawKey = (key: string) => ({ rawKey: key });

/** Cursor paging over a list sorted by `keyOf`. PROVISIONAL: the cursor is the Base64 JSON of the group key. */
function cursorPage<T>(items: readonly T[], keyOf: (item: T) => readonly unknown[], page: CursorPage | undefined): Paged<T> {
  const limit = page?.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 0 || limit > 10_000) invalid('page limit must be an integer from 0 to 10000');
  let start = 0;
  if (page?.after !== undefined) {
    const at = items.findIndex((item) => cursorOf(keyOf(item)) === page.after);
    if (at < 0) throw new StoreError('invalid-cursor', 'the cursor is not valid for this query');
    start = at + 1;
  }
  const slice = items.slice(start, start + limit);
  return {
    items: slice,
    page: {
      totalItems: items.length,
      hasMoreTotalItems: false,
      startCursor: slice.length > 0 ? cursorOf(keyOf(slice[0])) : null,
      endCursor: slice.length > 0 ? cursorOf(keyOf(slice[slice.length - 1])) : null,
    },
  };
}

function sortBy<T>(items: T[], sort: Sort, allowed: readonly string[], fallback: readonly { field: string; order: 'ASC' | 'DESC' }[]): T[] {
  const spec = (sort ?? []).map((s) => {
    if (!allowed.includes(s.field)) invalid(`cannot sort by ${s.field}`);
    const order = s.order ?? 'ASC';
    if (order !== 'ASC' && order !== 'DESC') invalid('sort order must be ASC or DESC');
    return { field: s.field, order };
  });
  const all = [...spec, ...fallback.filter((f) => !spec.some((s) => s.field === f.field))];
  return items.sort((a, b) => {
    for (const { field, order } of all) {
      const x = (a as Record<string, unknown>)[field];
      const y = (b as Record<string, unknown>)[field];
      if (x === y) continue;
      const c = x === null || x === undefined ? 1 : y === null || y === undefined ? -1 : x < y ? -1 : 1;
      return order === 'ASC' ? c : -c;
    }
    return 0;
  });
}

/** PROVISIONAL: element types counted as wait states. */
export const WAIT_STATE_TYPES = [
  'SERVICE_TASK',
  'USER_TASK',
  'RECEIVE_TASK',
  'SEND_TASK',
  'SCRIPT_TASK',
  'BUSINESS_RULE_TASK',
  'INTERMEDIATE_CATCH_EVENT',
  'EVENT_BASED_GATEWAY',
  'CALL_ACTIVITY',
];

/** Parse an ISO 8601 duration of days, hours, minutes and seconds to milliseconds (the time-series resolution). */
export function resolutionMs(resolution: string | undefined, from: number, to: number): number {
  if (resolution === undefined) {
    // PROVISIONAL default: about 100 windows over the range, at least one minute.
    return Math.max(60_000, Math.ceil((to - from) / 100 / 60_000) * 60_000);
  }
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(resolution);
  if (!m || resolution === 'P' || resolution.endsWith('T')) return invalid(`resolution must be an ISO 8601 duration: ${resolution}`);
  const ms = ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 3600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0)) * 1000;
  if (ms < 1000) invalid('resolution must be at least one second');
  return ms;
}

function range(filter: Body): { from: string; to: string; fromMs: number; toMs: number } {
  const from = filter?.from;
  const to = filter?.to;
  if (typeof from !== 'string' || typeof to !== 'string') return invalid('from and to are required date-times');
  const fromMs = Date.parse(from);
  const toMs = Date.parse(to);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs) invalid('from and to must be date-times with from before to');
  return { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), fromMs, toMs };
}

export function createStatisticsService(options: { readonly store: RiceFlowStore }) {
  const { store } = options;
  const agg = (entity: Entity, where: Predicate, groupBy: string[], extra: { distinct?: string; bucket?: { field: string; ms: number }; latest?: string } = {}) =>
    store.projections.aggregate(entity, { where, groupBy, ...extra, limit: GROUP_LIMIT });

  async function elementStatistics(where: Predicate): Promise<{ items: ElementStatistics[] }> {
    const groups = await agg('elementInstance', and(where, { kind: 'not', item: eq('type', 'PROCESS') }), ['elementId', 'state', 'hasIncident']);
    const byElement = new Map<string, { -readonly [K in keyof ElementStatistics]: ElementStatistics[K] }>();
    for (const g of groups) {
      const [elementId, state, hasIncident] = g.values as [string, string, boolean];
      let s = byElement.get(elementId);
      if (!s) {
        s = { elementId, active: 0, canceled: 0, incidents: 0, completed: 0 };
        byElement.set(elementId, s);
      }
      if (state === 'ACTIVE') {
        if (hasIncident) s.incidents += g.count;
        else s.active += g.count;
      } else if (state === 'COMPLETED') s.completed += g.count;
      else if (state === 'TERMINATED') s.canceled += g.count;
    }
    return { items: [...byElement.values()].sort((a, b) => compareCodePoints(a.elementId, b.elementId)) };
  }

  async function requireRow(entity: Entity, key: string, what: string) {
    const row = await store.projections.get(entity, key);
    if (!row) throw new StoreError('not-found', `${what} with key ${key} not found`);
    return row as Record<string, unknown>;
  }

  const metric = (count: number, latest: string | null | undefined): StatusMetric => ({ count, lastUpdatedAt: count > 0 ? (latest ?? null) : null });

  /** Job events in a window by kind (and more group fields), as created, completed and failed metrics. */
  async function jobMetrics(where: Predicate, groupBy: string[], bucket?: { field: string; ms: number }) {
    const groups = await agg('jobEvent', where, [...groupBy, 'kind'], { latest: 'at', ...(bucket ? { bucket } : {}) });
    const out = new Map<string, { key: (string | number | boolean | null)[]; created: StatusMetric; completed: StatusMetric; failed: StatusMetric }>();
    for (const g of groups) {
      const key = [...g.values.slice(0, groupBy.length), ...(bucket ? [g.values[g.values.length - 1]] : [])];
      const id = JSON.stringify(key);
      let m = out.get(id);
      if (!m) {
        m = { key, created: metric(0, null), completed: metric(0, null), failed: metric(0, null) };
        out.set(id, m);
      }
      const kind = g.values[groupBy.length];
      if (kind === 'CREATED') m.created = metric(g.count, g.latest);
      else if (kind === 'COMPLETED') m.completed = metric(g.count, g.latest);
      else if (kind === 'FAILED') m.failed = metric(g.count, g.latest);
    }
    // The kind is grouped before the time bucket, so order by the group key itself (code point order, nulls last).
    return [...out.values()].sort((a, b) => {
      for (let i = 0; i < a.key.length; i++) {
        const x = a.key[i];
        const y = b.key[i];
        if (x === y) continue;
        if (x === null) return 1;
        if (y === null) return -1;
        return compareCodePoints(String(x), String(y));
      }
      return 0;
    });
  }

  const window = (filter: Body) => {
    const r = range(filter);
    return { r, where: { kind: 'field', field: 'at', cond: { gte: r.from, lt: r.to } } as Predicate };
  };
  const jobTypeFilter = (value: unknown): Predicate | undefined => (value === undefined ? undefined : compileFilter('jobEvent', { jobType: value as string }));

  const tenantFilter = (tenantIds: readonly string[] | undefined): Predicate | undefined =>
    tenantIds ? { kind: 'field', field: 'tenantId', cond: { in: [...tenantIds] } } : undefined;

  const activeInstanceIncident = and(eq('state', 'ACTIVE'), {
    kind: 'related',
    entity: 'processInstance',
    on: [['processInstanceKey', 'processInstanceKey']],
    where: eq('state', 'ACTIVE'),
  });

  return {
    /** `POST /v2/process-definitions/{key}/statistics/element-instances`. */
    async processDefinitionElements(processDefinitionKey: string, body: Body, opts?: { readonly tenantIds?: readonly string[] }) {
      await requireRow('processDefinition', processDefinitionKey, 'Process definition');
      const filter = body?.filter as Record<string, unknown> | undefined;
      const instances = filter ? compileFilter('processInstance', filter) : undefined;
      return elementStatistics(
        and(
          eq('processDefinitionKey', processDefinitionKey),
          tenantFilter(opts?.tenantIds),
          instances ? { kind: 'related', entity: 'processInstance', on: [['processInstanceKey', 'processInstanceKey']], where: instances } : undefined,
        ),
      );
    },
    /** `GET /v2/process-instances/{key}/statistics/element-instances`. */
    async processInstanceElements(processInstanceKey: string) {
      await requireRow('processInstance', processInstanceKey, 'Process instance');
      return elementStatistics(eq('processInstanceKey', processInstanceKey));
    },
    /** `GET /v2/process-instances/{key}/statistics/wait-states`. */
    async processInstanceWaitStates(processInstanceKey: string) {
      await requireRow('processInstance', processInstanceKey, 'Process instance');
      const groups = await agg(
        'elementInstance',
        and(eq('processInstanceKey', processInstanceKey), eq('state', 'ACTIVE'), { kind: 'field', field: 'type', cond: { in: WAIT_STATE_TYPES } }),
        ['elementId'],
      );
      return { items: groups.map((g) => ({ elementId: String(g.values[0]), waitingCount: g.count })).sort((a, b) => compareCodePoints(a.elementId, b.elementId)) };
    },
    /** `POST /v2/process-definitions/statistics/process-instances`. */
    async processDefinitionInstances(body: Body, opts?: { readonly tenantIds?: readonly string[] }) {
      const groups = await agg('processInstance', and(eq('state', 'ACTIVE'), tenantFilter(opts?.tenantIds)), ['processDefinitionId', 'tenantId', 'hasIncident']);
      const rows = new Map<string, Record<string, unknown>>();
      for (const g of groups) {
        const [processDefinitionId, tenantId, hasIncident] = g.values as [string, string, boolean];
        const id = JSON.stringify([processDefinitionId, tenantId]);
        let row = rows.get(id);
        if (!row) {
          const latest = await store.projections.latestVersion('processDefinition', processDefinitionId, tenantId);
          const versions = await agg('processDefinition', and(eq('processDefinitionId', processDefinitionId), eq('tenantId', tenantId)), []);
          row = {
            processDefinitionId,
            tenantId,
            latestProcessDefinitionName: (latest?.name as string | null | undefined) ?? null,
            hasMultipleVersions: (versions[0]?.count ?? 0) > 1,
            activeInstancesWithoutIncidentCount: 0,
            activeInstancesWithIncidentCount: 0,
          };
          rows.set(id, row);
        }
        if (hasIncident) row.activeInstancesWithIncidentCount = Number(row.activeInstancesWithIncidentCount) + g.count;
        else row.activeInstancesWithoutIncidentCount = Number(row.activeInstancesWithoutIncidentCount) + g.count;
      }
      const sorted = sortBy(
        [...rows.values()],
        body?.sort as Sort,
        ['processDefinitionId', 'activeInstancesWithIncidentCount', 'activeInstancesWithoutIncidentCount'],
        [
          { field: 'processDefinitionId', order: 'ASC' },
          { field: 'tenantId', order: 'ASC' },
        ],
      );
      return offsetPage(sorted, body?.page as OffsetPage | undefined, (i) => [i.processDefinitionId]);
    },
    /** `POST /v2/process-definitions/statistics/process-instances-by-version`. */
    async processDefinitionInstanceVersions(body: Body, opts?: { readonly tenantIds?: readonly string[] }) {
      const filter = body?.filter as Record<string, unknown> | undefined;
      if (!filter || typeof filter !== 'object') invalid('No filter provided.');
      if (typeof filter?.processDefinitionId !== 'string') invalid('No processDefinitionId provided.');
      const where = and(
        eq('state', 'ACTIVE'),
        eq('processDefinitionId', String(filter?.processDefinitionId)),
        typeof filter?.tenantId === 'string' ? eq('tenantId', filter.tenantId) : undefined,
        tenantFilter(opts?.tenantIds),
      );
      const groups = await agg('processInstance', where, ['processDefinitionKey', 'hasIncident']);
      const rows = new Map<string, Record<string, unknown>>();
      for (const g of groups) {
        const [processDefinitionKey, hasIncident] = g.values as [string, boolean];
        let row = rows.get(processDefinitionKey);
        if (!row) {
          const definition = (await store.projections.get('processDefinition', processDefinitionKey)) as Record<string, unknown> | undefined;
          row = {
            processDefinitionId: String(filter?.processDefinitionId),
            processDefinitionKey,
            processDefinitionName: (definition?.name as string | null | undefined) ?? null,
            tenantId: String(definition?.tenantId ?? filter?.tenantId ?? ''),
            processDefinitionVersion: Number(definition?.version ?? 0),
            activeInstancesWithIncidentCount: 0,
            activeInstancesWithoutIncidentCount: 0,
          };
          rows.set(processDefinitionKey, row);
        }
        if (hasIncident) row.activeInstancesWithIncidentCount = Number(row.activeInstancesWithIncidentCount) + g.count;
        else row.activeInstancesWithoutIncidentCount = Number(row.activeInstancesWithoutIncidentCount) + g.count;
      }
      const sorted = sortBy(
        [...rows.values()],
        body?.sort as Sort,
        [
          'processDefinitionId',
          'processDefinitionKey',
          'processDefinitionName',
          'processDefinitionVersion',
          'activeInstancesWithIncidentCount',
          'activeInstancesWithoutIncidentCount',
        ],
        [{ field: 'processDefinitionVersion', order: 'DESC' }],
      );
      return offsetPage(sorted, body?.page as OffsetPage | undefined, (i) => [i.processDefinitionVersion]);
    },
    /** `POST /v2/process-definitions/statistics/message-subscriptions`. */
    async processDefinitionMessageSubscriptions(body: Body, opts?: { readonly tenantIds?: readonly string[] }) {
      const filter = body?.filter as Record<string, unknown> | undefined;
      const where = and(
        eq('messageSubscriptionState', 'CREATED'),
        eq('messageSubscriptionType', 'PROCESS_EVENT'),
        tenantFilter(opts?.tenantIds),
        filter ? compileFilter('messageSubscription', filter) : undefined,
      );
      const groups: AggregateGroup[] = await agg('messageSubscription', where, ['processDefinitionId', 'tenantId', 'processDefinitionKey'], { distinct: 'processInstanceKey' });
      const items = groups.map((g) => ({
        processDefinitionId: String(g.values[0]),
        tenantId: String(g.values[1]),
        processDefinitionKey: String(g.values[2]),
        processInstancesWithActiveSubscriptions: g.distinct ?? 0,
        activeSubscriptions: g.count,
      }));
      return cursorPage(items, (i) => [rawKey(i.processDefinitionKey), i.tenantId], body?.page as CursorPage | undefined);
    },
    /** `POST /v2/incidents/statistics/process-instances-by-error`. */
    async incidentsByError(body: Body, opts?: { readonly tenantIds?: readonly string[] }) {
      const groups = await agg('incident', and(activeInstanceIncident, tenantFilter(opts?.tenantIds)), ['errorHashCode', 'errorMessage'], { distinct: 'processInstanceKey' });
      const items = groups.map((g) => ({ errorHashCode: Number(g.values[0]), errorMessage: String(g.values[1] ?? ''), activeInstancesWithErrorCount: g.distinct ?? 0 }));
      return offsetPage(
        sortBy(items, body?.sort as Sort, ['errorMessage', 'activeInstancesWithErrorCount'], [{ field: 'activeInstancesWithErrorCount', order: 'DESC' }]),
        body?.page as OffsetPage | undefined,
        (i) => [i.activeInstancesWithErrorCount],
      );
    },
    /** `POST /v2/incidents/statistics/process-instances-by-definition`. */
    async incidentsByDefinition(body: Body, opts?: { readonly tenantIds?: readonly string[] }) {
      const filter = body?.filter as Record<string, unknown> | undefined;
      if (!filter || typeof filter !== 'object') invalid('No filter provided.');
      if (typeof filter?.errorHashCode !== 'number' || !Number.isInteger(filter.errorHashCode)) invalid('No errorHashCode provided.');
      const groups = await agg(
        'incident',
        and(activeInstanceIncident, eq('errorHashCode', Number(filter?.errorHashCode)), tenantFilter(opts?.tenantIds)),
        ['processDefinitionKey'],
        {
          distinct: 'processInstanceKey',
        },
      );
      const items: Record<string, unknown>[] = [];
      for (const g of groups) {
        const definition = (await store.projections.get('processDefinition', String(g.values[0]))) as Record<string, unknown> | undefined;
        items.push({
          processDefinitionId: String(definition?.processDefinitionId ?? ''),
          processDefinitionKey: String(g.values[0]),
          processDefinitionName: String(definition?.name ?? definition?.processDefinitionId ?? ''),
          processDefinitionVersion: Number(definition?.version ?? 0),
          tenantId: String(definition?.tenantId ?? ''),
          activeInstancesWithErrorCount: g.distinct ?? 0,
        });
      }
      return offsetPage(
        sortBy(items, body?.sort as Sort, ['activeInstancesWithErrorCount', 'processDefinitionKey', 'tenantId'], [{ field: 'activeInstancesWithErrorCount', order: 'DESC' }]),
        body?.page as OffsetPage | undefined,
        (i) => [rawKey(String(i.processDefinitionKey))],
      );
    },
    /** `GET /v2/jobs/statistics/global?from&to&jobType`. */
    async jobsGlobal(query: { readonly from?: string; readonly to?: string; readonly jobType?: string }, opts?: { readonly tenantIds?: readonly string[] }) {
      const { where } = window(query);
      const [m] = await jobMetrics(and(where, tenantFilter(opts?.tenantIds), query.jobType !== undefined ? eq('jobType', query.jobType) : undefined), []);
      const none = metric(0, null);
      return { created: m?.created ?? none, completed: m?.completed ?? none, failed: m?.failed ?? none, isIncomplete: false };
    },
    /** `POST /v2/jobs/statistics/by-types`. */
    async jobsByTypes(body: Body, opts?: { readonly tenantIds?: readonly string[] }) {
      const filter = body?.filter as Body;
      const { where } = window(filter);
      const scoped = and(where, tenantFilter(opts?.tenantIds), jobTypeFilter(filter?.jobType));
      const metrics = await jobMetrics(scoped, ['jobType']);
      const workers = await agg('jobEvent', and(scoped, { kind: 'not', item: eq('worker', '') }), ['jobType'], { distinct: 'worker' });
      const items = metrics.map((m) => ({
        jobType: String(m.key[0]),
        created: m.created,
        completed: m.completed,
        failed: m.failed,
        workers: workers.find((w) => w.values[0] === m.key[0])?.distinct ?? 0,
      }));
      return cursorPage(items, (i) => [i.jobType], body?.page as CursorPage | undefined);
    },
    /** `POST /v2/jobs/statistics/by-workers`. */
    async jobsByWorkers(body: Body, opts?: { readonly tenantIds?: readonly string[] }) {
      const filter = body?.filter as Body;
      if (typeof filter?.jobType !== 'string' || filter.jobType === '') invalid('No jobType provided.');
      const { where } = window(filter);
      const metrics = await jobMetrics(and(where, tenantFilter(opts?.tenantIds), eq('jobType', String(filter?.jobType)), { kind: 'not', item: eq('worker', '') }), ['worker']);
      const items = metrics.map((m) => ({ worker: String(m.key[0]), created: m.created, completed: m.completed, failed: m.failed }));
      return cursorPage(items, (i) => [i.worker], body?.page as CursorPage | undefined);
    },
    /** `POST /v2/jobs/statistics/time-series`. */
    async jobsTimeSeries(body: Body, opts?: { readonly tenantIds?: readonly string[] }) {
      const filter = body?.filter as Body;
      if (typeof filter?.jobType !== 'string' || filter.jobType === '') invalid('No jobType provided.');
      const { where, r } = window(filter);
      const ms = resolutionMs(filter?.resolution as string | undefined, r.fromMs, r.toMs);
      const metrics = await jobMetrics(and(where, tenantFilter(opts?.tenantIds), eq('jobType', String(filter?.jobType))), [], { field: 'at', ms });
      const items = metrics.map((m) => ({ time: String(m.key[0]), created: m.created, completed: m.completed, failed: m.failed }));
      return cursorPage(items, (i) => [i.time], body?.page as CursorPage | undefined);
    },
    /** `POST /v2/jobs/statistics/errors`: failed and thrown-error events by code and message (PROVISIONAL: both count). */
    async jobsErrors(body: Body, opts?: { readonly tenantIds?: readonly string[] }) {
      const filter = body?.filter as Body;
      if (typeof filter?.jobType !== 'string' || filter.jobType === '') invalid('No jobType provided.');
      const { where } = window(filter);
      const codeAndMessage: Record<string, unknown> = {};
      if (filter?.errorCode !== undefined) codeAndMessage.errorCode = filter.errorCode;
      if (filter?.errorMessage !== undefined) codeAndMessage.errorMessage = filter.errorMessage;
      const groups = await agg(
        'jobEvent',
        and(
          where,
          tenantFilter(opts?.tenantIds),
          eq('jobType', String(filter?.jobType)),
          { kind: 'field', field: 'kind', cond: { in: ['FAILED', 'ERROR_THROWN'] } },
          Object.keys(codeAndMessage).length > 0 ? compileFilter('jobEvent', codeAndMessage) : undefined,
        ),
        ['errorCode', 'errorMessage'],
        { distinct: 'worker' },
      );
      // Events stored before failures without a text became empty strings hold null; the raw values keep their cursor unique.
      const paged = cursorPage(groups, (g) => g.values, body?.page as CursorPage | undefined);
      return { ...paged, items: paged.items.map((g) => ({ errorCode: String(g.values[0] ?? ''), errorMessage: String(g.values[1] ?? ''), workers: g.distinct ?? 0 })) };
    },
  };
}

export type StatisticsService = ReturnType<typeof createStatisticsService>;
