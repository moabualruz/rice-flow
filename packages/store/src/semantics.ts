// Reference semantics in TypeScript: value comparison, condition matching, like patterns and text normalization. The
// memory backend runs them directly; the PostgreSQL and OpenSearch backends translate the same rules, and the shared
// contract suite holds all three to them.
import type { EntitySpec, FieldSpec, FieldType } from './entities.js';
import { StoreError } from './errors.js';
import { compareKeys } from './keys.js';
import type { Condition, Scalar } from './query.js';
import { parseInstant } from './rows.js';

/** Keep at most limit UTF-16 units without splitting a supplementary character. */
export function textPrefix(value: string, limit: number): string {
  if (value.length <= limit) return value;
  return value.slice(0, (value.codePointAt(limit - 1) ?? 0) > 0xffff ? limit - 1 : limit);
}

/** Compare by Unicode code point (UTF-8 byte order), as PostgreSQL `COLLATE "C"` and OpenSearch keyword sort do. */
export function compareCodePoints(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const p = x[i].codePointAt(0) ?? 0;
    const q = y[i].codePointAt(0) ?? 0;
    if (p !== q) return p < q ? -1 : 1;
  }
  return x.length === y.length ? 0 : x.length < y.length ? -1 : 1;
}

/** Compare two non-null scalars of one field type. */
export function compareScalars(type: FieldType, a: Scalar, b: Scalar): number {
  switch (type) {
    case 'key':
      return compareKeys(String(a), String(b));
    case 'int':
      return Number(a) === Number(b) ? 0 : Number(a) < Number(b) ? -1 : 1;
    case 'bool':
      return a === b ? 0 : a === false ? -1 : 1;
    case 'date': {
      const x = parseInstant(String(a));
      const y = parseInstant(String(b));
      return x === y ? 0 : x < y ? -1 : 1;
    }
    default:
      return compareCodePoints(String(a), String(b));
  }
}

/** Break equal scores in the same key order used for paging. */
export function rankedOrder({ key, keyType }: EntitySpec) {
  type Hit = { score: number; row: object };
  const value = (hit: Hit) => String((hit.row as Record<string, unknown>)[key]);
  return (a: Hit, b: Hit) => b.score - a.score || compareScalars(keyType, value(a), value(b));
}

/** Sort comparison with null last in both directions. */
export function compareForSort(type: FieldType, a: Scalar | null | undefined, b: Scalar | null | undefined, order: 'ASC' | 'DESC'): number {
  const an = a === null || a === undefined;
  const bn = b === null || b === undefined;
  if (an || bn) return an && bn ? 0 : an ? 1 : -1;
  const c = compareScalars(type, a, b);
  return order === 'ASC' ? c : -c;
}

/** The regular expression for a Camunda like pattern: `*` any run, `?` one character, backslash escapes. */
export function likeToRegExp(pattern: string): RegExp {
  let source = '';
  const chars = Array.from(pattern);
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (c === '\\' && i + 1 < chars.length && (chars[i + 1] === '*' || chars[i + 1] === '?' || chars[i + 1] === '\\')) {
      source += escapeRegExp(chars[++i]);
    } else if (c === '*') source += '[\\s\\S]*';
    else if (c === '?') source += '[\\s\\S]';
    else source += escapeRegExp(c);
  }
  return new RegExp(`^${source}$`, 'u');
}

function escapeRegExp(c: string): string {
  return c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function scalarMatches(type: FieldType, value: Scalar, cond: Condition): boolean {
  if (cond.eq !== undefined && compareScalars(type, value, cond.eq) !== 0) return false;
  if (cond.in !== undefined && !cond.in.some((v) => compareScalars(type, value, v) === 0)) return false;
  if (cond.like !== undefined && !likeToRegExp(cond.like).test(String(value))) return false;
  if (type === 'value' && !rangeComparable(value, cond)) return false;
  if (cond.gt !== undefined && !(compareRange(type, value, cond.gt) > 0)) return false;
  if (cond.gte !== undefined && !(compareRange(type, value, cond.gte) >= 0)) return false;
  if (cond.lt !== undefined && !(compareRange(type, value, cond.lt) < 0)) return false;
  if (cond.lte !== undefined && !(compareRange(type, value, cond.lte) <= 0)) return false;
  return true;
}

const POSITIVE: readonly (keyof Condition)[] = ['eq', 'in', 'like', 'gt', 'gte', 'lt', 'lte'];

export function conditionMatches(field: FieldSpec, raw: unknown, cond: Condition): boolean {
  if (field.type === 'list') {
    const items = Array.isArray(raw) ? (raw as string[]) : [];
    if (cond.exists !== undefined && cond.exists !== items.length > 0) return false;
    if (cond.neq !== undefined && items.some((item) => item === cond.neq)) return false;
    if (cond.notIn !== undefined && items.some((item) => cond.notIn?.includes(item))) return false;
    const positive: Condition = Object.fromEntries(POSITIVE.filter((name) => cond[name] !== undefined).map((name) => [name, cond[name]]));
    if (Object.keys(positive).length === 0) return true;
    return items.some((item) => scalarMatches('string', item, positive));
  }
  const missing = raw === null || raw === undefined;
  if (cond.exists !== undefined && cond.exists === missing) return false;
  if (cond.neq !== undefined && !missing && compareScalars(field.type, raw as Scalar, cond.neq) === 0) return false;
  if (cond.notIn !== undefined && !missing && cond.notIn.some((v) => compareScalars(field.type, raw as Scalar, v) === 0)) return false;
  if (POSITIVE.some((name) => cond[name] !== undefined)) {
    if (missing) return false;
    return scalarMatches(field.type, raw as Scalar, cond);
  }
  return true;
}

// Text normalization shared by every backend: NFKD, combining marks removed (unaccent), lower case, words are maximal
// runs of letters and digits.
export function normalizeText(value: string): string {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

export function words(value: string): string[] {
  return normalizeText(value).match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Fuzzy edit budget per query word, as OpenSearch `fuzziness: AUTO`: 0 up to 2 characters, 1 up to 5, else 2. */
export function fuzzyBudget(word: string): number {
  const n = Array.from(word).length;
  return n <= 2 ? 0 : n <= 5 ? 1 : 2;
}

/** Levenshtein distance by code point, as fuzzystrmatch `levenshtein`. */
export function levenshtein(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  let prev = Array.from({ length: y.length + 1 }, (_, i) => i);
  for (let i = 1; i <= x.length; i++) {
    const row = [i];
    for (let j = 1; j <= y.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[y.length];
}

/** American Soundex, as fuzzystrmatch `soundex`: the first letter, then up to three digits; empty for no letters. */
export function soundex(word: string): string {
  const letters = normalizeText(word).replace(/[^a-z]/g, '');
  if (letters.length === 0) return '';
  const code: Record<string, string> = {
    b: '1',
    f: '1',
    p: '1',
    v: '1',
    c: '2',
    g: '2',
    j: '2',
    k: '2',
    q: '2',
    s: '2',
    x: '2',
    z: '2',
    d: '3',
    t: '3',
    l: '4',
    m: '5',
    n: '5',
    r: '6',
  };
  let out = letters[0].toUpperCase();
  let last = code[letters[0]] ?? '';
  for (const c of letters.slice(1)) {
    const digit = code[c] ?? '';
    if (digit && digit !== last) out += digit;
    if (c !== 'h' && c !== 'w') last = digit;
    if (out.length === 4) break;
  }
  return out.padEnd(4, '0');
}

export type TextMatcher = (values: readonly string[]) => boolean;

/** The reference text matcher for one query and mode. */
export function textMatcher(query: string, mode: import('./query.js').TextMode): TextMatcher {
  const terms = words(query);
  if (mode === 'substring') {
    const needle = normalizeText(query);
    return (values) => values.some((v) => normalizeText(v).includes(needle));
  }
  if (terms.length === 0) return () => false;
  return (values) => {
    const ws = values.flatMap(words);
    switch (mode) {
      case 'match':
        return terms.every((t) => ws.includes(t));
      case 'prefix':
        return terms.every((t) => ws.some((w) => w.startsWith(t)));
      case 'fuzzy':
        return terms.every((t) => ws.some((w) => levenshtein(w, t) <= fuzzyBudget(t)));
      case 'phonetic': {
        const codes = new Set(ws.map(soundex));
        return terms.every((t) => soundex(t) !== '' && codes.has(soundex(t)));
      }
      default:
        return false;
    }
  };
}

/** A JSON number literal, as a variable value holds it. */
export const JSON_NUMBER = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/;

/** Exact comparison of two JSON number literals (no binary rounding), as PostgreSQL `numeric` compares them. */
export function compareDecimal(a: string, b: string): number {
  // value = 0.digits x 10^exp, digits without leading or trailing zeros.
  const norm = (s: string): { sign: number; digits: string; exp: number } => {
    const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(s) as RegExpExecArray;
    const all = m[2] + (m[3] ?? '');
    const lead = all.length - all.replace(/^0+/, '').length;
    const digits = all.slice(lead).replace(/0+$/, '');
    if (digits.length === 0) return { sign: 0, digits: '', exp: 0 };
    return { sign: m[1] === '-' ? -1 : 1, digits, exp: m[2].length + Number(m[4] ?? 0) - lead };
  };
  const x = norm(a);
  const y = norm(b);
  if (x.sign !== y.sign) return x.sign < y.sign ? -1 : 1;
  if (x.sign === 0) return 0;
  const mag = x.exp !== y.exp ? (x.exp < y.exp ? -1 : 1) : x.digits < y.digits ? -1 : x.digits > y.digits ? 1 : 0;
  return x.sign * mag;
}

/** A numeric range operand only matches numeric variable values. */
function rangeComparable(value: Scalar, cond: Condition): boolean {
  const numeric = JSON_NUMBER.test(String(value));
  for (const operand of [cond.gt, cond.gte, cond.lt, cond.lte]) if (operand !== undefined && JSON_NUMBER.test(String(operand)) && !numeric) return false;
  return true;
}

/** Range comparison: variable values compare numerically when both sides are JSON numbers; a numeric operand never
 * matches a non-numeric value, and a non-numeric operand compares by code point. */
export function compareRange(type: FieldType, a: Scalar, b: Scalar): number {
  if (type === 'value' && JSON_NUMBER.test(String(a)) && JSON_NUMBER.test(String(b))) return compareDecimal(String(a), String(b));
  return compareScalars(type, a, b);
}

/**
 * A JSON number literal as a string whose byte order is its numeric order (exact for any length), for search engines
 * whose numeric types are binary floating point. Zero is `1`; positives are `2`, a 5-digit biased exponent, then the
 * significant digits; negatives are `0`, the complemented exponent, the complemented digits and a `~` terminator, so a
 * longer (larger magnitude) negative sorts first.
 */
export function sortableDecimal(literal: string): string {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(literal);
  if (!m) throw new RangeError(`not a JSON number: ${literal}`);
  const all = m[2] + (m[3] ?? '');
  const lead = all.length - all.replace(/^0+/, '').length;
  const digits = all.slice(lead).replace(/0+$/, '');
  if (digits.length === 0) return '1';
  const exp = m[2].length + Number(m[4] ?? 0) - lead + 50_000;
  if (exp < 0 || exp > 99_999) throw new RangeError(`number out of the encodable range: ${literal}`);
  if (m[1] !== '-') return `2${String(exp).padStart(5, '0')}${digits}`;
  const complement = digits.replace(/\d/g, (d) => String(9 - Number(d)));
  return `0${String(99_999 - exp).padStart(5, '0')}${complement}~`;
}

/** The start of the fixed window of `ms` milliseconds that holds a date. */
export function bucketStart(date: string, ms: number): string {
  const t = parseInstant(date);
  return new Date(Math.floor(t / ms) * ms).toISOString();
}

/** Validate an aggregation against an entity's fields. */
export function checkAggregate(entity: string, fields: Readonly<Record<string, FieldSpec>>, spec: import('./query.js').AggregateSpec): void {
  const known = (f: string, what: string) => {
    const field = fields[f];
    if (!field || field.type === 'json' || field.type === 'list') throw new StoreError('invalid-query', `${entity} cannot ${what} by ${f}`);
    return field;
  };
  for (const f of spec.groupBy) known(f, 'group');
  if (spec.distinct) known(spec.distinct, 'count distinct');
  if (spec.bucket && (known(spec.bucket.field, 'bucket').type !== 'date' || !Number.isSafeInteger(spec.bucket.ms) || spec.bucket.ms < 1000)) {
    throw new StoreError('invalid-query', 'a time bucket needs a date field and a window of at least one second');
  }
  if (spec.latest && known(spec.latest, 'take the latest of').type !== 'date') throw new StoreError('invalid-query', 'latest needs a date field');
  if (!Number.isSafeInteger(spec.limit) || spec.limit < 1) throw new StoreError('invalid-query', 'an aggregation needs a positive group limit');
}

/** Sort groups by their values in the query order of each field (nulls last), bucket windows ascending. */
export function sortGroups<G extends { readonly values: readonly (Scalar | null)[] }>(groups: G[], types: readonly FieldType[]): G[] {
  return groups.sort((a, b) => {
    for (let i = 0; i < types.length; i++) {
      const c = compareForSort(types[i], a.values[i], b.values[i], 'ASC');
      if (c !== 0) return c;
    }
    return 0;
  });
}
