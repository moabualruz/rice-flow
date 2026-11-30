// Pins and names for the end-to-end harness. Every container, network and label the harness creates carries the run id,
// so cleanup removes only what this run started and never touches another stack on the same Docker engine.
import { randomBytes } from 'node:crypto';

/** Pinned images. The Temporal CLI image serves `server start-dev` and is also the CLI under test. */
export const IMAGES = {
  temporal: 'temporalio/temporal:1.10.0',
  ui: 'temporalio/ui:2.56.1',
  postgres: 'postgres:15.20-alpine',
  opensearch: 'opensearchproject/opensearch:2.19.7',
} as const;

/** The Docker context the harness uses unless RICE_FLOW_E2E_DOCKER_CONTEXT names another one. */
export const DEFAULT_DOCKER_CONTEXT = 'desktop-linux';
export const NAME_PREFIX = 'rice-flow-e2e';
export const RUN_LABEL = 'rice-flow.e2e.run';
export const NAMESPACE = 'default';

export const SEARCH_BACKENDS = ['postgres', 'opensearch'] as const;
export type SearchBackend = (typeof SEARCH_BACKENDS)[number];

/** A run id that is unique per invocation and safe in container names: `rice-flow-e2e-<time>-<random>`. */
export function newRunId(now: number = Date.now(), random: Buffer = randomBytes(3)): string {
  return `${NAME_PREFIX}-${now.toString(36)}-${random.toString('hex')}`;
}

export const isRunId = (value: string): boolean => /^rice-flow-e2e-[a-z0-9]+-[0-9a-f]{6}$/.test(value);
