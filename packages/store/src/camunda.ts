// Camunda 8.10 search semantics: the `/v2/<entity>/search` body (`filter`, `sort`, `page`) compiled to a normalized query,
// and backend pages formatted as the Camunda `page` object with opaque cursors. Written clean-room from the public
// documentation (data fetching, advanced search filters). Wire details the documentation leaves open (cursor bytes,
// default sort, null order, the total cap) are the constants and functions of this one module, so conformance fixtures
// adjust them in one place:
//
// - Default sort is the entity key ascending; an explicit sort gets the entity key ascending appended as tie breaker.
// - Null sorts last in both directions (the secondary-storage default).
// - totalItems is capped at 10000 with `hasMoreTotalItems: true` above it.
// - A cursor is the standard (padded) Base64 of the JSON array of the row's sort values, tie breaker included: keys and
//   ints as JSON integers, dates as ISO 8601 UTC strings, booleans as 1 or 0, strings as strings, null as null.
import { type Entity, type EntityRow, entitySpec, type FieldSpec, toCamundaItem } from './entities.js';
import { StoreError } from './errors.js';
import { isKey } from './keys.js';
import type { BackendPage, Condition, NormalizedQuery, PageSpec, Predicate, Scalar, SortSpec, SortValues, TextMode, TextQuery } from './query.js';
import { isInstant, parseInstant } from './rows.js';
import { normalizeText } from './semantics.js';
import type { RankedTextQuery } from './store.js';

export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 10_000;
export const TOTAL_CAP = 10_000;

export interface CamundaSearchBody {
  readonly filter?: Readonly<Record<string, unknown>>;
  readonly sort?: readonly { readonly field: string; readonly order?: string }[];
  readonly page?: { readonly from?: number; readonly limit?: number; readonly after?: string; readonly before?: string };
}

export interface CamundaPage {
  readonly totalItems: number;
  readonly hasMoreTotalItems: boolean;
  readonly startCursor: string | null;
  readonly endCursor: string | null;
}

export interface CamundaSearchResult {
  readonly items: readonly Record<string, unknown>[];
  readonly page: CamundaPage;
}

const OPS: Readonly<Record<string, keyof Condition>> = {
  $eq: 'eq',
  $neq: 'neq',
  $exists: 'exists',
  $in: 'in',
  $notIn: 'notIn',
  $like: 'like',
  $gt: 'gt',
  $gte: 'gte',
  $lt: 'lt',
  $lte: 'lte',
};

function invalid(message: string): never {
  throw new StoreError('invalid-query', message);
}

function checkScalar(entity: Entity, name: string, field: FieldSpec, value: unknown, op: string): Scalar {
  const where = `${entity} filter ${name}${op ? ` ${op}` : ''}`;
  switch (field.type) {
    case 'key':
      if (!isKey(value)) invalid(`${where} expects a key string`);
      return value;
    case 'int':
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) invalid(`${where} expects an integer`);
      return value;
    case 'bool':
      if (typeof value !== 'boolean') invalid(`${where} expects a boolean`);
      return value;
    case 'date':
      if (typeof value !== 'string' || !isInstant(value)) invalid(`${where} expects a valid date-time with an explicit offset`);
      return value;
    default:
      if (typeof value !== 'string') invalid(`${where} expects a string`);
      return value;
  }
}

/** A Camunda filter property value (exact value or advanced operator object) as a condition. */
export function compileCondition(entity: Entity, name: string, field: FieldSpec, value: unknown): Condition {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { eq: checkScalar(entity, name, field.type === 'list' ? { type: 'string' } : field, value, '') };
  const out: Record<string, unknown> = {};
  const scalarField: FieldSpec = field.type === 'list' ? { type: 'string' } : field;
  for (const [op, operand] of Object.entries(value)) {
    const target = OPS[op];
    if (!target) invalid(`${entity} filter ${name} has an unknown operator ${op}`);
    if (target === 'exists') {
      if (typeof operand !== 'boolean') invalid(`${entity} filter ${name} $exists expects a boolean`);
      out.exists = operand;
    } else if (target === 'in' || target === 'notIn') {
      if (!Array.isArray(operand)) invalid(`${entity} filter ${name} ${op} expects an array`);
      out[target] = operand.map((v) => checkScalar(entity, name, scalarField, v, op));
    } else if (target === 'like') {
      if (typeof operand !== 'string') invalid(`${entity} filter ${name} $like expects a string`);
      if (field.type !== 'string' && field.type !== 'value' && field.type !== 'list' && field.type !== 'key') invalid(`${entity} filter ${name} does not support $like`);
      out.like = operand;
    } else {
      if ((target === 'gt' || target === 'gte' || target === 'lt' || target === 'lte') && !['int', 'date', 'key', 'value'].includes(field.type)) {
        invalid(`${entity} filter ${name} does not support ${op}`);
      }
      out[target] = checkScalar(entity, name, scalarField, operand, op);
    }
  }
  return out as Condition;
}

type Virtual = (entity: Entity, value: unknown) => Predicate | undefined;

function fieldOf(entity: Entity, name: string): FieldSpec {
  const field = entitySpec(entity).fields[name];
  if (!field) invalid(`${entity} has no field ${name}`);
  return field;
}

function plainField(entity: Entity, name: string, value: unknown): Predicate | undefined {
  if (value === null || value === undefined) return undefined;
  const field = fieldOf(entity, name);
  if (field.type === 'json') invalid(`${entity} filter ${name} is not filterable`);
  if (field.type === 'list' && Array.isArray(value)) {
    if (!value.every((v) => typeof v === 'string')) invalid(`${entity} filter ${name} expects strings`);
    return { kind: 'containsAll', field: name, values: value as string[] };
  }
  return { kind: 'field', field: name, cond: compileCondition(entity, name, field, value) };
}

const latestVersion =
  (idField: string): Virtual =>
  (_entity, value) => {
    if (typeof value !== 'boolean') invalid('isLatestVersion expects a boolean');
    return value ? { kind: 'latest', group: [idField, 'tenantId'], version: 'version' } : undefined;
  };

const renamed =
  (target: string): Virtual =>
  (entity, value) =>
    plainField(entity, target, value);

/** Variable value filters (`variables`, `processInstanceVariables`, `localVariables`): each item an exists test. */
const variableFilter =
  (local: string, remote: string): Virtual =>
  (_entity, value) => {
    if (!Array.isArray(value)) invalid('variable filters expect an array');
    const items = value.map((item): Predicate => {
      if (item === null || typeof item !== 'object' || typeof (item as { name?: unknown }).name !== 'string') invalid('a variable filter needs a name');
      const { name, value: valueFilter } = item as { name: string; value?: unknown };
      const byName: Predicate = { kind: 'field', field: 'name', cond: { eq: name } };
      const cond = valueFilter === undefined ? undefined : compileCondition('variable', 'value', fieldOf('variable', 'value'), valueFilter);
      if (cond?.exists === false) return { kind: 'not', item: { kind: 'related', entity: 'variable', on: [[local, remote]], where: byName } };
      const where: Predicate = cond ? { kind: 'and', items: [byName, { kind: 'field', field: 'value', cond }] } : byName;
      return { kind: 'related', entity: 'variable', on: [[local, remote]], where };
    });
    return { kind: 'and', items };
  };

const relatedField =
  (related: Entity, remoteField: string): Virtual =>
  (_entity, value) => {
    const where = plainField(related, remoteField, value);
    return where ? { kind: 'related', entity: related, on: [['processInstanceKey', 'processInstanceKey']], where } : undefined;
  };

const VIRTUAL: Partial<Record<Entity, Readonly<Record<string, Virtual>>>> = {
  // `deploymentKey` is filterable on resources but not part of the response item.
  resource: { deploymentKey: (entity, value) => plainField(entity, 'deploymentKey', value) },
  processDefinition: { isLatestVersion: latestVersion('processDefinitionId') },
  decisionDefinition: { isLatestVersion: latestVersion('decisionDefinitionId') },
  elementInstance: { elementInstanceScopeKey: renamed('flowScopeKey') },
  userTask: {
    candidateGroup: renamed('candidateGroups'),
    candidateUser: renamed('candidateUsers'),
    processInstanceVariables: variableFilter('processInstanceKey', 'processInstanceKey'),
    localVariables: variableFilter('elementInstanceKey', 'scopeKey'),
  },
  processInstance: {
    variables: variableFilter('processInstanceKey', 'processInstanceKey'),
    errorMessage: relatedField('incident', 'errorMessage'),
    incidentErrorHashCode: relatedField('incident', 'errorHashCode'),
    hasRetriesLeft: (_entity, value) => {
      if (typeof value !== 'boolean') invalid('hasRetriesLeft expects a boolean');
      const related: Predicate = {
        kind: 'related',
        entity: 'job',
        on: [['processInstanceKey', 'processInstanceKey']],
        where: { kind: 'field', field: 'hasFailedWithRetriesLeft', cond: { eq: true } },
      };
      return value ? related : { kind: 'not', item: related };
    },
    batchOperationId: renamed('batchOperationIds'),
    batchOperationKey: renamed('batchOperationIds'),
  },
  batchOperation: {
    operationType: renamed('batchOperationType'),
  },
};

/** Process instance filters that test one element instance together. */
const ELEMENT_INSTANCE_GROUP: Readonly<Record<string, string>> = { elementId: 'elementId', elementInstanceState: 'state', hasElementInstanceIncident: 'hasIncident' };

function compileFields(entity: Entity, filter: Readonly<Record<string, unknown>>): Predicate[] {
  const items: Predicate[] = [];
  const grouped: Predicate[] = [];
  const virtual = VIRTUAL[entity] ?? {};
  for (const [name, value] of Object.entries(filter)) {
    if (name === '$or') continue;
    if (value === undefined || value === null) continue;
    if (entity === 'processInstance' && Object.hasOwn(ELEMENT_INSTANCE_GROUP, name)) {
      const p = plainField('elementInstance', ELEMENT_INSTANCE_GROUP[name], value);
      if (p) grouped.push(p);
      continue;
    }
    const v = virtual[name];
    const p = v ? v(entity, value) : fieldOf(entity, name).internal ? invalid(`${entity} has no filter ${name}`) : plainField(entity, name, value);
    if (p) items.push(p);
  }
  if (grouped.length > 0) items.push({ kind: 'related', entity: 'elementInstance', on: [['processInstanceKey', 'processInstanceKey']], where: { kind: 'and', items: grouped } });
  return items;
}

export function compileFilter(entity: Entity, filter: Readonly<Record<string, unknown>> | undefined): Predicate {
  if (filter === undefined || filter === null) return { kind: 'all' };
  if (typeof filter !== 'object' || Array.isArray(filter)) invalid(`${entity} filter must be an object`);
  const items = compileFields(entity, filter);
  const or = filter.$or;
  if (or !== undefined) {
    if (!Array.isArray(or)) invalid('$or expects an array');
    const branches = or.map((branch): Predicate => {
      if (branch === null || typeof branch !== 'object' || Array.isArray(branch)) invalid('$or items must be objects');
      if (Object.hasOwn(branch, '$or')) invalid('$or cannot nest');
      const parts = compileFields(entity, branch as Record<string, unknown>);
      return parts.length === 0 ? { kind: 'all' } : { kind: 'and', items: parts };
    });
    // As in Camunda, an empty $or is no condition.
    if (branches.length > 0) items.push({ kind: 'or', items: branches });
  }
  return items.length === 0 ? { kind: 'all' } : items.length === 1 ? items[0] : { kind: 'and', items };
}

export function compileSort(entity: Entity, sort: CamundaSearchBody['sort']): SortSpec[] {
  const spec = entitySpec(entity);
  const out: SortSpec[] = [];
  if (sort !== undefined) {
    if (!Array.isArray(sort)) invalid('sort must be an array');
    for (const item of sort) {
      if (item === null || typeof item !== 'object' || typeof item.field !== 'string') invalid('a sort item needs a field');
      if (!spec.sortable.includes(item.field)) invalid(`${entity} cannot sort by ${item.field}`);
      const order = item.order ?? 'ASC';
      if (order !== 'ASC' && order !== 'DESC') invalid('sort order must be ASC or DESC');
      if (!out.some((s) => s.field === item.field)) out.push({ field: item.field, order });
    }
  }
  if (!out.some((s) => s.field === spec.key)) out.push({ field: spec.key, order: 'ASC' });
  return out;
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** JSON with 64-bit integers written exactly: key values are emitted as bare integer literals. */
function encodeValues(entity: Entity, sort: readonly SortSpec[], values: SortValues): string {
  const spec = entitySpec(entity);
  const parts = values.map((value, i) => {
    if (value === null) return 'null';
    const type = spec.fields[sort[i].field].type;
    if (type === 'key') return String(value);
    if (type === 'date') return JSON.stringify(new Date(parseInstant(String(value))).toISOString());
    if (type === 'bool') return value ? '1' : '0';
    return JSON.stringify(value);
  });
  return Buffer.from(`[${parts.join(',')}]`, 'utf8').toString('base64');
}

export function sortValues(row: Readonly<Record<string, unknown>>, sort: readonly SortSpec[]): SortValues {
  return sort.map((s) => (row[s.field] ?? null) as SortValues[number]);
}

export function encodeCursor(entity: Entity, sort: readonly SortSpec[], row: EntityRow<Entity>): string {
  return encodeValues(entity, sort, sortValues(row, sort));
}

/** Decode a cursor to comparable sort values. Dates come back as ISO strings, booleans as booleans. */
export function decodeCursor(entity: Entity, sort: readonly SortSpec[], cursor: unknown): SortValues {
  const bad = (): never => {
    throw new StoreError('invalid-cursor', 'the cursor is not valid for this query');
  };
  if (typeof cursor !== 'string' || cursor.length === 0 || !BASE64.test(cursor)) bad();
  const text = Buffer.from(cursor as string, 'base64').toString('utf8');
  // Cursors this module writes hold only scalars; an object or a float is never valid.
  if (/[{}]/.test(text.replace(/"(?:[^"\\]|\\.)*"/g, '""'))) bad();
  // Protect 64-bit integers from JSON number rounding: quote every bare integer literal before parsing.
  const quoted = text.replace(/("(?:[^"\\]|\\.)*")|(-?\d+)(?=[,\]])/g, (_m, str, num) => (str ? str : `{"n":"${num}"}`));
  let raw: unknown;
  try {
    raw = JSON.parse(quoted);
  } catch {
    bad();
  }
  if (!Array.isArray(raw) || raw.length !== sort.length) bad();
  const spec = entitySpec(entity);
  return (raw as unknown[]).map((value, i) => {
    const field = spec.fields[sort[i].field];
    if (value === null) return field.nullable || field.internal ? null : bad();
    const type = field.type;
    const num = typeof value === 'object' && typeof (value as { n?: unknown }).n === 'string' ? (value as { n: string }).n : undefined;
    if (type === 'key') return num !== undefined && isKey(num) ? num : bad();
    if (type === 'int') return num !== undefined && Number.isSafeInteger(Number(num)) ? Number(num) : bad();
    if (type === 'date') return typeof value === 'string' && isInstant(value) ? new Date(parseInstant(value)).toISOString() : bad();
    if (type === 'bool') return num === '1' ? true : num === '0' ? false : bad();
    if (typeof value === 'string') return value;
    return bad();
  });
}

export function compilePage(entity: Entity, sort: readonly SortSpec[], page: CamundaSearchBody['page']): PageSpec {
  const p = page ?? {};
  if (typeof p !== 'object' || Array.isArray(p)) invalid('page must be an object');
  const limit = p.limit ?? DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 0 || limit > MAX_LIMIT) invalid(`page limit must be an integer from 0 to ${MAX_LIMIT}`);
  const cursors = (p.after !== undefined ? 1 : 0) + (p.before !== undefined ? 1 : 0);
  if (cursors > 1 || (cursors === 1 && p.from !== undefined)) invalid('page takes from, after or before, not several');
  if (p.after !== undefined) return { mode: 'after', values: decodeCursor(entity, sort, p.after), limit };
  if (p.before !== undefined) return { mode: 'before', values: decodeCursor(entity, sort, p.before), limit };
  const from = p.from ?? 0;
  if (!Number.isInteger(from) || from < 0) invalid('page from must be a non-negative integer');
  return { mode: 'offset', from, limit };
}

export interface CompileOptions {
  /** rice-flow text search, ANDed with the Camunda filter. */
  readonly text?: TextQuery;
  /** Restrict to these tenants (from the caller's principal), ANDed with the filter. */
  readonly tenantIds?: readonly string[];
}

export function compileTextPredicate(entity: Entity, text: TextQuery): Extract<Predicate, { kind: 'text' }> {
  const spec = entitySpec(entity);
  const mode: TextMode = text.mode ?? 'match';
  if (!['match', 'prefix', 'substring', 'fuzzy', 'phonetic'].includes(mode)) invalid(`unknown text mode ${mode}`);
  if (typeof text.query !== 'string' || text.query.trim().length === 0) invalid('text query must not be empty');
  const fields = text.fields ?? spec.text;
  if (fields.length === 0) invalid(`${entity} has no text fields`);
  for (const f of fields) if (!spec.text.includes(f)) invalid(`${entity}.${f} is not a text field`);
  if (text.language !== undefined && (typeof text.language !== 'string' || !/^[a-z_]+$/.test(text.language))) invalid('text language must be a configuration name');
  if (text.language !== undefined && text.language !== 'simple' && mode !== 'match' && mode !== 'prefix') invalid('a text language applies to match and prefix only');
  // A word query with no terms matches nothing in both ordinary and ranked search.
  if (mode === 'substring' && normalizeText(text.query) === '') return { kind: 'text', query: '', mode: 'match', fields };
  return text.language === undefined || text.language === 'simple'
    ? { kind: 'text', query: text.query, mode, fields }
    : { kind: 'text', query: text.query, mode, fields, language: text.language };
}

export function compileRankedQuery(entity: Entity, query: RankedTextQuery) {
  const predicate = compileTextPredicate(entity, query);
  const { limit = 10, from = 0 } = query;
  if (!Number.isSafeInteger(limit) || limit < 0 || !Number.isSafeInteger(from) || from < 0) invalid('rank limit and from must be non-negative integers');
  return { predicate, limit, from };
}

export function compileCamundaQuery(entity: Entity, body: CamundaSearchBody | undefined, options: CompileOptions = {}): NormalizedQuery {
  const b = body ?? {};
  if (typeof b !== 'object' || Array.isArray(b)) invalid('search body must be an object');
  const sort = compileSort(entity, b.sort);
  const items: Predicate[] = [];
  const where = compileFilter(entity, b.filter);
  if (where.kind !== 'all') items.push(where);
  if (options.text) items.push(compileTextPredicate(entity, options.text));
  if (options.tenantIds) items.push({ kind: 'field', field: 'tenantId', cond: { in: [...options.tenantIds] } });
  return {
    where: items.length === 0 ? { kind: 'all' } : items.length === 1 ? items[0] : { kind: 'and', items },
    sort,
    page: compilePage(entity, sort, b.page),
    totalCap: TOTAL_CAP,
  };
}

export function formatCamundaPage<E extends Entity>(entity: E, query: NormalizedQuery, result: BackendPage<E>): CamundaSearchResult {
  const rows = result.rows;
  return {
    items: rows.map((row) => toCamundaItem(entity, row)),
    page: {
      totalItems: result.total,
      hasMoreTotalItems: result.capped,
      startCursor: rows.length > 0 ? encodeCursor(entity, query.sort, rows[0] as EntityRow<Entity>) : null,
      endCursor: rows.length > 0 ? encodeCursor(entity, query.sort, rows[rows.length - 1] as EntityRow<Entity>) : null,
    },
  };
}
