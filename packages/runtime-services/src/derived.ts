// Derived searches of the Camunda 8.10 API: correlated message subscriptions, element instance wait states, variable names
// per process definition, and the local and effective variables of a user task.
//
// Shapes follow the Camunda documentation and the Apache-2.0 Camunda client types (see NOTICE). PROVISIONAL until the
// golden recordings settle them: the default sorts, the partition id (1), and which wait states exist. Timer, signal and
// condition wait states need rows the store does not keep yet, so the wait state search answers job, message and user
// task waits only.
import {
  type CamundaSearchBody,
  compileCamundaQuery,
  compileFilter,
  compileSort,
  DEFAULT_LIMIT,
  type Entity,
  formatCamundaPage,
  MAX_LIMIT,
  type Predicate,
  type RiceFlowStore,
  type SortValues,
  StoreError,
  sortValues,
} from '@moabualruz/rice-flow-store';

type Body = Readonly<Record<string, unknown>> | undefined;

const invalid = (message: string): never => {
  throw new StoreError('invalid-query', message);
};

function offsetPage(body: Body) {
  const page = body?.page as CamundaSearchBody['page'];
  if (page?.after !== undefined || page?.before !== undefined) invalid('This search does not support page.after or page.before. Use page.from and page.limit.');
  const from = page?.from ?? 0;
  const limit = page?.limit ?? DEFAULT_LIMIT;
  if (!Number.isInteger(from) || from < 0 || !Number.isInteger(limit) || limit < 0 || limit > MAX_LIMIT) invalid('page from and limit must be non-negative integers');
  return { from, limit };
}

const and = (...items: (Predicate | undefined)[]): Predicate => {
  const list = items.filter((p): p is Predicate => p !== undefined && p.kind !== 'all');
  return list.length === 0 ? { kind: 'all' } : list.length === 1 ? list[0] : { kind: 'and', items: list };
};

const eq = (field: string, value: string): Predicate => ({ kind: 'field', field, cond: { eq: value } });

/** Element types whose active instances wait on a job, a message or a user task. */
const JOB_TYPES = ['SERVICE_TASK', 'SEND_TASK', 'SCRIPT_TASK', 'BUSINESS_RULE_TASK'];
const MESSAGE_TYPES = ['RECEIVE_TASK', 'INTERMEDIATE_CATCH_EVENT', 'BOUNDARY_EVENT'];

export function createDerivedSearchService(options: { readonly store: RiceFlowStore }) {
  const { store } = options;

  /** Continue raw rows in the requested order, including the unique key for ties. */
  async function* pages(entity: Entity, where: Predicate, order?: CamundaSearchBody['sort']) {
    const sort = compileSort(entity, order);
    let after: SortValues | undefined;
    for (;;) {
      const result = await store.projections.query(entity, {
        where,
        sort,
        page: after === undefined ? { mode: 'offset', from: 0, limit: MAX_LIMIT } : { mode: 'after', values: after, limit: MAX_LIMIT },
        totalCap: MAX_LIMIT,
      });
      const rows = result.rows as readonly Record<string, unknown>[];
      if (!rows.length) return;
      yield rows;
      if (rows.length < MAX_LIMIT) return;
      const last = rows[rows.length - 1];
      after = sortValues(last, sort);
    }
  }

  /** A Camunda search over one entity with an extra fixed restriction. */
  async function scoped(entity: Entity, body: Body, restriction: Predicate) {
    const query = compileCamundaQuery(entity, body as never);
    const normalized = { ...query, where: and(query.where, restriction) };
    return formatCamundaPage(entity, normalized, await store.projections.query(entity, normalized));
  }

  async function requireRow(entity: Entity, key: string, what: string) {
    const row = await store.projections.get(entity, key);
    if (!row) throw new StoreError('not-found', `${what} with key ${key} not found`);
    return row as Record<string, unknown>;
  }

  /** The variable scopes visible from an element instance: itself, each enclosing scope, then the process instance. */
  async function scopeChain(elementInstanceKey: string, processInstanceKey: string): Promise<string[]> {
    const chain: string[] = [];
    let key: string | null = elementInstanceKey;
    for (let depth = 0; key !== null && depth < 1000; depth++) {
      chain.push(key);
      if (key === processInstanceKey) return chain;
      const element = (await store.projections.get('elementInstance', key)) as Record<string, unknown> | undefined;
      key = (element?.flowScopeKey as string | null | undefined) ?? null;
    }
    if (!chain.includes(processInstanceKey)) chain.push(processInstanceKey);
    return chain;
  }

  const tenantFilter = (tenantIds: readonly string[] | undefined): Predicate | undefined =>
    tenantIds ? { kind: 'field', field: 'tenantId', cond: { in: [...tenantIds] } } : undefined;

  return {
    /** `POST /v2/correlated-message-subscriptions/search`. */
    async correlatedMessageSubscriptions(body: Body, opts?: { readonly tenantIds?: readonly string[] }) {
      return store.projections.search('correlatedMessageSubscription', body as never, opts?.tenantIds ? { tenantIds: opts.tenantIds } : {});
    },

    /** `POST /v2/process-definitions/{key}/variable-names/search`: distinct names of the definition's instances' variables. */
    async variableNames(processDefinitionKey: string, body: Body) {
      await requireRow('processDefinition', processDefinitionKey, 'Process definition');
      const { from, limit } = offsetPage(body);
      const filter = (body?.filter ?? {}) as Record<string, unknown>;
      const unknown = Object.keys(filter).filter((k) => k !== 'name');
      if (unknown.length > 0) invalid(`unknown filter ${unknown[0]}`);
      const where = and(
        { kind: 'related', entity: 'processInstance', on: [['processInstanceKey', 'processInstanceKey']], where: eq('processDefinitionKey', processDefinitionKey) },
        filter.name !== undefined ? compileFilter('variable', { name: filter.name as string }) : undefined,
      );
      const groups = await store.projections.aggregate('variable', { where, groupBy: ['name'], limit: 100_000 });
      const names = groups.map((g) => ({ name: String(g.values[0]) }));
      return {
        items: names.slice(from, from + limit),
        page: { totalItems: names.length, hasMoreTotalItems: false, startCursor: null, endCursor: null },
      };
    },

    /** `POST /v2/user-tasks/{key}/variables/search`: the task's local variables (its element instance scope). */
    async userTaskVariables(userTaskKey: string, body: Body) {
      const task = await requireRow('userTask', userTaskKey, 'User task');
      return scoped('variable', body, eq('scopeKey', String(task.elementInstanceKey)));
    },

    /** `POST /v2/user-tasks/{key}/audit-logs/search`: audit log entries recorded for one user task. */
    async userTaskAuditLogs(userTaskKey: string, body: Body, opts?: { readonly tenantIds?: readonly string[] }) {
      const task = await requireRow('userTask', userTaskKey, 'User task');
      if (opts?.tenantIds && !opts.tenantIds.includes(String(task.tenantId))) throw new StoreError('not-found', `User task with key ${userTaskKey} not found`);
      return scoped('auditLog', body, and(eq('userTaskKey', userTaskKey), tenantFilter(opts?.tenantIds)));
    },

    /**
     * `POST /v2/user-tasks/{key}/effective-variables/search`: every variable the task sees, the innermost scope winning
     * for each name (local, then each enclosing scope, then the process instance).
     */
    async userTaskEffectiveVariables(userTaskKey: string, body: Body) {
      const task = await requireRow('userTask', userTaskKey, 'User task');
      const chain = await scopeChain(String(task.elementInstanceKey), String(task.processInstanceKey));
      const filter = (body?.filter ?? {}) as Record<string, unknown>;
      const nameFilter = filter.name !== undefined ? compileFilter('variable', { name: filter.name as string }) : undefined;
      const where = and({ kind: 'field', field: 'scopeKey', cond: { in: chain } }, nameFilter);
      const winner = new Map<string, Record<string, unknown>>();
      for await (const rows of pages('variable', where)) {
        for (const row of rows) {
          const name = String(row.name);
          const current = winner.get(name);
          if (!current || chain.indexOf(String(row.scopeKey)) < chain.indexOf(String(current.scopeKey))) winner.set(name, row);
        }
      }
      const effective = [...winner.values()];
      const keys = effective.map((r) => String(r.variableKey));
      if (keys.length === 0) return { items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } };
      // Sort and page the winners with the ordinary variable search rules.
      const page = await scoped('variable', { ...(body ?? {}), filter: undefined }, { kind: 'field', field: 'variableKey', cond: { in: keys } });
      return { items: page.items, page: { ...page.page, startCursor: null, endCursor: null } };
    },

    /** `POST /v2/element-instances/wait-states/search`: active element instances waiting on a job, message or user task. */
    async waitStates(body: Body, opts?: { readonly tenantIds?: readonly string[] }) {
      const filter = (body?.filter ?? {}) as Record<string, unknown>;
      const allowed = ['elementInstanceKey', 'processInstanceKey', 'rootProcessInstanceKey', 'elementId', 'elementType', 'waitStateType'];
      for (const k of Object.keys(filter)) if (!allowed.includes(k)) invalid(`unknown filter ${k}`);
      const { elementType, waitStateType, ...plain } = filter;
      // A listener job can hold a receive task, and a message at the boundary belongs to its activity.
      const others = [...JOB_TYPES, ...MESSAGE_TYPES];
      const types = Object.entries({ JOB: others, MESSAGE: others, USER_TASK: ['USER_TASK'] }).flatMap(([kind, types]) =>
        waitStateType === undefined || matches(waitStateType, kind) ? types : [],
      );
      const where = and(
        eq('state', 'ACTIVE'),
        tenantFilter(opts?.tenantIds),
        { kind: 'field', field: 'type', cond: { in: types } },
        Object.keys(plain).length > 0 ? compileFilter('elementInstance', plain) : undefined,
        elementType !== undefined ? compileFilter('elementInstance', { type: elementType as string }) : undefined,
      );
      const { from, limit } = offsetPage(body);
      const items: Record<string, unknown>[] = [];
      let totalItems = 0;
      for await (const elements of pages('elementInstance', where, body?.sort as CamundaSearchBody['sort'])) {
        const waits = await waitDetails(elements);
        const selected = elements.filter((e) => {
          const details = waits.get(String(e.elementInstanceKey));
          if (!details || (waitStateType !== undefined && !matches(waitStateType, String(details.waitStateType)))) return false;
          const index = totalItems++;
          return index >= from && index < from + limit;
        });
        const keys = [...new Set(selected.filter((e) => e.processDefinitionKey).map((e) => String(e.processDefinitionKey)))];
        const definitions = new Map<string, unknown>();
        if (keys.length) {
          for await (const rows of pages('processDefinition', { kind: 'field', field: 'processDefinitionKey', cond: { in: keys } })) {
            for (const row of rows) definitions.set(String(row.processDefinitionKey), row.processDefinitionId);
          }
        }
        for (const e of selected) {
          items.push({
            rootProcessInstanceKey: e.rootProcessInstanceKey ?? null,
            processInstanceKey: e.processInstanceKey,
            elementInstanceKey: e.elementInstanceKey,
            elementId: e.elementId,
            elementType: e.type,
            tenantId: e.tenantId,
            bpmnProcessId: String(definitions.get(String(e.processDefinitionKey)) ?? e.processDefinitionId ?? ''),
            details: waits.get(String(e.elementInstanceKey)),
          });
        }
      }
      return { items, page: { totalItems, hasMoreTotalItems: false, startCursor: null, endCursor: null } };
    },
  };

  /** Keep the first open row per element in key order. A job takes precedence over a subscription. */
  async function waitDetails(elements: readonly Record<string, unknown>[]) {
    const waits = new Map<string, Record<string, unknown>>();
    async function collect(entity: Entity, keys: string[], state: Predicate, details: (row: Record<string, unknown>) => Record<string, unknown>) {
      if (!keys.length) return;
      const where = and({ kind: 'field', field: 'elementInstanceKey', cond: { in: keys } }, state);
      for await (const rows of pages(entity, where)) {
        for (const row of rows) {
          const key = String(row.elementInstanceKey);
          if (!waits.has(key)) waits.set(key, details(row));
        }
      }
    }
    const tasks: string[] = [];
    const jobs: string[] = [];
    for (const e of elements) (e.type === 'USER_TASK' ? tasks : jobs).push(String(e.elementInstanceKey));
    await collect('userTask', tasks, { kind: 'field', field: 'state', cond: { notIn: ['COMPLETED', 'CANCELED'] } }, (task) => ({
      waitStateType: 'USER_TASK',
      taskKey: task.userTaskKey,
      dueDate: task.dueDate ?? null,
    }));
    await collect('job', jobs, { kind: 'field', field: 'state', cond: { notIn: ['COMPLETED', 'CANCELED', 'ERROR_THROWN'] } }, (job) => ({
      waitStateType: 'JOB',
      jobKey: job.jobKey,
      jobType: job.type,
      jobKind: job.kind,
      listenerEventType: job.listenerEventType ?? null,
      retries: job.retries ?? null,
    }));
    await collect(
      'messageSubscription',
      jobs.filter((key) => !waits.has(key)),
      eq('messageSubscriptionState', 'CREATED'),
      (sub) => ({
        waitStateType: 'MESSAGE',
        messageName: sub.messageName,
        correlationKey: sub.correlationKey ?? null,
      }),
    );
    return waits;
  }
}

/** A Camunda exact-or-advanced filter value against one string. */
function matches(filter: unknown, value: string): boolean {
  if (typeof filter === 'string') return filter === value;
  const f = filter as { $eq?: string; $neq?: string; $in?: string[]; $notIn?: string[] };
  if (f.$eq !== undefined && f.$eq !== value) return false;
  if (f.$neq !== undefined && f.$neq === value) return false;
  if (f.$in !== undefined && !f.$in.includes(value)) return false;
  if (f.$notIn?.includes(value)) return false;
  return true;
}

export type DerivedSearchService = ReturnType<typeof createDerivedSearchService>;
