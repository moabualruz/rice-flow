// Exact typed values and three-valued comparison for the bounded profile. Integers and money are
// bigint (never binary floating point); instants are UTC epoch milliseconds; local dates compare
// on the calendar. No ambient clock, process time zone or Intl is consulted here.
import type { FieldType, JsonValue, Value } from './types.js';

export const NULL: Value = Object.freeze({ t: 'null' });
export const bool = (v: boolean): Value => ({ t: 'boolean', v });
export const str = (v: string): Value => ({ t: 'string', v });
export const int = (v: bigint): Value => ({ t: 'integer', v });

export type Tri = true | false | null;

export class IncomparableError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly detail: Readonly<Record<string, string>> = {},
  ) {
    super(message);
  }
}

/** Total order inside one comparable kind; throws IncomparableError across currencies or kinds. */
export function compare(a: Value, b: Value): -1 | 0 | 1 {
  if (a.t === 'integer' && b.t === 'integer') return a.v < b.v ? -1 : a.v > b.v ? 1 : 0;
  if (a.t === 'money' && b.t === 'money') {
    if (a.currency !== b.currency)
      throw new IncomparableError('money.currency-mismatch', 'Money values in different currencies cannot be compared', { left: a.currency, right: b.currency });
    return a.minor < b.minor ? -1 : a.minor > b.minor ? 1 : 0;
  }
  if (a.t === 'local-date' && b.t === 'local-date') return a.v < b.v ? -1 : a.v > b.v ? 1 : 0;
  if (a.t === 'instant' && b.t === 'instant') return a.ms < b.ms ? -1 : a.ms > b.ms ? 1 : 0;
  throw new IncomparableError('value.not-ordered', 'Values of this kind have no order in the profile', { left: a.t, right: b.t });
}

/** FEEL equality: null = null is true, null = x is false, otherwise exact typed equality. */
export function equals(a: Value, b: Value): boolean {
  if (a.t === 'null' || b.t === 'null') return a.t === b.t;
  if ((a.t === 'boolean' && b.t === 'boolean') || (a.t === 'string' && b.t === 'string')) return a.v === b.v;
  return compare(a, b) === 0;
}

/** FEEL ordering: any null operand yields null (no match), never true. */
export function order(op: 'lt' | 'le' | 'gt' | 'ge', a: Value, b: Value): Tri {
  if (a.t === 'null' || b.t === 'null') return null;
  const c = compare(a, b);
  return op === 'lt' ? c < 0 : op === 'le' ? c <= 0 : op === 'gt' ? c > 0 : c >= 0;
}

export const triOr = (values: ReadonlyArray<Tri>): Tri => (values.includes(true) ? true : values.includes(null) ? null : false);
export const triNot = (value: Tri): Tri => (value === null ? null : !value);

/** True when a value inhabits a field type (null is checked separately by the caller). */
export function conforms(value: Value, type: FieldType): boolean {
  switch (type.kind) {
    case 'boolean':
      return value.t === 'boolean';
    case 'integer':
      return value.t === 'integer';
    case 'money':
      return value.t === 'money' && (type.currency === undefined || value.currency === type.currency);
    case 'local-date':
      return value.t === 'local-date';
    case 'instant':
      return value.t === 'instant';
    case 'string':
    case 'enum':
    case 'time-zone':
      return value.t === 'string' && (type.allowed === undefined || type.allowed.includes(value.v));
  }
}

const SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/** JSON encoding used in results: integers as safe numbers, money as minor units, instants as UTC ISO. */
export function toJson(value: Value): JsonValue {
  switch (value.t) {
    case 'null':
      return null;
    case 'boolean':
      return value.v;
    case 'string':
      return value.v;
    case 'local-date':
      return value.v;
    case 'instant':
      return value.iso;
    case 'integer':
      if (value.v > SAFE || value.v < -SAFE) throw new RangeError('Integer result outside the safe range');
      return Number(value.v);
    case 'money':
      if (value.minor > SAFE || value.minor < 0n) throw new RangeError('Money result outside the safe minor-unit range');
      return { currency: value.currency, minorUnits: Number(value.minor) };
  }
}

/** Stable text for diagnostics and structural comparison (not FEEL syntax). */
export function describe(value: Value): string {
  switch (value.t) {
    case 'null':
      return 'null';
    case 'boolean':
      return String(value.v);
    case 'string':
      return JSON.stringify(value.v);
    case 'integer':
      return value.v.toString();
    case 'money':
      return `${value.currency} ${value.minor.toString()} minor`;
    case 'local-date':
      return `date ${value.v}`;
    case 'instant':
      return `instant ${value.iso}`;
  }
}
