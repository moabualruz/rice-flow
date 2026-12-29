import type { NormalizedQuery, Predicate } from '../query.js';
import { searchAll } from '../search-all.js';
import type { ProjectionStore } from '../store.js';

/** A resource row keeps its first deployment key. Include later memberships before paging, without rewriting the row. */
export async function resourceSearch(store: ProjectionStore, query: NormalizedQuery, tenantIds?: readonly string[]): Promise<NormalizedQuery> {
  async function members(filter: unknown): Promise<Predicate[]> {
    const keys = new Map<string, Set<string>>();
    for await (const row of searchAll(store, 'deployment', { filter: { deploymentKey: filter } }, { tenantIds })) {
      if (typeof row.tenantId !== 'string' || !Array.isArray(row.deployments)) continue;
      for (const item of row.deployments) {
        const resource = item?.resource;
        if (resource?.tenantId !== row.tenantId || typeof resource.resourceKey !== 'string') continue;
        const group = keys.get(row.tenantId) ?? new Set<string>();
        group.add(resource.resourceKey);
        keys.set(row.tenantId, group);
      }
    }
    return Array.from(
      keys,
      ([tenantId, group]): Predicate => ({
        kind: 'and',
        items: [
          { kind: 'field', field: 'tenantId', cond: { eq: tenantId } },
          { kind: 'field', field: 'resourceKey', cond: { in: [...group] } },
        ],
      }),
    );
  }

  async function expand(p: Predicate): Promise<Predicate> {
    if (p.kind === 'and' || p.kind === 'or') return { ...p, items: await Promise.all(p.items.map(expand)) };
    if (p.kind !== 'field' || p.field !== 'deploymentKey') return p;
    const { neq, notIn, exists, ...positive } = p.cond;
    if (exists === false) return p;
    let match: Predicate = p;
    if (Object.keys(positive).length) {
      const filter = Object.fromEntries(Object.entries(positive).map(([op, value]) => [`$${op}`, value]));
      match = { kind: 'or', items: [p, ...(await members(filter))] };
    }
    const excluded = neq === undefined ? (notIn ?? []) : [neq, ...(notIn ?? [])];
    if (!excluded.length) return match;
    const blocked = await members({ $in: excluded });
    return { kind: 'and', items: [match, ...blocked.map((item): Predicate => ({ kind: 'not', item }))] };
  }

  return { ...query, where: await expand(query.where) };
}
