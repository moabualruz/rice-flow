// Normalized query to SQL over `rf_entity`, holding the semantics of `query.ts` exactly: `COLLATE "C"` for code point
// order, `IS DISTINCT FROM` for missing values, `NULLS LAST` both ways, keyset paging over the full sort tuple.
import { type Entity, entitySpec, type FieldSpec } from '../entities.js';
import { StoreError } from '../errors.js';
import type { AggregateSpec, Condition, NormalizedQuery, Predicate, Scalar, SortSpec, SortValues } from '../query.js';
import { JSON_NUMBER, words } from '../semantics.js';

export class Params {
  readonly values: unknown[] = [];
  add(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }
}

function fieldSpec(entity: Entity, field: string): FieldSpec {
  const spec = entitySpec(entity).fields[field];
  if (!spec) throw new StoreError('invalid-query', `${entity} has no field ${field}`);
  return spec;
}

/** Field names come from the schema; quote them as SQL string literals anyway. */
function lit(name: string): string {
  return `'${name.replace(/'/g, "''")}'`;
}

export function rawExpr(alias: string, field: string, entity?: Entity): string {
  if (entity) {
    const spec = entitySpec(entity);
    if (field === spec.instanceField) return `${alias}.process_instance_key`;
    if (field === spec.key) return `${alias}.key`;
  }
  return `${alias}.data->>${lit(field)}`;
}

// Cut before the cast. PostgreSQL can round a longer fraction into the next millisecond.
export function instantSql(S: string, raw: string): string {
  return `${S}.rf_instant(regexp_replace(${raw}, '([.][0-9]{3})[0-9]+', '\\1'))`;
}

/** The typed, comparable expression of a scalar field. */
export function typedExpr(S: string, alias: string, field: string, spec: FieldSpec, entity: Entity): string {
  const raw = field === entitySpec(entity).key ? `${alias}.key` : rawExpr(alias, field, entity);
  switch (spec.type) {
    case 'key':
      return `(${raw})::numeric`;
    case 'int':
      return `(${raw})::bigint`;
    case 'bool':
      return `(${raw})::boolean`;
    case 'date':
      return instantSql(S, raw);
    default:
      return `(${raw}) COLLATE "C"`;
  }
}

function typedParam(S: string, params: Params, spec: FieldSpec, value: Scalar): string {
  switch (spec.type) {
    case 'key':
      return `${params.add(String(value))}::numeric`;
    case 'int':
      return `${params.add(value)}::bigint`;
    case 'bool':
      return `${params.add(value)}::boolean`;
    case 'date':
      return instantSql(S, params.add(String(value)));
    default:
      return `${params.add(String(value))}::text COLLATE "C"`;
  }
}

function arrayParam(S: string, params: Params, spec: FieldSpec, values: readonly Scalar[]): string {
  switch (spec.type) {
    case 'key':
      return `${params.add(values.map(String))}::numeric[]`;
    case 'int':
      return `${params.add(values)}::bigint[]`;
    case 'bool':
      return `${params.add(values)}::boolean[]`;
    case 'date':
      return `ARRAY(SELECT ${instantSql(S, 'v')} FROM unnest(${params.add(values.map(String))}::text[]) v)`;
    default:
      return `${params.add(values.map(String))}::text[]`;
  }
}

/** A Camunda like pattern as a SQL LIKE pattern with backslash escape. */
export function likePattern(pattern: string): string {
  let out = '';
  const chars = Array.from(pattern);
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (c === '\\' && i + 1 < chars.length && (chars[i + 1] === '*' || chars[i + 1] === '?' || chars[i + 1] === '\\')) {
      const n = chars[++i];
      out += n === '\\' ? '\\\\' : n;
    } else if (c === '*') out += '%';
    else if (c === '?') out += '_';
    else if (c === '%' || c === '_' || c === '\\') out += `\\${c}`;
    else out += c;
  }
  return out;
}

const RANGE: readonly [keyof Condition, string][] = [
  ['gt', '>'],
  ['gte', '>='],
  ['lt', '<'],
  ['lte', '<='],
];

function scalarCondition(S: string, params: Params, alias: string, entity: Entity, field: string, spec: FieldSpec, cond: Condition): string[] {
  const e = typedExpr(S, alias, field, spec, entity);
  const raw = rawExpr(alias, field, entity);
  const parts: string[] = [];
  if (cond.exists !== undefined) parts.push(cond.exists ? `${raw} IS NOT NULL` : `${raw} IS NULL`);
  // Validated keys have one decimal spelling. Equality can use the text index, ranges stay numeric.
  const instance = field === entitySpec(entity).instanceField;
  if (cond.eq !== undefined) parts.push(instance ? `${raw} = ${params.add(String(cond.eq))}::text` : `${e} = ${typedParam(S, params, spec, cond.eq)}`);
  if (cond.neq !== undefined) parts.push(`${e} IS DISTINCT FROM ${typedParam(S, params, spec, cond.neq)}`);
  if (cond.in !== undefined) parts.push(instance ? `${raw} = ANY(${params.add(cond.in.map(String))}::text[])` : `${e} = ANY(${arrayParam(S, params, spec, cond.in)})`);
  if (cond.notIn !== undefined) parts.push(`(${raw} IS NULL OR NOT (${e} = ANY(${arrayParam(S, params, spec, cond.notIn)})))`);
  if (cond.like !== undefined) parts.push(`(${raw}) COLLATE "C" LIKE ${params.add(likePattern(cond.like))} ESCAPE '\\'`);
  for (const [name, op] of RANGE) {
    const v = cond[name];
    if (v === undefined) continue;
    if (spec.type === 'value' && JSON_NUMBER.test(String(v))) {
      // A numeric operand matches only numeric values, compared exactly as numeric.
      parts.push(`CASE WHEN ${raw} ~ ${params.add(JSON_NUMBER.source)} THEN (${raw})::numeric ${op} ${params.add(String(v))}::numeric ELSE false END`);
    } else parts.push(`${e} ${op} ${typedParam(S, params, spec, v as Scalar)}`);
  }
  return parts;
}

function listCondition(params: Params, alias: string, field: string, cond: Condition): string[] {
  const arr = `coalesce(${alias}.data->${lit(field)}, '[]'::jsonb)`;
  const parts: string[] = [];
  const elem = (test: string) => `EXISTS (SELECT 1 FROM jsonb_array_elements_text(${arr}) AS el(v) WHERE ${test})`;
  if (cond.exists !== undefined) parts.push(cond.exists ? `jsonb_array_length(${arr}) > 0` : `jsonb_array_length(${arr}) = 0`);
  if (cond.neq !== undefined) parts.push(`NOT (${arr} ? ${params.add(String(cond.neq))})`);
  if (cond.notIn !== undefined) parts.push(`NOT (${arr} ?| ${params.add(cond.notIn.map(String))}::text[])`);
  const positive: string[] = [];
  if (cond.eq !== undefined) positive.push(`el.v COLLATE "C" = ${params.add(String(cond.eq))}`);
  if (cond.in !== undefined) positive.push(`el.v = ANY(${params.add(cond.in.map(String))}::text[])`);
  if (cond.like !== undefined) positive.push(`el.v COLLATE "C" LIKE ${params.add(likePattern(cond.like))} ESCAPE '\\'`);
  for (const [name, op] of RANGE) {
    const v = cond[name];
    if (v !== undefined) positive.push(`el.v COLLATE "C" ${op} ${params.add(String(v))}`);
  }
  if (positive.length > 0) parts.push(elem(positive.join(' AND ')));
  return parts;
}

export interface TextColumns {
  /** True when the predicate reads the entity's full text field set, so stored indexed columns apply. */
  readonly stored: boolean;
  readonly text: string;
}

function textSource(alias: string, entity: Entity, fields: readonly string[]): TextColumns {
  const all = entitySpec(entity).text;
  const stored = fields.length === all.length && fields.every((f, i) => f === all[i]);
  return { stored, text: stored ? `${alias}.search_text` : `concat_ws(' ', ${fields.map((f) => rawExpr(alias, f)).join(', ')})` };
}

const QUERY_WORDS = (S: string, q: string) => `regexp_split_to_table(${S}.rf_words(${q}), ' ') AS qw(w)`;

export function textPredicate(S: string, params: Params, alias: string, entity: Entity, p: Extract<Predicate, { kind: 'text' }>): string {
  const language = p.language;
  const src = textSource(alias, entity, p.fields);
  // A query with no words matches nothing; without this guard a null tsquery would turn NOT(...) into null.
  if ((p.mode === 'match' || p.mode === 'prefix') && words(p.query).length === 0) return 'FALSE';
  // Allocated on first use only: a parameter the SQL never references has no type and PostgreSQL refuses it.
  let qParam: string | undefined;
  const q = () => (qParam ??= params.add(p.query));
  switch (p.mode) {
    case 'match':
    case 'prefix': {
      if (language) {
        const tsv = src.stored ? `${alias}.search_tsv_lang` : `to_tsvector('${language}'::regconfig, ${S}.rf_fold(${src.text}))`;
        // The query text is built here from the same word split as the reference, so PostgreSQL sees a constant tsquery and
        // can use the language GIN index (a subquery would hide it from the planner).
        const terms = words(p.query).map((w) => (p.mode === 'prefix' ? `${w}:*` : w));
        return `${tsv} @@ to_tsquery('${language}'::regconfig, ${params.add(terms.join(' & '))})`;
      }
      const tsv = src.stored ? `${alias}.search_tsv` : `to_tsvector('simple'::regconfig, ${S}.rf_words(${src.text}))`;
      return `${tsv} @@ ${S}.rf_tsquery(${q()}, ${p.mode === 'prefix'})`;
    }
    case 'substring': {
      // The needle must occur inside one field, never across the boundary of two. The stored folded column (trigram
      // indexed) prefilters; the per-field test decides.
      const needle = `'%' || ${S}.rf_like_escape(${S}.rf_fold(${q()})) || '%'`;
      const perField = p.fields.map((f) => `${S}.rf_fold(${rawExpr(alias, f)}) LIKE ${needle} ESCAPE '\\'`).join(' OR ');
      return src.stored ? `(${alias}.search_fold LIKE ${needle} ESCAPE '\\' AND (${perField}))` : `(${perField})`;
    }
    case 'fuzzy':
      return `(EXISTS (SELECT 1 FROM ${QUERY_WORDS(S, q())} WHERE qw.w <> '') AND NOT EXISTS (SELECT 1 FROM ${QUERY_WORDS(S, q())} WHERE qw.w <> '' AND NOT EXISTS (
        SELECT 1 FROM regexp_split_to_table(${S}.rf_words(${src.text}), ' ') AS vw(w)
        WHERE vw.w <> '' AND char_length(vw.w) < 256 AND char_length(qw.w) < 256
          AND public.levenshtein(vw.w, qw.w) <= CASE WHEN char_length(qw.w) <= 2 THEN 0 WHEN char_length(qw.w) <= 5 THEN 1 ELSE 2 END)))`;
    case 'phonetic': {
      const codes = src.stored ? `${alias}.search_soundex` : `${S}.rf_soundex_codes(${src.text})`;
      return `(EXISTS (SELECT 1 FROM ${QUERY_WORDS(S, q())} WHERE qw.w <> '')
        AND NOT EXISTS (SELECT 1 FROM ${QUERY_WORDS(S, q())} WHERE qw.w <> '' AND public.soundex(qw.w) = '')
        AND ${codes} @> ARRAY(SELECT public.soundex(qw.w) FROM ${QUERY_WORDS(S, q())} WHERE qw.w <> ''))`;
    }
  }
}

let aliasSeq = 0;

export function predicateSql(S: string, params: Params, alias: string, entity: Entity, p: Predicate): string {
  switch (p.kind) {
    case 'all':
      return 'TRUE';
    case 'and':
      return p.items.length === 0 ? 'TRUE' : `(${p.items.map((i) => predicateSql(S, params, alias, entity, i)).join(' AND ')})`;
    case 'or':
      return p.items.length === 0 ? 'FALSE' : `(${p.items.map((i) => predicateSql(S, params, alias, entity, i)).join(' OR ')})`;
    case 'not':
      // Two-valued: a missing field makes a comparison NULL in SQL, and NOT NULL is NULL; the reference treats it as false.
      return `NOT coalesce(${predicateSql(S, params, alias, entity, p.item)}, false)`;
    case 'field': {
      const spec = fieldSpec(entity, p.field);
      if (spec.type === 'json') throw new StoreError('invalid-query', `${entity}.${p.field} is not filterable`);
      const parts = spec.type === 'list' ? listCondition(params, alias, p.field, p.cond) : scalarCondition(S, params, alias, entity, p.field, spec, p.cond);
      return parts.length === 0 ? 'TRUE' : `(${parts.join(' AND ')})`;
    }
    case 'containsAll':
      fieldSpec(entity, p.field);
      return `coalesce(${alias}.data->${lit(p.field)}, '[]'::jsonb) @> ${params.add(JSON.stringify(p.values))}::jsonb`;
    case 'related': {
      const r = `r${++aliasSeq}`;
      const on = p.on.map(([local, remote]) => `${rawExpr(r, remote, p.entity)} = ${rawExpr(alias, local, entity)}`).join(' AND ');
      return `EXISTS (SELECT 1 FROM ${S}.rf_entity ${r} WHERE ${r}.entity = ${params.add(p.entity)} AND ${on} AND ${predicateSql(S, params, r, p.entity, p.where)})`;
    }
    case 'latest': {
      const o = `l${++aliasSeq}`;
      const group = p.group.map((g) => `${rawExpr(o, g)} IS NOT DISTINCT FROM ${rawExpr(alias, g)}`).join(' AND ');
      return `NOT EXISTS (SELECT 1 FROM ${S}.rf_entity ${o} WHERE ${o}.entity = ${alias}.entity AND ${group} AND (${rawExpr(o, p.version)})::bigint > (${rawExpr(alias, p.version)})::bigint)`;
    }
    case 'text':
      return textPredicate(S, params, alias, entity, p);
  }
}

function orderBy(S: string, alias: string, entity: Entity, sort: readonly SortSpec[], reverse: boolean): string {
  return sort
    .map((s) => {
      const asc = (s.order === 'ASC') !== reverse;
      return `${typedExpr(S, alias, s.field, fieldSpec(entity, s.field), entity)} ${asc ? 'ASC' : 'DESC'} NULLS ${reverse ? 'FIRST' : 'LAST'}`;
    })
    .join(', ');
}

/** Rows strictly after (or before) the cursor tuple in the nulls-last order. */
function keyset(S: string, params: Params, alias: string, entity: Entity, sort: readonly SortSpec[], values: SortValues, after: boolean): string {
  const branches: string[] = [];
  for (let i = 0; i < sort.length; i++) {
    // After a null (nulls sort last) nothing follows at this position: skip the branch before allocating any parameter,
    // so no unused (untyped) parameter reaches PostgreSQL.
    if (after && values[i] === null) continue;
    const parts: string[] = [];
    for (let j = 0; j < i; j++) {
      const spec = fieldSpec(entity, sort[j].field);
      const v = values[j];
      parts.push(v === null ? `${rawExpr(alias, sort[j].field, entity)} IS NULL` : `${typedExpr(S, alias, sort[j].field, spec, entity)} = ${typedParam(S, params, spec, v)}`);
    }
    const spec = fieldSpec(entity, sort[i].field);
    const e = typedExpr(S, alias, sort[i].field, spec, entity);
    const raw = rawExpr(alias, sort[i].field, entity);
    const v = values[i];
    const greater = (sort[i].order === 'ASC') === after;
    if (after) {
      parts.push(`(${e} ${greater ? '>' : '<'} ${typedParam(S, params, spec, v as Scalar)} OR ${raw} IS NULL)`);
    } else {
      parts.push(v === null ? `${raw} IS NOT NULL` : `${e} ${greater ? '>' : '<'} ${typedParam(S, params, spec, v)}`);
    }
    branches.push(`(${parts.join(' AND ')})`);
  }
  return branches.length === 0 ? 'FALSE' : `(${branches.join(' OR ')})`;
}

export interface CompiledSearch {
  readonly rows: { text: string; values: unknown[] };
  readonly count: { text: string; values: unknown[] };
  readonly reverse: boolean;
}

export function compileSearch(S: string, entity: Entity, query: NormalizedQuery): CompiledSearch {
  const where = new Params();
  const base = `t.entity = ${where.add(entity)} AND ${predicateSql(S, where, 't', entity, query.where)}`;
  const count = {
    text: `SELECT count(*)::int AS n FROM (SELECT 1 FROM ${S}.rf_entity t WHERE ${base} LIMIT ${query.totalCap + 1}) AS c`,
    values: [...where.values],
  };
  const page = query.page;
  const rowsParams = new Params();
  rowsParams.values.push(...where.values);
  let cond = base;
  let reverse = false;
  let tail: string;
  if (page.mode === 'offset') {
    tail = `ORDER BY ${orderBy(S, 't', entity, query.sort, false)} LIMIT ${page.limit} OFFSET ${page.from}`;
  } else {
    reverse = page.mode === 'before';
    cond = `${base} AND ${keyset(S, rowsParams, 't', entity, query.sort, page.values, page.mode === 'after')}`;
    tail = `ORDER BY ${orderBy(S, 't', entity, query.sort, reverse)} LIMIT ${page.limit}`;
  }
  return { rows: { text: `SELECT t.data FROM ${S}.rf_entity t WHERE ${cond} ${tail}`, values: rowsParams.values }, count, reverse };
}

/** A grouped count as SQL: typed group expressions, an exact distinct count and the latest date per group. */
export function compileAggregate(S: string, entity: Entity, spec: AggregateSpec): { text: string; values: unknown[] } {
  const params = new Params();
  const where = `t.entity = ${params.add(entity)} AND ${predicateSql(S, params, 't', entity, spec.where)}`;
  const value = (f: string) => (fieldSpec(entity, f).type === 'date' ? instantSql(S, rawExpr('t', f)) : rawExpr('t', f));
  const groups = spec.groupBy.map(value);
  if (spec.bucket) {
    const ms = params.add(spec.bucket.ms);
    groups.push(
      `to_char(to_timestamp(floor(extract(epoch from ${value(spec.bucket.field)}) * 1000 / ${ms}::bigint) * ${ms}::bigint / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
    );
  }
  const select = groups.map((g, i) => `${g} AS g${i}`);
  select.push('count(*)::bigint AS n');
  if (spec.distinct) select.push(`count(DISTINCT ${value(spec.distinct)})::bigint AS d`);
  if (spec.latest) select.push(`max(${value(spec.latest)}) AS latest`);
  const bucketFilter = spec.bucket ? ` AND ${rawExpr('t', spec.bucket.field)} IS NOT NULL` : '';
  const groupBy = groups.length > 0 ? ` GROUP BY ${groups.map((_, i) => i + 1).join(', ')}` : '';
  return { text: `SELECT ${select.join(', ')} FROM ${S}.rf_entity t WHERE ${where}${bucketFilter}${groupBy} LIMIT ${spec.limit + 1}`, values: params.values };
}
