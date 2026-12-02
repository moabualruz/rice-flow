// Derived searches of the Camunda 8.10 API: correlated message subscriptions, element instance wait states, variable names
// per process definition, and the local and effective variables of a user task.
//
// Shapes follow the Camunda documentation and the Apache-2.0 Camunda client types (see NOTICE). PROVISIONAL until the
// golden recordings settle them: the default sorts, the partition id (1), and which wait states exist. Timer, signal and
// condition wait states need rows the store does not keep yet, so the wait state search answers job, message and user
// task waits only.
import { compileCamundaQuery, compileFilter, type Entity, formatCamundaPage, type Predicate, type RiceFlowStore, StoreError } from '@moabualruz/rice-flow-store';

type Body = Readonly<Record<string, unknown>> | undefined;

const invalid = (message: string): never => {
  throw new StoreError('invalid-query', message);
};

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
      const filter = (body?.filter ?? {}) as Record<string, unknown>;
      const unknown = Object.keys(filter).filter((k) => k !== 'name');
      if (unknown.length > 0) invalid(`unknown filter ${unknown[0]}`);
      const where = and(
        { kind: 'related', entity: 'processInstance', on: [['processInstanceKey', 'processInstanceKey']], where: eq('processDefinitionKey', processDefinitionKey) },
        filter.name !== undefined ? compileFilter('variable', { name: filter.name as string }) : undefined,
      );
      const groups = await store.projections.aggregate('variable', { where, groupBy: ['name'], limit: 100_000 });
      const names = groups.map((g) => ({ name: String(g.values[0]) }));
      const page = (body?.page ?? {}) as { from?: number; limit?: number };
      const from = page.from ?? 0;
      const limit = page.limit ?? 100;
      if (!Number.isInteger(from) || from < 0 || !Number.isInteger(limit) || limit < 0 || limit > 10_000) invalid('page from and limit must be non-negative integers');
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
      const all = await store.projections.query('variable', {
        where: and({ kind: 'field', field: 'scopeKey', cond: { in: chain } }, nameFilter),
        sort: [{ field: 'variableKey', order: 'ASC' }],
        page: { mode: 'offset', from: 0, limit: 10_000 },
        totalCap: 10_000,
      });
      const winner = new Map<string, Record<string, unknown>>();
      for (const row of all.rows as unknown as Record<string, unknown>[]) {
        const name = String(row.name);
        const current = winner.get(name);
        if (!current || chain.indexOf(String(row.scopeKey)) < chain.indexOf(String(current.scopeKey))) winner.set(name, row);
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
      const where = and(
        eq('state', 'ACTIVE'),
        tenantFilter(opts?.tenantIds),
        { kind: 'field', field: 'type', cond: { in: [...JOB_TYPES, ...MESSAGE_TYPES, 'USER_TASK'] } },
        Object.keys(plain).length > 0 ? compileFilter('elementInstance', plain) : undefined,
        elementType !== undefined ? compileFilter('elementInstance', { type: elementType as string }) : undefined,
      );
      const page = (body?.page ?? {}) as { from?: number; limit?: number };
      const from = page.from ?? 0;
      const limit = page.limit ?? 100;
      if (!Number.isInteger(from) || from < 0 || !Number.isInteger(limit) || limit < 0 || limit > 10_000) invalid('page from and limit must be non-negative integers');
      const elements = await store.projections.query('elementInstance', {
        where,
        sort: [{ field: 'elementInstanceKey', order: 'ASC' }],
        page: { mode: 'offset', from: 0, limit: 10_000 },
        totalCap: 10_000,
      });
      const items: Record<string, unknown>[] = [];
      for (const e of elements.rows as unknown as Record<string, unknown>[]) {
        const details = await waitDetails(e);
        if (!details) continue;
        if (waitStateType !== undefined && !matches(waitStateType, String(details.waitStateType))) continue;
        const definition = e.processDefinitionKey
          ? ((await store.projections.get('processDefinition', String(e.processDefinitionKey))) as Record<string, unknown> | undefined)
          : undefined;
        items.push({
          rootProcessInstanceKey: e.rootProcessInstanceKey ?? null,
          processInstanceKey: e.processInstanceKey,
          elementInstanceKey: e.elementInstanceKey,
          elementId: e.elementId,
          elementType: e.type,
          tenantId: e.tenantId,
          bpmnProcessId: String(definition?.processDefinitionId ?? e.processDefinitionId ?? ''),
          details,
        });
      }
      return { items: items.slice(from, from + limit), page: { totalItems: items.length, hasMoreTotalItems: false, startCursor: null, endCursor: null } };
    },
  };

  /** What an active element instance waits on, or undefined when it waits on nothing the store records. */
  async function waitDetails(element: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    const key = String(element.elementInstanceKey);
    const type = String(element.type);
    if (type === 'USER_TASK') {
      const tasks = await store.projections.query('userTask', {
        where: and(eq('elementInstanceKey', key), { kind: 'field', field: 'state', cond: { notIn: ['COMPLETED', 'CANCELED'] } }),
        sort: [{ field: 'userTaskKey', order: 'ASC' }],
        page: { mode: 'offset', from: 0, limit: 1 },
        totalCap: 1,
      });
      const task = tasks.rows[0] as Record<string, unknown> | undefined;
      return task ? { waitStateType: 'USER_TASK', taskKey: task.userTaskKey, dueDate: task.dueDate ?? null } : undefined;
    }
    const jobs = await store.projections.query('job', {
      where: and(eq('elementInstanceKey', key), { kind: 'field', field: 'state', cond: { notIn: ['COMPLETED', 'CANCELED', 'ERROR_THROWN'] } }),
      sort: [{ field: 'jobKey', order: 'ASC' }],
      page: { mode: 'offset', from: 0, limit: 1 },
      totalCap: 1,
    });
    const job = jobs.rows[0] as Record<string, unknown> | undefined;
    if (job) {
      return { waitStateType: 'JOB', jobKey: job.jobKey, jobType: job.type, jobKind: job.kind, listenerEventType: job.listenerEventType ?? null, retries: job.retries ?? null };
    }
    const subs = await store.projections.query('messageSubscription', {
      where: and(eq('elementInstanceKey', key), eq('messageSubscriptionState', 'CREATED')),
      sort: [{ field: 'messageSubscriptionKey', order: 'ASC' }],
      page: { mode: 'offset', from: 0, limit: 1 },
      totalCap: 1,
    });
    const sub = subs.rows[0] as Record<string, unknown> | undefined;
    return sub ? { waitStateType: 'MESSAGE', messageName: sub.messageName, correlationKey: sub.correlationKey ?? null } : undefined;
  }
}

/** A Camunda exact-or-advanced filter value against one string. */
function matches(filter: unknown, value: string): boolean {
  if (typeof filter === 'string') return filter === value;
  const f = filter as { $eq?: string; $neq?: string; $in?: string[]; $notIn?: string[] };
  if (f.$eq !== undefined && f.$eq !== value) return false;
  if (f.$neq !== undefined && f.$neq === value) return false;
  if (f.$in !== undefined && !f.$in.includes(value)) return false;
  if (f.$notIn !== undefined && f.$notIn.includes(value)) return false;
  return true;
}

export type DerivedSearchService = ReturnType<typeof createDerivedSearchService>;
