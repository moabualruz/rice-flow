// Row validation against the entity field schema. Rows are stored and returned exactly as written; validation only
// refuses values a backend could not filter or sort consistently.
import { type Entity, type EntityRow, entitySpec, type FieldSpec } from './entities.js';
import { StoreError } from './errors.js';
import { isKey } from './keys.js';

export const parseInstant = Date.parse;

/** An instant a search asks for: a day of the calendar, a time and an offset. A row may hold a looser date from its model. */
export function isInstant(value: string): boolean {
  const day = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  return day !== null && Number.isFinite(parseInstant(value)) && new Date(Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]))).getUTCDate() === Number(day[3]);
}

function valid(field: FieldSpec, value: unknown): boolean {
  if (value === null || value === undefined) return field.nullable === true || field.internal === true || field.type === 'json';
  switch (field.type) {
    case 'key':
      return isKey(value);
    case 'string':
    case 'value':
      return typeof value === 'string';
    case 'int':
      return typeof value === 'number' && Number.isSafeInteger(value);
    case 'bool':
      return typeof value === 'boolean';
    case 'date':
      return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(parseInstant(value));
    case 'list':
      return Array.isArray(value) && value.every((item) => typeof item === 'string');
    case 'json':
      return true;
  }
}

export function validateRow<E extends Entity>(entity: E, row: unknown): EntityRow<E> {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) throw new StoreError('invalid-record', `${entity} row must be an object`);
  const spec = entitySpec(entity);
  const source = row as Record<string, unknown>;
  for (const [name, field] of Object.entries(spec.fields)) {
    const value = source[name];
    if (field.type === 'list' && (value === undefined || value === null) && !field.internal) throw new StoreError('invalid-record', `${entity}.${name} must be a list`);
    if (!valid(field, value)) throw new StoreError('invalid-record', `${entity}.${name} has an invalid ${field.type} value`);
  }
  const key = source[spec.key];
  if (spec.keyType === 'key' ? !isKey(key) : typeof key !== 'string' || key.length === 0) throw new StoreError('invalid-record', `${entity}.${spec.key} is required`);
  return source as EntityRow<E>;
}

export function rowKey(entity: Entity, row: unknown): string {
  return (row as Record<string, string>)[entitySpec(entity).key];
}
