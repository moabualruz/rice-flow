import { MAX_LIMIT } from './camunda.js';
import type { Entity } from './entities.js';
import type { ProjectionStore, SearchQuery } from './store.js';

/**
 * Every row a filter finds, page after page. A caller that changes what the filter finds collects the rows first.
 */
export async function* searchAll(
  projections: Pick<ProjectionStore, 'search'>,
  entity: Entity,
  { pageSize = MAX_LIMIT, ...query }: Omit<SearchQuery, 'page'> & { readonly pageSize?: number },
  options: Parameters<ProjectionStore['search']>[2] = {},
): AsyncGenerator<Record<string, unknown>> {
  let after: string | undefined;
  for (;;) {
    const { items, page } = await projections.search(entity, { ...query, page: after ? { after, limit: pageSize } : { limit: pageSize } }, options);
    yield* items;
    if (!items.length || !page.endCursor) return;
    after = page.endCursor;
  }
}
