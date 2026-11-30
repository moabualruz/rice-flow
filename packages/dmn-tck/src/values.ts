// Engine-neutral values. `TckValue` is a test file value exactly as written (XSD typed lexical forms). `TckActual` is what
// an engine reports. `compareValues` decides equality the way the published TCK runners do (numbers within an absolute
// 1e-8, the Drools, Camunda and DMN-Scala runner rule), and also reports whether the match was exact.

/** A TCK `valueType`: one value (with its XSD type, 'string' when untyped), components, a list, or nil. */
export type TckValue =
  | { readonly k: 'null' }
  | { readonly k: 'value'; readonly t: string; readonly s: string }
  | { readonly k: 'context'; readonly entries: readonly (readonly [string, TckValue])[] }
  | { readonly k: 'list'; readonly items: readonly TckValue[] };

/** An engine result. Temporal and duration values use their FEEL `string()` lexical form. */
export type TckActual =
  | { readonly k: 'null' }
  | { readonly k: 'number'; readonly decimal: string }
  | { readonly k: 'string'; readonly s: string }
  | { readonly k: 'boolean'; readonly b: boolean }
  | { readonly k: 'date' | 'time' | 'dateTime' | 'duration'; readonly s: string }
  | { readonly k: 'list'; readonly items: readonly TckActual[] }
  | { readonly k: 'context'; readonly entries: readonly (readonly [string, TckActual])[] }
  /** A range, function or other value no test file can express; never equal to an expected value. */
  | { readonly k: 'opaque'; readonly description: string };

/** The absolute numeric tolerance of the published runners. */
export const NUMBER_TOLERANCE = '0.00000001';

export interface Comparison {
  readonly equal: boolean;
  /** True when equal without the numeric tolerance (exact decimal equality). */
  readonly exact: boolean;
  readonly reason?: string;
}

const NUMBER_TYPES = new Set([
  'decimal',
  'double',
  'float',
  'integer',
  'int',
  'long',
  'short',
  'byte',
  'nonNegativeInteger',
  'nonPositiveInteger',
  'positiveInteger',
  'negativeInteger',
  'unsignedLong',
  'unsignedInt',
  'unsignedShort',
  'unsignedByte',
]);
const STRING_TYPES = new Set(['string', 'normalizedString', 'token', 'anyURI', 'QName']);
const DURATION_TYPES = new Set(['duration', 'dayTimeDuration', 'yearMonthDuration']);

// ---------------------------------------------------------------------------------------------------------------
// Exact decimals over BigInt: value = sign * digits * 10^exp.

interface Decimal {
  readonly digits: bigint;
  readonly exp: number;
}

export function parseDecimal(text: string): Decimal | undefined {
  const match = /^\s*([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?\s*$/.exec(text);
  if (!match || (match[2] === '' && (match[3] ?? '') === '')) return undefined;
  const [, sign, whole, fraction = '', exponent = '0'] = match;
  const digits = BigInt(`${whole}${fraction}` || '0') * (sign === '-' ? -1n : 1n);
  return { digits, exp: Number(exponent) - fraction.length };
}

function align(a: Decimal, b: Decimal): [bigint, bigint, number] {
  const exp = Math.min(a.exp, b.exp);
  return [a.digits * 10n ** BigInt(a.exp - exp), b.digits * 10n ** BigInt(b.exp - exp), exp];
}

function compareNumbers(expected: string, actual: string): Comparison {
  const e = parseDecimal(expected);
  const a = parseDecimal(actual);
  if (e === undefined) return { equal: false, exact: false, reason: `expected number '${expected}' is not a decimal` };
  if (a === undefined) return { equal: false, exact: false, reason: `actual number '${actual}' is not a decimal` };
  const [x, y, exp] = align(e, a);
  if (x === y) return { equal: true, exact: true };
  const diff = x > y ? x - y : y - x;
  const tolerance = parseDecimal(NUMBER_TOLERANCE) as Decimal;
  const [d, t] = align({ digits: diff, exp }, tolerance);
  return d < t ? { equal: true, exact: false } : { equal: false, exact: false, reason: `expected ${expected} but found ${actual}` };
}

// ---------------------------------------------------------------------------------------------------------------
// Temporal values: lexical comparison after normalizing fractional seconds and a zero offset ("+00:00" is "Z").

export function normalizeTemporal(text: string): string {
  return text
    .trim()
    .replace(/(\d{2}:\d{2}:\d{2})\.(\d*?)0*(?=$|[^\d])/, (_m, hms: string, frac: string) => (frac === '' ? hms : `${hms}.${frac}`))
    .replace(/[+-]00:00$/, 'Z');
}

// Durations compare by value: total months and total seconds, as XSD duration equality does.
export function durationValue(text: string): { months: bigint; seconds: Decimal } | undefined {
  const match = /^\s*(-?)P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?\s*$/.exec(text);
  if (!match || /T\s*$/.test(text) || text.trim().replace(/^-/, '') === 'P') return undefined;
  const [, sign, y, mo, d, h, mi, s] = match;
  const n = (v: string | undefined) => BigInt(v ?? '0');
  const negate = sign === '-' ? -1n : 1n;
  const months = (n(y) * 12n + n(mo)) * negate;
  const secs = parseDecimal(s ?? '0') as Decimal;
  const whole: Decimal = { digits: n(d) * 86400n + n(h) * 3600n + n(mi) * 60n, exp: 0 };
  const [w, f, exp] = align(whole, secs);
  return { months, seconds: { digits: (w + f) * negate, exp } };
}

function compareDurations(expected: string, actual: string): Comparison {
  if (expected.trim() === actual.trim()) return { equal: true, exact: true };
  const e = durationValue(expected);
  const a = durationValue(actual);
  if (e === undefined || a === undefined) return { equal: false, exact: false, reason: `expected duration ${expected} but found ${actual}` };
  const [x, y] = align(e.seconds, a.seconds);
  const equal = e.months === a.months && x === y;
  return equal ? { equal: true, exact: true } : { equal: false, exact: false, reason: `expected duration ${expected} but found ${actual}` };
}

// ---------------------------------------------------------------------------------------------------------------

const describe = (actual: TckActual): string => {
  switch (actual.k) {
    case 'null':
      return 'null';
    case 'number':
      return actual.decimal;
    case 'boolean':
      return String(actual.b);
    case 'list':
      return `[${actual.items.map(describe).join(', ')}]`;
    case 'context':
      return `{${actual.entries.map(([k, v]) => `${k}: ${describe(v)}`).join(', ')}}`;
    case 'opaque':
      return actual.description;
    default:
      return JSON.stringify(actual.s);
  }
};

const mismatch = (reason: string): Comparison => ({ equal: false, exact: false, reason });

/** Compares an engine result with an expected test value. */
export function compareValues(expected: TckValue, actual: TckActual): Comparison {
  if (expected.k === 'null') return actual.k === 'null' ? { equal: true, exact: true } : mismatch(`expected null but found ${describe(actual)}`);
  if (actual.k === 'null') return mismatch(`expected ${expected.k === 'value' ? expected.s : expected.k} but found null`);
  if (expected.k === 'list') {
    if (actual.k !== 'list') return mismatch(`expected a list but found ${describe(actual)}`);
    if (actual.items.length !== expected.items.length) return mismatch(`expected ${expected.items.length} list items but found ${actual.items.length}`);
    let exact = true;
    for (let i = 0; i < expected.items.length; i++) {
      const item = compareValues(expected.items[i] as TckValue, actual.items[i] as TckActual);
      if (!item.equal) return mismatch(`list item ${i + 1}: ${item.reason}`);
      exact &&= item.exact;
    }
    return { equal: true, exact };
  }
  if (expected.k === 'context') {
    if (actual.k !== 'context') return mismatch(`expected a context but found ${describe(actual)}`);
    const found = new Map(actual.entries);
    if (found.size !== expected.entries.length) return mismatch(`expected ${expected.entries.length} context entries but found ${found.size}`);
    let exact = true;
    for (const [name, value] of expected.entries) {
      if (!found.has(name)) return mismatch(`context entry '${name}' is missing`);
      const entry = compareValues(value, found.get(name) as TckActual);
      if (!entry.equal) return mismatch(`context entry '${name}': ${entry.reason}`);
      exact &&= entry.exact;
    }
    return { equal: true, exact };
  }
  const { t, s } = expected;
  if (NUMBER_TYPES.has(t)) return actual.k === 'number' ? compareNumbers(s, actual.decimal) : mismatch(`expected number ${s} but found ${describe(actual)}`);
  if (STRING_TYPES.has(t))
    return actual.k === 'string' && actual.s === s ? { equal: true, exact: true } : mismatch(`expected string ${JSON.stringify(s)} but found ${describe(actual)}`);
  if (t === 'boolean') {
    const value = s.trim() === 'true' || s.trim() === '1';
    return actual.k === 'boolean' && actual.b === value ? { equal: true, exact: true } : mismatch(`expected ${value} but found ${describe(actual)}`);
  }
  if (t === 'date' || t === 'time' || t === 'dateTime') {
    if (actual.k !== t) return mismatch(`expected ${t} ${s} but found ${describe(actual)}`);
    if (actual.s === s) return { equal: true, exact: true };
    return normalizeTemporal(actual.s) === normalizeTemporal(s) ? { equal: true, exact: true } : mismatch(`expected ${t} ${s} but found ${actual.s}`);
  }
  if (DURATION_TYPES.has(t)) return actual.k === 'duration' ? compareDurations(s, actual.s) : mismatch(`expected duration ${s} but found ${describe(actual)}`);
  return mismatch(`unsupported expected type xsd:${t}`);
}

/** The engine result an exactly conforming engine reports for `expected`; used by the self-consistency and mutation tests. */
export function expectedAsActual(expected: TckValue): TckActual {
  switch (expected.k) {
    case 'null':
      return { k: 'null' };
    case 'list':
      return { k: 'list', items: expected.items.map(expectedAsActual) };
    case 'context':
      return { k: 'context', entries: expected.entries.map(([name, value]) => [name, expectedAsActual(value)] as const) };
    default: {
      const { t, s } = expected;
      if (NUMBER_TYPES.has(t)) return { k: 'number', decimal: s.trim() };
      if (t === 'boolean') return { k: 'boolean', b: s.trim() === 'true' || s.trim() === '1' };
      if (t === 'date' || t === 'time' || t === 'dateTime') return { k: t, s };
      if (DURATION_TYPES.has(t)) return { k: 'duration', s };
      return { k: 'string', s };
    }
  }
}
