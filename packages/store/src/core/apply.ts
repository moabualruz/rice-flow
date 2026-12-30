// Projection batch planning shared by every primary store: record validation, the per-instance high-water mark, and
// row write validation.
import type { ProjectionRecord } from '@moabualruz/rice-flow-bpmn-runtime';
import { type Entity, entitySpec } from '../entities.js';
import { StoreError } from '../errors.js';
import { isKey } from '../keys.js';
import { type RowWrite, WRITABLE_ENTITIES } from '../records.js';
import { rowKey, validateRow } from '../rows.js';

export interface ApplyPlan {
  /** The batch's process instance, or null for an empty batch. */
  readonly processInstanceKey: string | null;
  /** Records above the mark, in batch order. */
  readonly records: readonly ProjectionRecord[];
  readonly skipped: number;
  /** The new mark, when any record survived. */
  readonly mark: number | null;
}

/** Validate a batch of one instance's records and keep those above its current mark. */
export function planApply(records: readonly ProjectionRecord[], currentMark: (processInstanceKey: string) => number | undefined): ApplyPlan {
  if (!Array.isArray(records)) throw new StoreError('invalid-record', 'apply takes an array of records');
  let pik: string | null = null;
  let last = -1;
  for (const r of records) {
    if (r === null || typeof r !== 'object') throw new StoreError('invalid-record', 'a projection record must be an object');
    if (!isKey(r.processInstanceKey)) throw new StoreError('invalid-record', 'processInstanceKey must be a key');
    if (pik !== null && r.processInstanceKey !== pik) throw new StoreError('invalid-record', 'one batch holds one process instance');
    pik = r.processInstanceKey;
    if (!Number.isSafeInteger(r.sequence) || r.sequence < 0) throw new StoreError('invalid-record', 'sequence must be a non-negative integer');
    if (r.sequence <= last) throw new StoreError('invalid-record', `sequences of instance ${pik} must strictly increase within a batch`);
    last = r.sequence;
    if (typeof r.valueType !== 'string' || typeof r.intent !== 'string') throw new StoreError('invalid-record', 'valueType and intent are required');
    if (typeof r.key !== 'string' || r.key.length === 0) throw new StoreError('invalid-record', 'a record needs a key');
  }
  if (pik === null) return { processInstanceKey: null, records: [], skipped: 0, mark: null };
  const mark = currentMark(pik);
  const survivors = mark === undefined ? records : records.filter((r) => r.sequence > mark);
  return {
    processInstanceKey: pik,
    records: survivors,
    skipped: records.length - survivors.length,
    mark: survivors.length > 0 ? survivors[survivors.length - 1].sequence : null,
  };
}

export interface PlannedRowWrite {
  readonly write: RowWrite;
  readonly key: string;
}

export function planRowWrites(writes: readonly RowWrite[]): PlannedRowWrite[] {
  if (!Array.isArray(writes)) throw new StoreError('invalid-record', 'write takes an array of row writes');
  const versions = new Map<string, string>();
  return writes.map((w) => {
    if (w === null || typeof w !== 'object' || !(WRITABLE_ENTITIES as readonly string[]).includes(w.entity)) {
      throw new StoreError('invalid-record', `rows of ${String((w as { entity?: unknown })?.entity)} are not written directly`);
    }
    if ('delete' in w) {
      if (w.delete !== true || typeof w.key !== 'string' || w.key.length === 0) throw new StoreError('invalid-record', 'a delete needs a key');
      return { write: w, key: w.key };
    }
    validateRow(w.entity, w.row);
    const key = rowKey(w.entity, w.row);
    const row = w.row as Record<string, unknown>;
    const group = versionGroup(w.entity, row);
    if (group !== undefined) {
      const version = JSON.stringify([group, row.version]);
      const prior = versions.get(version);
      if (prior !== undefined && prior !== key) throw new StoreError('conflict', `${w.entity} version ${String(row.version)} has two keys in one batch`);
      versions.set(version, key);
    }
    return { write: w, key };
  });
}

export function reusedRequirements(planned: readonly PlannedRowWrite[]): string[] {
  const parents = new Map<string, boolean>();
  const needed = new Set<string>();
  for (const { write, key } of planned) {
    if (write.entity === 'decisionRequirements') parents.set(key, !('delete' in write));
    if (write.entity === 'decisionDefinition' && !('delete' in write)) needed.add(write.row.decisionRequirementsKey);
  }
  for (const key of needed) {
    if (parents.get(key) === false) throw new StoreError('conflict', 'decision requirements deleted in the same batch');
    if (parents.has(key)) needed.delete(key);
  }
  return [...needed];
}

/** Versioned entities: the id field a version belongs to (per tenant). */
export const VERSIONED: Readonly<Partial<Record<Entity, string>>> = {
  processDefinition: 'processDefinitionId',
  decisionDefinition: 'decisionDefinitionId',
  decisionRequirements: 'decisionRequirementsId',
  form: 'formId',
  resource: 'resourceId',
};

/** Entities whose rows carry a maintained `latest` flag (the `isLatestVersion` filter). */
export const LATEST_FLAGGED: readonly Entity[] = ['processDefinition', 'decisionDefinition'];

export function versionGroup(entity: Entity, row: Record<string, unknown>): string | undefined {
  const idField = VERSIONED[entity];
  return idField ? JSON.stringify([entity, row[idField], row.tenantId]) : undefined;
}

/** Refuse a write that gives one (entity, id, tenant, version) two different keys. */
export function checkVersionClash(entity: Entity, key: string, row: Record<string, unknown>, existing: Iterable<Record<string, unknown>>): void {
  const idField = VERSIONED[entity];
  if (!idField) return;
  const spec = entitySpec(entity);
  for (const other of existing) {
    if (other[idField] === row[idField] && other.tenantId === row.tenantId && other.version === row.version && other[spec.key] !== key) {
      throw new StoreError('conflict', `${entity} ${String(row[idField])} version ${String(row.version)} already exists`);
    }
  }
}
