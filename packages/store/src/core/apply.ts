// Projection batch planning shared by every primary store: validation, per-instance ordering and high-water marks.
import { entitySpec } from '../entities.js';
import { StoreError } from '../errors.js';
import { isKey } from '../keys.js';
import { TABLE_OWNED_ENTITIES, type ProjectionRecord } from '../records.js';
import { isEntity } from '../entities.js';
import { rowKey, validateRow } from '../rows.js';

export interface PlannedWrite {
  readonly record: ProjectionRecord;
  readonly key: string;
}

export interface ApplyPlan {
  readonly writes: readonly PlannedWrite[];
  readonly skipped: number;
  /** New high-water marks to store. */
  readonly marks: ReadonlyMap<string, number>;
}

/** Validate a batch and return the writes above each instance's mark, in batch order. */
export function planApply(records: readonly ProjectionRecord[], marks: ReadonlyMap<string, number>): ApplyPlan {
  if (!Array.isArray(records)) throw new StoreError('invalid-record', 'apply takes an array of records');
  const last = new Map<string, number>();
  const writes: PlannedWrite[] = [];
  const next = new Map<string, number>();
  let skipped = 0;
  for (const record of records) {
    if (record === null || typeof record !== 'object') throw new StoreError('invalid-record', 'a projection record must be an object');
    const { entity, processInstanceKey: pik, sequence, op } = record;
    if (!isEntity(entity)) throw new StoreError('invalid-record', `unknown entity ${String(entity)}`);
    if (TABLE_OWNED_ENTITIES.includes(entity)) throw new StoreError('invalid-record', `${entity} rows are written by their table, not by apply`);
    if (pik !== null && !isKey(pik)) throw new StoreError('invalid-record', 'processInstanceKey must be a key or null');
    if (!Number.isSafeInteger(sequence) || sequence < 0) throw new StoreError('invalid-record', 'sequence must be a non-negative integer');
    let key: string;
    if (op === 'upsert') {
      validateRow(entity, record.row);
      key = rowKey(entity, record.row);
      const instanceField = entitySpec(entity).instanceField;
      const own = instanceField ? (record.row as Record<string, unknown>)[instanceField] : undefined;
      if (pik !== null && instanceField && own !== null && own !== undefined && own !== pik) {
        throw new StoreError('invalid-record', `${entity} ${key} belongs to process instance ${String(own)}, not ${pik}`);
      }
    } else if (op === 'delete') {
      if (typeof record.key !== 'string' || record.key.length === 0) throw new StoreError('invalid-record', 'a delete needs a key');
      key = record.key;
    } else throw new StoreError('invalid-record', `unknown op ${String(op)}`);
    if (pik !== null) {
      const prev = last.get(pik);
      if (prev !== undefined && sequence <= prev) throw new StoreError('invalid-record', `sequences of instance ${pik} must strictly increase within a batch`);
      last.set(pik, sequence);
      const mark = marks.get(pik);
      if (mark !== undefined && sequence <= mark) {
        skipped++;
        continue;
      }
      next.set(pik, sequence);
    }
    writes.push({ record, key });
  }
  return { writes, skipped, marks: next };
}
