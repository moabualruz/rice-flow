// EL 2.2 values, type coercion (section 1.18) and operators (sections 1.7 to 1.10) on the contract's JuelValue. Numbers
// keep their Java type (Long, Double, BigInteger, BigDecimal) because coercion and arithmetic depend on it.

import {
  type Decimal,
  decimalAdd,
  decimalCompare,
  decimalDivideHalfUp,
  decimalEquals,
  decimalFromBigInt,
  decimalFromDouble,
  decimalIsJsonExact,
  decimalMultiply,
  decimalNegate,
  decimalSubtract,
  decimalToBigInt,
  decimalToDouble,
  decimalToString,
  doubleToLong,
  javaDoubleToString,
  LONG_MAX,
  LONG_MIN,
  looksFloating,
  parseDecimal,
  parseJavaDouble,
  parseJavaLong,
  TWO_63,
  wrapLong,
} from './numbers.js';
import type { Json, JuelExpectedType, JuelFailureCode, JuelHostObject, JuelValue } from './types.js';

/** A failure inside evaluation, carried to the result with its stable code. */
export class JuelError extends Error {
  constructor(
    readonly code: JuelFailureCode | string,
    message: string,
  ) {
    super(message);
  }
}

export type NumberValue = Extract<JuelValue, { readonly kind: 'long' | 'double' | 'bigInteger' | 'bigDecimal' }>;
export type ListValue = Extract<JuelValue, { readonly kind: 'list' }>;
export type MapValue = Extract<JuelValue, { readonly kind: 'map' }>;
export type HostValue = Extract<JuelValue, { readonly kind: 'object' }>;

export const longValue = (value: bigint): JuelValue => ({ kind: 'long', value: value.toString() });
export const doubleValue = (value: number): JuelValue => ({ kind: 'double', value });
export const bigIntegerValue = (value: bigint): JuelValue => ({ kind: 'bigInteger', value: value.toString() });
export const decimalValue = (value: Decimal): JuelValue => ({ kind: 'bigDecimal', value: decimalToString(value) });
export const listValue = (items: readonly JuelValue[]): JuelValue => ({ kind: 'list', items });
export const hostValue = (object: JuelHostObject): JuelValue => ({ kind: 'object', object });

const kindOf = (value: JuelValue): string => (value === null ? 'null' : typeof value === 'object' ? value.kind : typeof value);

export const isNumber = (value: JuelValue): value is NumberValue =>
  value !== null && typeof value === 'object' && (value.kind === 'long' || value.kind === 'double' || value.kind === 'bigInteger' || value.kind === 'bigDecimal');
export const isList = (value: JuelValue): value is ListValue => value !== null && typeof value === 'object' && value.kind === 'list';
export const isMap = (value: JuelValue): value is MapValue => value !== null && typeof value === 'object' && value.kind === 'map';
export const isHost = (value: JuelValue): value is HostValue => value !== null && typeof value === 'object' && value.kind === 'object';

/** The Java class name of a value, for messages. */
export function javaType(value: JuelValue): string {
  switch (kindOf(value)) {
    case 'null':
      return 'null';
    case 'string':
      return 'String';
    case 'boolean':
      return 'Boolean';
    case 'long':
      return 'Long';
    case 'double':
      return 'Double';
    case 'bigInteger':
      return 'BigInteger';
    case 'bigDecimal':
      return 'BigDecimal';
    case 'list':
      return 'List';
    case 'map':
      return 'Map';
    default:
      return (value as HostValue).object.type;
  }
}

const decimalOf = (value: { readonly value: string }): Decimal => {
  const parsed = parseDecimal(value.value);
  if (!parsed) throw new JuelError('juel.coercion', `malformed BigDecimal ${value.value}`);
  return parsed;
};

// ---- JSON boundary ---------------------------------------------------------------------------------

/** A process variable as an EL value: integral JSON numbers in the Long range are Long, the rest Double. */
export function fromJson(json: Json): JuelValue {
  if (json === null || typeof json === 'boolean' || typeof json === 'string') return json;
  if (typeof json === 'number') {
    if (Number.isInteger(json) && json >= -TWO_63 && json < TWO_63) return longValue(BigInt(json));
    return doubleValue(json);
  }
  if (Array.isArray(json)) return listValue(json.map(fromJson));
  return { kind: 'map', entries: Object.entries(json as { readonly [key: string]: Json }).map(([key, item]) => [key, fromJson(item)] as const) };
}

/** An EL value as JSON. Numbers become JSON numbers when exact, decimal strings otherwise; a host object cannot cross. */
export function toJson(value: JuelValue): Json {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  switch (value.kind) {
    case 'long':
    case 'bigInteger': {
      const n = BigInt(value.value);
      return n >= -(2n ** 53n) && n <= 2n ** 53n ? Number(n) : value.value;
    }
    case 'double':
      if (Number.isFinite(value.value)) return Object.is(value.value, -0) ? 0 : value.value;
      return javaDoubleToString(value.value);
    case 'bigDecimal': {
      const decimal = decimalOf(value);
      return decimalIsJsonExact(decimal) ? decimalToDouble(decimal) : decimalToString(decimal);
    }
    case 'list':
      return value.items.map(toJson);
    case 'map': {
      const out: { [key: string]: Json } = {};
      for (const [key, item] of value.entries) out[key] = toJson(item);
      return out;
    }
    default:
      if (value.object.toJson) return value.object.toJson();
      throw new JuelError('juel.coercion', `a ${value.object.type} host object cannot be returned as a value`);
  }
}

// ---- Coercion (EL 2.2 section 1.18) --------------------------------------------------------------

/** `Object.toString()` of a value inside a collection (null prints as `null`). */
export function javaToString(value: JuelValue): string {
  return value === null ? 'null' : coerceToString(value);
}

/** Section 1.18.2: null is "", numbers and booleans print as Java does, collections as AbstractCollection and AbstractMap. */
export function coerceToString(value: JuelValue): string {
  if (value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  switch (value.kind) {
    case 'long':
    case 'bigInteger':
      return value.value;
    case 'double':
      return javaDoubleToString(value.value);
    case 'bigDecimal':
      return decimalToString(decimalOf(value));
    case 'list':
      return `[${value.items.map(javaToString).join(', ')}]`;
    case 'map':
      return `{${value.entries.map(([key, item]) => `${key}=${javaToString(item)}`).join(', ')}}`;
    default: {
      const result = value.object.invoke('toString', []);
      if (!result.ok) throw new JuelError(result.failure.code, result.failure.message);
      if (typeof result.value !== 'string') throw new JuelError('juel.host', `${value.object.type}.toString() did not return a String`);
      return result.value;
    }
  }
}

/** Section 1.18.5: null and "" are false, a String is true exactly when it equals "true" ignoring case. */
export function coerceToBoolean(value: JuelValue): boolean {
  if (value === null || value === '') return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.toLowerCase() === 'true';
  throw new JuelError('juel.coercion', `cannot coerce ${javaType(value)} to Boolean`);
}

const noBoolean = (value: JuelValue, target: string): never => {
  throw new JuelError('juel.coercion', `cannot coerce ${javaType(value)}${typeof value === 'string' ? ` "${value}"` : ''} to ${target}`);
};

/** Section 1.18.3 to Long. */
export function coerceToLong(value: JuelValue): bigint {
  if (value === null || value === '') return 0n;
  if (typeof value === 'string') return parseJavaLong(value) ?? noBoolean(value, 'Long');
  if (typeof value === 'boolean') return noBoolean(value, 'Long');
  switch (value.kind) {
    case 'long':
      return BigInt(value.value);
    case 'double':
      return doubleToLong(value.value);
    case 'bigInteger':
      return wrapLong(BigInt(value.value));
    case 'bigDecimal':
      return wrapLong(decimalToBigInt(decimalOf(value)));
    default:
      return noBoolean(value, 'Long');
  }
}

/** Section 1.18.3 to Double. */
export function coerceToDouble(value: JuelValue): number {
  if (value === null || value === '') return 0;
  if (typeof value === 'string') return parseJavaDouble(value) ?? noBoolean(value, 'Double');
  if (typeof value === 'boolean') return noBoolean(value, 'Double');
  switch (value.kind) {
    case 'long':
    case 'bigInteger':
      return Number(BigInt(value.value));
    case 'double':
      return value.value;
    case 'bigDecimal':
      return decimalToDouble(decimalOf(value));
    default:
      return noBoolean(value, 'Double');
  }
}

/** Section 1.18.3 to BigInteger: a Number goes through its long value, as JUEL does. */
export function coerceToBigInteger(value: JuelValue): bigint {
  if (value === null || value === '') return 0n;
  if (typeof value === 'string') return /^[+-]?[0-9]+$/.test(value) ? BigInt(value) : noBoolean(value, 'BigInteger');
  if (typeof value === 'boolean') return noBoolean(value, 'BigInteger');
  switch (value.kind) {
    case 'bigInteger':
      return BigInt(value.value);
    case 'bigDecimal':
      return decimalToBigInt(decimalOf(value));
    case 'long':
    case 'double':
      return coerceToLong(value);
    default:
      return noBoolean(value, 'BigInteger');
  }
}

/** Section 1.18.3 to BigDecimal: a Long or Double goes through `new BigDecimal(double)`, as JUEL does. */
export function coerceToDecimal(value: JuelValue): Decimal {
  if (value === null || value === '') return { unscaled: 0n, scale: 0 };
  if (typeof value === 'string') return parseDecimal(value) ?? noBoolean(value, 'BigDecimal');
  if (typeof value === 'boolean') return noBoolean(value, 'BigDecimal');
  switch (value.kind) {
    case 'bigDecimal':
      return decimalOf(value);
    case 'bigInteger':
      return decimalFromBigInt(BigInt(value.value));
    case 'long':
    case 'double': {
      const d = coerceToDouble(value);
      if (!Number.isFinite(d)) throw new JuelError('juel.coercion', `cannot coerce ${javaDoubleToString(d)} to BigDecimal`);
      return decimalFromDouble(d);
    }
    default:
      return noBoolean(value, 'BigDecimal');
  }
}

/** Coerces a result to the program's expected type. */
export function coerceToExpected(value: JuelValue, type: JuelExpectedType): JuelValue {
  switch (type) {
    case 'object':
      return value;
    case 'string':
      return coerceToString(value);
    case 'boolean':
      return coerceToBoolean(value);
    case 'long':
      return longValue(coerceToLong(value));
    case 'double':
      return doubleValue(coerceToDouble(value));
  }
}

// ---- Arithmetic (section 1.7) -----------------------------------------------------------------------

const is = (value: JuelValue, kind: string): boolean => value !== null && typeof value === 'object' && value.kind === kind;
const isFloating = (value: JuelValue): boolean => is(value, 'double') || (typeof value === 'string' && looksFloating(value));

export type ArithmeticOp = '+' | '-' | '*';

/** Sections 1.7.1: `+`, `-` and `*`. */
export function arithmetic(op: ArithmeticOp, a: JuelValue, b: JuelValue): JuelValue {
  if (a === null && b === null) return longValue(0n);
  if (is(a, 'bigDecimal') || is(b, 'bigDecimal') || ((isFloating(a) || isFloating(b)) && (is(a, 'bigInteger') || is(b, 'bigInteger')))) {
    const x = coerceToDecimal(a);
    const y = coerceToDecimal(b);
    return decimalValue(op === '+' ? decimalAdd(x, y) : op === '-' ? decimalSubtract(x, y) : decimalMultiply(x, y));
  }
  if (isFloating(a) || isFloating(b)) {
    const x = coerceToDouble(a);
    const y = coerceToDouble(b);
    return doubleValue(op === '+' ? x + y : op === '-' ? x - y : x * y);
  }
  if (is(a, 'bigInteger') || is(b, 'bigInteger')) {
    const x = coerceToBigInteger(a);
    const y = coerceToBigInteger(b);
    return bigIntegerValue(op === '+' ? x + y : op === '-' ? x - y : x * y);
  }
  const x = coerceToLong(a);
  const y = coerceToLong(b);
  return longValue(wrapLong(op === '+' ? x + y : op === '-' ? x - y : x * y));
}

/** Section 1.7.2: `/` and `div`. BigDecimal or BigInteger divide half up at the dividend's scale; the rest is Double. */
export function divide(a: JuelValue, b: JuelValue): JuelValue {
  if (a === null && b === null) return longValue(0n);
  if (is(a, 'bigDecimal') || is(b, 'bigDecimal') || is(a, 'bigInteger') || is(b, 'bigInteger')) {
    const result = decimalDivideHalfUp(coerceToDecimal(a), coerceToDecimal(b));
    if (!result) throw new JuelError('juel.arithmetic', 'BigDecimal division by zero');
    return decimalValue(result);
  }
  return doubleValue(coerceToDouble(a) / coerceToDouble(b));
}

/** Section 1.7.3: `%` and `mod`. */
export function modulo(a: JuelValue, b: JuelValue): JuelValue {
  if (a === null && b === null) return longValue(0n);
  if (is(a, 'bigDecimal') || is(b, 'bigDecimal') || isFloating(a) || isFloating(b)) return doubleValue(coerceToDouble(a) % coerceToDouble(b));
  if (is(a, 'bigInteger') || is(b, 'bigInteger')) {
    const y = coerceToBigInteger(b);
    if (y === 0n) throw new JuelError('juel.arithmetic', 'BigInteger remainder by zero');
    return bigIntegerValue(coerceToBigInteger(a) % y);
  }
  const y = coerceToLong(b);
  if (y === 0n) throw new JuelError('juel.arithmetic', '/ by zero');
  return longValue(coerceToLong(a) % y);
}

/** Section 1.7.4: unary minus keeps the operand's numeric type. */
export function negate(a: JuelValue): JuelValue {
  if (a === null) return longValue(0n);
  if (typeof a === 'string') return looksFloating(a) ? doubleValue(-coerceToDouble(a)) : longValue(wrapLong(-coerceToLong(a)));
  if (typeof a === 'boolean') return noBoolean(a, 'Number');
  switch (a.kind) {
    case 'long':
      return longValue(wrapLong(-BigInt(a.value)));
    case 'double':
      return doubleValue(-a.value);
    case 'bigInteger':
      return bigIntegerValue(-BigInt(a.value));
    case 'bigDecimal':
      return decimalValue(decimalNegate(decimalOf(a)));
    default:
      return noBoolean(a, 'Number');
  }
}

// ---- Relational and equality (section 1.8) ------------------------------------------------------------

const isIntegral = (value: JuelValue): boolean => is(value, 'long');

/** `o1.compareTo(o2)` under the section 1.8.1 rules; both operands are not null. */
function compare(a: JuelValue, b: JuelValue): number {
  if (is(a, 'bigDecimal') || is(b, 'bigDecimal')) return decimalCompare(coerceToDecimal(a), coerceToDecimal(b));
  if (is(a, 'double') || is(b, 'double')) {
    const x = coerceToDouble(a);
    const y = coerceToDouble(b);
    return x < y ? -1 : x > y ? 1 : x === y ? 0 : Number.isNaN(x) ? (Number.isNaN(y) ? 0 : 1) : -1;
  }
  if (is(a, 'bigInteger') || is(b, 'bigInteger')) {
    const x = coerceToBigInteger(a);
    const y = coerceToBigInteger(b);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (isIntegral(a) || isIntegral(b)) {
    const x = coerceToLong(a);
    const y = coerceToLong(b);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (typeof a === 'string' || typeof b === 'string') return compareStrings(coerceToString(a), coerceToString(b));
  if (typeof a === 'boolean' && typeof b === 'boolean') return a === b ? 0 : a ? 1 : -1;
  throw new JuelError('juel.coercion', `cannot compare ${javaType(a)} with ${javaType(b)}`);
}

/** `String.compareTo`: UTF-16 code unit order, then length. */
export function compareStrings(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = a.charCodeAt(i) - b.charCodeAt(i);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

export type RelationalOp = '<' | '>' | '<=' | '>=';

export function relational(op: RelationalOp, a: JuelValue, b: JuelValue): boolean {
  if (a === null && b === null) return op === '<=' || op === '>=';
  if (a === null || b === null) return false;
  const c = compare(a, b);
  return op === '<' ? c < 0 : op === '>' ? c > 0 : op === '<=' ? c <= 0 : c >= 0;
}

/** Section 1.8.2: `==`. */
export function equals(a: JuelValue, b: JuelValue): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (is(a, 'bigDecimal') || is(b, 'bigDecimal')) return decimalEquals(coerceToDecimal(a), coerceToDecimal(b));
  if (is(a, 'double') || is(b, 'double')) return coerceToDouble(a) === coerceToDouble(b);
  if (is(a, 'bigInteger') || is(b, 'bigInteger')) return coerceToBigInteger(a) === coerceToBigInteger(b);
  if (isIntegral(a) || isIntegral(b)) return coerceToLong(a) === coerceToLong(b);
  if (typeof a === 'boolean' || typeof b === 'boolean') return coerceToBoolean(a) === coerceToBoolean(b);
  if (typeof a === 'string' || typeof b === 'string') return coerceToString(a) === coerceToString(b);
  return javaEquals(a, b);
}

/** `Object.equals`: type-sensitive for numbers (`Long.equals(Double)` is false), deep for lists and maps. */
export function javaEquals(a: JuelValue, b: JuelValue): boolean {
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b;
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'long':
    case 'bigInteger':
      return a.value === (b as typeof a).value;
    case 'double':
      return Object.is(a.value, (b as typeof a).value) || (a.value === (b as typeof a).value && a.value !== 0);
    case 'bigDecimal':
      return decimalEquals(decimalOf(a), decimalOf(b as typeof a));
    case 'list': {
      const other = b as ListValue;
      return a.items.length === other.items.length && a.items.every((item, i) => javaEquals(item, other.items[i]));
    }
    case 'map': {
      const other = b as MapValue;
      if (a.entries.length !== other.entries.length) return false;
      const lookup = new Map(other.entries);
      return a.entries.every(([key, item]) => lookup.has(key) && javaEquals(item, lookup.get(key) ?? null));
    }
    default:
      return a.object === (b as HostValue).object;
  }
}

/** Section 1.10: `empty`. */
export function isEmpty(value: JuelValue): boolean {
  if (value === null || value === '') return true;
  if (isList(value)) return value.items.length === 0;
  if (isMap(value)) return value.entries.length === 0;
  return false;
}

export { LONG_MAX, LONG_MIN };
