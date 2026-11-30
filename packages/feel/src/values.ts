// Value helpers: constructors, kind tests, FEEL equality and ordering, `is`, type conformance and string conversion.
import { canonical, dec, int, isNumber, Num } from './number.js';
import {
  dateDays,
  durationNs,
  floorBig,
  formatClock,
  formatDate,
  formatDateTime,
  formatDaysTimeDuration,
  formatYearsMonthsDuration,
  hasTimezone,
  instantNs,
  NS,
  timeNs,
  wallNs,
} from './temporal.js';
import type {
  FeelContext,
  FeelDate,
  FeelDateTime,
  FeelDaysTimeDuration,
  FeelFunction,
  FeelList,
  FeelRange,
  FeelTime,
  FeelType,
  FeelTypeRegistry,
  FeelValue,
  FeelYearsMonthsDuration,
} from './types.js';

// Time and date and time values compare at the resolution of seconds (DMN 1.5 valuet and valuedt).
const seconds = (ns: bigint) => floorBig(ns, NS);

export type Kind = 'null' | 'boolean' | 'string' | 'number' | 'date' | 'time' | 'dateTime' | 'daysTimeDuration' | 'yearsMonthsDuration' | 'range' | 'list' | 'context' | 'function';

export function kindOf(value: FeelValue): Kind {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'string') return 'string';
  return value.kind;
}

export function list(items: readonly FeelValue[]): FeelList {
  return { kind: 'list', items };
}

export function context(entries: Iterable<readonly [string, FeelValue]>): FeelContext {
  return { kind: 'context', entries: new Map(entries) };
}

export const EMPTY_CONTEXT: FeelContext = context([]);

export function range(start: FeelValue | undefined, end: FeelValue | undefined, startIncluded: boolean, endIncluded: boolean): FeelRange {
  return { kind: 'range', start, end, startIncluded: start === undefined ? false : startIncluded, endIncluded: end === undefined ? false : endIncluded };
}

export const isList = (v: FeelValue): v is FeelList => kindOf(v) === 'list';
export const isContext = (v: FeelValue): v is FeelContext => kindOf(v) === 'context';
export const isRange = (v: FeelValue): v is FeelRange => kindOf(v) === 'range';
export const isFunction = (v: FeelValue): v is FeelFunction => kindOf(v) === 'function';
export const isDate = (v: FeelValue): v is FeelDate => kindOf(v) === 'date';
export const isTime = (v: FeelValue): v is FeelTime => kindOf(v) === 'time';
export const isDateTime = (v: FeelValue): v is FeelDateTime => kindOf(v) === 'dateTime';
export const isDtDuration = (v: FeelValue): v is FeelDaysTimeDuration => kindOf(v) === 'daysTimeDuration';
export const isYmDuration = (v: FeelValue): v is FeelYearsMonthsDuration => kindOf(v) === 'yearsMonthsDuration';
export { isNumber };

// ---------------------------------------------------------------------------------------------------------------
// Ordering and equality. `compare` answers -1, 0, 1, or undefined when the values are not comparable.

export function compare(a: FeelValue, b: FeelValue): number | undefined {
  const ka = kindOf(a);
  const kb = kindOf(b);
  if (ka !== kb) return undefined;
  switch (ka) {
    case 'number':
      return dec(a as Num).cmp(dec(b as Num));
    case 'string': {
      const x = a as string;
      const y = b as string;
      return x < y ? -1 : x > y ? 1 : 0;
    }
    case 'date':
      return Math.sign(dateDays(a as FeelDate) - dateDays(b as FeelDate));
    case 'dateTime': {
      const x = a as FeelDateTime;
      const y = b as FeelDateTime;
      if (hasTimezone(x) !== hasTimezone(y)) return undefined;
      const xi = seconds(hasTimezone(x) ? (instantNs(x) as bigint) : wallNs(x));
      const yi = seconds(hasTimezone(y) ? (instantNs(y) as bigint) : wallNs(y));
      return xi < yi ? -1 : xi > yi ? 1 : 0;
    }
    case 'time': {
      const x = a as FeelTime;
      const y = b as FeelTime;
      if (hasTimezone(x) !== hasTimezone(y)) return undefined;
      const xi = seconds(timeNs(x));
      const yi = seconds(timeNs(y));
      return xi < yi ? -1 : xi > yi ? 1 : 0;
    }
    case 'daysTimeDuration': {
      const x = durationNs(a as FeelDaysTimeDuration);
      const y = durationNs(b as FeelDaysTimeDuration);
      return x < y ? -1 : x > y ? 1 : 0;
    }
    case 'yearsMonthsDuration':
      return Math.sign((a as FeelYearsMonthsDuration).months - (b as FeelYearsMonthsDuration).months);
    default:
      return undefined;
  }
}

/** FEEL `=`: true, false, or null when the operands are of different types (null equals only null). */
export function equals(a: FeelValue, b: FeelValue): boolean | null {
  const ka = kindOf(a);
  const kb = kindOf(b);
  if (ka === 'null' || kb === 'null') return ka === kb;
  if (ka !== kb) return null;
  switch (ka) {
    case 'boolean':
      return a === b;
    case 'list': {
      const x = (a as FeelList).items;
      const y = (b as FeelList).items;
      if (x.length !== y.length) return false;
      for (let i = 0; i < x.length; i++) {
        const e = equals(x[i], y[i]);
        if (e !== true) return e;
      }
      return true;
    }
    case 'context': {
      const x = (a as FeelContext).entries;
      const y = (b as FeelContext).entries;
      if (x.size !== y.size) return false;
      for (const [key, value] of x) {
        if (!y.has(key)) return false;
        const e = equals(value, y.get(key) as FeelValue);
        if (e !== true) return e;
      }
      return true;
    }
    case 'range': {
      const x = a as FeelRange;
      const y = b as FeelRange;
      return (
        x.operator === y.operator && x.startIncluded === y.startIncluded && x.endIncluded === y.endIncluded && endpointEquals(x.start, y.start) && endpointEquals(x.end, y.end)
      );
    }
    case 'function':
      return a === b;
    default: {
      const c = compare(a, b);
      return c === undefined ? null : c === 0;
    }
  }
}

function endpointEquals(a: FeelValue | undefined, b: FeelValue | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return equals(a, b) === true;
}

/** The `is` built-in: same kind and the same value, including offsets and zones for temporal values. */
export function same(a: FeelValue, b: FeelValue): boolean {
  const ka = kindOf(a);
  if (ka !== kindOf(b)) return false;
  if (ka === 'time' || ka === 'dateTime') {
    const x = a as FeelTime;
    const y = b as FeelTime;
    if (x.zone !== y.zone || x.offsetSeconds !== y.offsetSeconds) return false;
    if (ka === 'time') return compare(a, b) === 0;
    return wallNs(a as FeelDateTime) === wallNs(b as FeelDateTime);
  }
  return equals(a, b) === true;
}

// ---------------------------------------------------------------------------------------------------------------
// Types.

export const ANY: FeelType = { kind: 'any' };

/** The most specific FEEL type of a value. */
export function typeOf(value: FeelValue): FeelType {
  const k = kindOf(value);
  switch (k) {
    case 'list': {
      const items = (value as FeelList).items;
      return { kind: 'list', item: items.length === 0 ? ANY : commonType(items.map(typeOf)) };
    }
    case 'range': {
      const r = value as FeelRange;
      return { kind: 'range', item: typeOf(r.start !== undefined && r.start !== null ? r.start : (r.end ?? null)) };
    }
    case 'context':
      return { kind: 'context', fields: [...(value as FeelContext).entries].map(([name, v]) => ({ name, type: typeOf(v) })) };
    case 'function': {
      const f = value as FeelFunction;
      return { kind: 'function', parameters: f.parameters.map((p) => p.type ?? ANY), result: ANY };
    }
    default:
      return { kind: k } as FeelType;
  }
}

function commonType(types: FeelType[]): FeelType {
  let result = types[0];
  for (const t of types.slice(1)) {
    if (result.kind === 'null') result = t;
    else if (t.kind !== 'null' && !typeEquals(t, result)) return ANY;
  }
  return result;
}

export function typeEquals(a: FeelType, b: FeelType): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function typeName(type: FeelType): string {
  switch (type.kind) {
    case 'any':
      return 'Any';
    case 'null':
      return 'Null';
    case 'dateTime':
      return 'date and time';
    case 'daysTimeDuration':
      return 'days and time duration';
    case 'yearsMonthsDuration':
      return 'years and months duration';
    case 'list':
      return `list<${typeName(type.item)}>`;
    case 'range':
      return `range<${typeName(type.item)}>`;
    case 'context':
      return `context<${type.fields.map((f) => `${f.name}: ${typeName(f.type)}`).join(', ')}>`;
    case 'function':
      return type.parameters === undefined ? 'function' : `function<${type.parameters.map(typeName).join(', ')}> -> ${typeName(type.result)}`;
    case 'named':
      return type.name;
    default:
      return type.kind;
  }
}

/** True when `value` conforms to `type` (DMN 1.5 10.3.2.9.1 conformance, without conversions). */
export function conforms(value: FeelValue, type: FeelType, registry?: FeelTypeRegistry): boolean {
  if (type.kind === 'named') {
    if (registry?.isInstance) return registry.isInstance(type.name, value);
    const resolved = registry?.resolve(type.name);
    return resolved ? conforms(value, resolved, registry) : false;
  }
  if (type.kind === 'any') return value !== null || true;
  const k = kindOf(value);
  if (k === 'null') return true;
  switch (type.kind) {
    case 'null':
      return false;
    case 'list':
      return k === 'list' && (value as FeelList).items.every((item) => conforms(item, type.item, registry));
    case 'range': {
      if (k !== 'range') return false;
      const r = value as FeelRange;
      return conforms(r.start ?? null, type.item, registry) && conforms(r.end ?? null, type.item, registry);
    }
    case 'context': {
      if (k !== 'context') return false;
      const entries = (value as FeelContext).entries;
      return type.fields.every((f) => entries.has(f.name) && conforms(entries.get(f.name) as FeelValue, f.type, registry));
    }
    case 'function': {
      if (k !== 'function') return false;
      const f = value as FeelFunction;
      const parameters = type.parameters;
      if (parameters === undefined) return true;
      if (f.parameters.length !== parameters.length && !f.variadic) return false;
      return parameters.every((p, i) => {
        const declared = f.parameters[i]?.type;
        return declared === undefined || declared.kind === 'any' || isSubtype(p, declared);
      });
    }
    default:
      return k === type.kind;
  }
}

/** Whether every value of `a` conforms to `b`. */
export function isSubtype(a: FeelType, b: FeelType): boolean {
  if (b.kind === 'any') return true;
  if (a.kind === 'null') return true;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'list' && b.kind === 'list') return isSubtype(a.item, b.item);
  if (a.kind === 'range' && b.kind === 'range') return isSubtype(a.item, b.item);
  if (a.kind === 'context' && b.kind === 'context') return b.fields.every((f) => a.fields.some((g) => g.name === f.name && isSubtype(g.type, f.type)));
  if (a.kind === 'function' && b.kind === 'function') {
    if (b.parameters === undefined) return true;
    if (a.parameters === undefined) return false;
    const bp = b.parameters;
    return a.parameters.length === bp.length && a.parameters.every((p, i) => isSubtype(bp[i], p)) && isSubtype(a.result, b.result);
  }
  if (a.kind === 'named' && b.kind === 'named') return a.name === b.name;
  return true;
}

// ---------------------------------------------------------------------------------------------------------------
// String conversion (the `string()` built-in and the FEEL textual form of values).

export function toFeelString(value: FeelValue): string | null {
  switch (kindOf(value)) {
    case 'null':
      return null;
    case 'string':
      return value as string;
    case 'boolean':
      return String(value);
    case 'number':
      return numberText(value as Num);
    case 'date':
      return formatDate(value as FeelDate);
    case 'time':
      return formatClock(value as FeelTime);
    case 'dateTime':
      return formatDateTime(value as FeelDateTime);
    case 'daysTimeDuration':
      return formatDaysTimeDuration(value as FeelDaysTimeDuration);
    case 'yearsMonthsDuration':
      return formatYearsMonthsDuration(value as FeelYearsMonthsDuration);
    default:
      return literal(value);
  }
}

function numberText(value: Num): string {
  const d = dec(value);
  if (d.isZero()) return '0';
  const e = d.e;
  if (e >= -34 && e < 34) return d.toFixed();
  return canonical(d);
}

/** A FEEL literal rendering (strings quoted), used for nested values in lists, contexts and ranges. */
export function literal(value: FeelValue): string {
  switch (kindOf(value)) {
    case 'null':
      return 'null';
    case 'string':
      return JSON.stringify(value);
    case 'list':
      return `[${(value as FeelList).items.map(literal).join(', ')}]`;
    case 'context':
      return `{${[...(value as FeelContext).entries].map(([k, v]) => `${/^[\p{L}_?][\p{L}\p{N}_?]*$/u.test(k) ? k : JSON.stringify(k)}: ${literal(v)}`).join(', ')}}`;
    case 'range': {
      const r = value as FeelRange;
      if (r.operator !== undefined) return `${r.operator} ${literal(r.start ?? null)}`;
      return `${r.startIncluded ? '[' : '('}${r.start === undefined ? '' : literal(r.start)}..${r.end === undefined ? '' : literal(r.end)}${r.endIncluded ? ']' : ')'}`;
    }
    case 'function':
      return `function(${(value as FeelFunction).parameters.map((p) => p.name).join(', ')})`;
    default:
      return toFeelString(value) as string;
  }
}

export const ZERO = int(0);
export const ONE = int(1);
export { Num };
