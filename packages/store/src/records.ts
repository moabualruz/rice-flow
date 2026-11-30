// Projection records: what the process instance workflow emits (from a local activity at the end of each workflow task)
// and `ProjectionStore.apply` writes. The token engine's `ProjectionRecord` (bpmn-runtime, U07) must stay assignable to
// this type; the store owns the persisted shape.
//
// Idempotence: records of one process instance carry a strictly increasing `sequence`. The store keeps a high-water mark
// per instance; a record at or below it is skipped, so a retried or replayed batch neither duplicates nor reorders. A
// batch is atomic. Records with `processInstanceKey: null` (definitions, deployments, forms) are idempotent by key and
// ignore `sequence`.
//
// Jobs and message subscriptions are owned by the job and correlation tables; `apply` refuses records for them.
import type { Entity, EntityRow } from './entities.js';
import type { Key } from './keys.js';

export type ProjectedEntity = Exclude<Entity, 'job' | 'messageSubscription'>;

export const TABLE_OWNED_ENTITIES: readonly Entity[] = ['job', 'messageSubscription'];

interface RecordBase {
  readonly processInstanceKey: Key | null;
  readonly sequence: number;
}

export type ProjectionRecord = {
  [E in ProjectedEntity]:
    | (RecordBase & { readonly op: 'upsert'; readonly entity: E; readonly row: EntityRow<E> })
    | (RecordBase & { readonly op: 'delete'; readonly entity: E; readonly key: string });
}[ProjectedEntity];

export interface ApplyResult {
  /** Records written. */
  readonly applied: number;
  /** Records at or below their instance's high-water mark, skipped. */
  readonly skipped: number;
}
