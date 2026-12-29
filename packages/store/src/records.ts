// What the store accepts.
//
// - Engine projection records: bpmn-runtime's `ProjectionRecord` (U07 owns the shape), emitted by the process instance
//   workflow from a local activity at the end of each workflow task together with an `ApplyContext`. One batch holds one
//   process instance's records with strictly increasing `sequence`. The store keeps a high-water mark per instance; a
//   record at or below it is skipped, so a retried or replayed batch neither duplicates nor reorders. A batch is atomic.
//   `core/project.ts` maps records to Camunda search rows.
// - Row writes for entities no workflow projects: definitions, decision requirements, forms, deployments (the deployment
//   service) and decision instances (the decision activity). Idempotent by key.
//
// Projection closes canceled jobs, including jobs that register later. The broker owns other job writes.
import type { EntityRow } from './entities.js';

export type { ProjectionRecord } from '@moabualruz/rice-flow-bpmn-runtime';
export type { ApplyContext } from './core/project.js';

export const WRITABLE_ENTITIES = [
  'processDefinition',
  'decisionDefinition',
  'decisionRequirements',
  'form',
  'resource',
  'deployment',
  'decisionInstance',
  'batchOperation',
  'batchOperationItem',
] as const;
export type WritableEntity = (typeof WRITABLE_ENTITIES)[number];

export type RowWrite = {
  [E in WritableEntity]: { readonly entity: E; readonly row: EntityRow<E> } | { readonly entity: E; readonly key: string; readonly delete: true };
}[WritableEntity];

export interface ApplyResult {
  /** Records at or above the mark, applied. */
  readonly applied: number;
  /** Records at or below their instance's high-water mark, skipped. */
  readonly skipped: number;
  /** Records that only advance the mark, including job records other than cancellations. */
  readonly ignored: number;
  /** Applied records with a (valueType, intent) pair this store does not know. */
  readonly unknown: number;
}
