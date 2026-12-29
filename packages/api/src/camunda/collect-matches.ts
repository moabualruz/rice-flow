import { type Entity, type ProjectionStore, type SearchQuery, searchAll } from '@moabualruz/rice-flow-store';
import type { TenantScope } from './runtime.js';

export async function collectMatches(
  projections: ProjectionStore,
  entity: Entity,
  filter: Readonly<Record<string, unknown>>,
  scope?: TenantScope,
  sort?: SearchQuery['sort'],
): Promise<readonly Record<string, unknown>[]> {
  const matches: Record<string, unknown>[] = [];
  for await (const item of searchAll(projections, entity, { filter, sort }, scope ? { tenantIds: scope } : {})) matches.push(item);
  return matches;
}
