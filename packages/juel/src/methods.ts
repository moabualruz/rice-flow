// The fixed Java method table for method calls on values (EL 2.2 section 1.19, resolved as javax.el.BeanELResolver
// would on the JDK classes): String, List and Collection, Map, Long, Double, BigInteger, BigDecimal, Number, Boolean and
// Object. Arguments are coerced to the parameter types (section 1.18). Nothing else is reachable: host objects answer their
// own methods, and an unknown name or arity fails with `juel.method-not-found`.

import {
  type Decimal,
  decimalAdd,
  decimalCompare,
  decimalMultiply,
  decimalNegate,
  decimalPrecision,
  decimalStripTrailingZeros,
  decimalSubtract,
  decimalToBigInt,
  decimalToDouble,
  decimalToPlainString,
  doubleToInt,
  doubleToLong,
  longToInt,
  parseDecimal,
  wrapLong,
} from './numbers.js';
import type { JuelValue } from './types.js';
import {
  bigIntegerValue,
  coerceToBigInteger,
  coerceToDecimal,
  coerceToLong,
  coerceToString,
  compareStrings,
  decimalValue,
  doubleValue,
  isList,
  JuelError,
  javaEquals,
  javaType,
  type ListValue,
  listValue,
  longValue,
  type MapValue,
} from './values.js';

type Receiver = 'String' | 'List' | 'Map' | 'Long' | 'Double' | 'BigInteger' | 'BigDecimal' | 'Number' | 'Boolean' | 'Object';
type Impl = (self: JuelValue, args: readonly JuelValue[], maxLength: number) => JuelValue;

const limit = (message: string): never => {
  throw new JuelError('juel.limit', message);
};

const invocation = (message: string): never => {
  throw new JuelError('juel.invocation', message);
};

// ---- parameter coercion ---------------------------------------------------------------------------

const int = (value: JuelValue): number => longToInt(coerceToLong(value));
const str = (value: JuelValue): string => coerceToString(value);
/** A CharSequence parameter: no coercion applies to an interface type, so the argument must be a String. */
function chars(value: JuelValue, method: string): string {
  if (typeof value === 'string') return value;
  if (value === null) return invocation(`${method}: NullPointerException`);
  throw new JuelError('juel.coercion', `${method}: cannot coerce ${javaType(value)} to CharSequence`);
}
function collection(value: JuelValue, method: string): ListValue {
  if (isList(value)) return value;
  if (value === null) return invocation(`${method}: NullPointerException`);
  throw new JuelError('juel.coercion', `${method}: cannot coerce ${javaType(value)} to Collection`);
}

const asString = (self: JuelValue): string => self as string;
const asList = (self: JuelValue): ListValue => self as ListValue;
const asMap = (self: JuelValue): MapValue => self as MapValue;
const integerResult = (n: number): JuelValue => longValue(BigInt(n));

function checkIndex(index: number, length: number, method: string): void {
  if (index < 0 || index >= length) invocation(`${method}: index ${index} out of bounds for length ${length}`);
}

function checkRange(begin: number, end: number, length: number, method: string): void {
  if (begin < 0 || end > length || begin > end) invocation(`${method}: begin ${begin}, end ${end}, length ${length}`);
}

// ---- Java regex as ECMAScript ------------------------------------------------------------------------

function regex(pattern: string, method: string, flags = ''): RegExp {
  try {
    return new RegExp(pattern, flags);
  } catch {
    return invocation(`${method}: invalid regular expression ${pattern}`);
  }
}

/** A java.util.regex replacement (`$1`, `${name}`, `\$`) as an ECMAScript replacement. */
function replacement(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && i + 1 < text.length) {
      const next = text[++i];
      out += next === '$' ? '$$' : next;
    } else if (c === '$' && text[i + 1] === '{') {
      const close = text.indexOf('}', i);
      out += `$<${text.slice(i + 2, close)}>`;
      i = close;
    } else out += c;
  }
  return out;
}

/** `String.split(regex, limit)`: a zero limit drops trailing empty strings. */
function split(self: string, pattern: string, limit: number): JuelValue {
  if (self.length === 0) return listValue(['']);
  const re = regex(pattern, 'split', 'g');
  const parts: string[] = [];
  let start = 0;
  for (const match of self.matchAll(re)) {
    if (limit > 0 && parts.length === limit - 1) break;
    const index = match.index ?? 0;
    if (match[0].length === 0 && (index === 0 || index >= self.length)) continue;
    parts.push(self.slice(start, index));
    start = index + match[0].length;
  }
  parts.push(self.slice(start));
  if (limit === 0) while (parts.length > 1 && parts[parts.length - 1] === '') parts.pop();
  return listValue(parts);
}

function lastIndex(items: readonly JuelValue[], x: JuelValue): number {
  for (let i = items.length - 1; i >= 0; i--) if (javaEquals(items[i], x)) return i;
  return -1;
}

/** `String.hashCode()`. */
function stringHash(text: string): number {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (Math.imul(h, 31) + text.charCodeAt(i)) | 0;
  return h;
}

/** `String.trim()`: removes characters up to U+0020 at both ends. */
function javaTrim(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text.charCodeAt(start) <= 0x20) start++;
  while (end > start && text.charCodeAt(end - 1) <= 0x20) end--;
  return text.slice(start, end);
}

// ---- BigDecimal rounding ----------------------------------------------------------------------------

/** java.math.RoundingMode ordinals as BigDecimal's int constants: UP 0 to UNNECESSARY 7. */
function roundDecimal(value: Decimal, scale: number, mode: number): Decimal {
  if (scale >= value.scale) return { unscaled: value.unscaled * 10n ** BigInt(scale - value.scale), scale };
  const divisor = 10n ** BigInt(value.scale - scale);
  const negative = value.unscaled < 0n;
  const magnitude = negative ? -value.unscaled : value.unscaled;
  const quotient = magnitude / divisor;
  const remainder = magnitude % divisor;
  if (remainder === 0n) return { unscaled: value.unscaled / divisor, scale };
  const twice = remainder * 2n;
  let up: boolean;
  switch (mode) {
    case 0:
      up = true;
      break;
    case 1:
      up = false;
      break;
    case 2:
      up = !negative;
      break;
    case 3:
      up = negative;
      break;
    case 4:
      up = twice >= divisor;
      break;
    case 5:
      up = twice > divisor;
      break;
    case 6:
      up = twice > divisor || (twice === divisor && quotient % 2n === 1n);
      break;
    case 7:
      return invocation('setScale: rounding necessary');
    default:
      return invocation(`setScale: invalid rounding mode ${mode}`);
  }
  const rounded = up ? quotient + 1n : quotient;
  return { unscaled: negative ? -rounded : rounded, scale };
}

const bigDecimalOf = (self: JuelValue): Decimal => coerceToDecimal(self);
const bigIntegerOf = (self: JuelValue): bigint => coerceToBigInteger(self);
const numberDouble = (self: JuelValue): number => {
  const v = self as Exclude<JuelValue, null | boolean | string>;
  if (v.kind === 'double') return v.value;
  if (v.kind === 'bigDecimal') return decimalToDouble(parseDecimal(v.value) ?? { unscaled: 0n, scale: 0 });
  if (v.kind === 'long' || v.kind === 'bigInteger') return Number(BigInt(v.value));
  return invocation('not a number');
};
const numberLong = (self: JuelValue): bigint => {
  const v = self as Exclude<JuelValue, null | boolean | string>;
  if (v.kind === 'double') return doubleToLong(v.value);
  if (v.kind === 'long') return BigInt(v.value);
  if (v.kind === 'bigInteger') return wrapLong(BigInt(v.value));
  return wrapLong(decimalToBigInt(bigDecimalOf(self)));
};
const numberInt = (self: JuelValue): number => {
  const v = self as Exclude<JuelValue, null | boolean | string>;
  if (v.kind === 'double') return doubleToInt(v.value);
  return longToInt(numberLong(self));
};

/** `compareTo` between two values of the same Java type; a different type is a ClassCastException. */
function sameTypeCompare(self: JuelValue, other: JuelValue, method: string): JuelValue {
  if (other === null) return invocation(`${method}: NullPointerException`);
  if (javaType(self) !== javaType(other)) return invocation(`${method}: ClassCastException: ${javaType(other)} is not ${javaType(self)}`);
  let c: number;
  if (typeof self === 'string') c = compareStrings(self, other as string);
  else if (typeof self === 'boolean') c = self === other ? 0 : self ? 1 : -1;
  else if (javaType(self) === 'BigDecimal') c = decimalCompare(bigDecimalOf(self), bigDecimalOf(other));
  else if (javaType(self) === 'Double') {
    const x = numberDouble(self);
    const y = numberDouble(other);
    c = x < y ? -1 : x > y ? 1 : 0;
  } else {
    const x = BigInt((self as { value: string }).value);
    const y = BigInt((other as { value: string }).value);
    c = x < y ? -1 : x > y ? 1 : 0;
  }
  // String.compareTo answers the code unit or length difference; the other types answer -1, 0 or 1.
  return integerResult(typeof self === 'string' ? c : Math.sign(c));
}

// ---- The table --------------------------------------------------------------------------------------

/** Methods by receiver, then `name/arity`. */
const TABLE: Readonly<Record<Receiver, Readonly<Record<string, Impl>>>> = {
  String: {
    'length/0': (s) => integerResult(asString(s).length),
    'isEmpty/0': (s) => asString(s).length === 0,
    'isBlank/0': (s) => asString(s).trim().length === 0,
    'charAt/1': (s, [i]) => {
      const index = int(i);
      checkIndex(index, asString(s).length, 'charAt');
      return asString(s)[index];
    },
    'indexOf/1': (s, [x]) => integerResult(typeof x === 'string' || x === null ? asString(s).indexOf(chars(x, 'indexOf')) : asString(s).indexOf(String.fromCharCode(int(x)))),
    'indexOf/2': (s, [x, from]) =>
      integerResult(asString(s).indexOf(typeof x === 'string' || x === null ? chars(x, 'indexOf') : String.fromCharCode(int(x)), Math.max(0, int(from)))),
    'lastIndexOf/1': (s, [x]) => integerResult(asString(s).lastIndexOf(typeof x === 'string' || x === null ? chars(x, 'lastIndexOf') : String.fromCharCode(int(x)))),
    'lastIndexOf/2': (s, [x, from]) => {
      const f = int(from);
      if (f < 0) return integerResult(-1);
      return integerResult(asString(s).lastIndexOf(typeof x === 'string' || x === null ? chars(x, 'lastIndexOf') : String.fromCharCode(int(x)), f));
    },
    'substring/1': (s, [b]) => {
      const begin = int(b);
      checkRange(begin, asString(s).length, asString(s).length, 'substring');
      return asString(s).slice(begin);
    },
    'substring/2': (s, [b, e]) => {
      const begin = int(b);
      const end = int(e);
      checkRange(begin, end, asString(s).length, 'substring');
      return asString(s).slice(begin, end);
    },
    'contains/1': (s, [x]) => asString(s).includes(chars(x, 'contains')),
    'startsWith/1': (s, [x]) => asString(s).startsWith(chars(x, 'startsWith')),
    'startsWith/2': (s, [x, o]) => {
      const offset = int(o);
      return offset >= 0 && offset <= asString(s).length && asString(s).startsWith(chars(x, 'startsWith'), offset);
    },
    'endsWith/1': (s, [x]) => asString(s).endsWith(chars(x, 'endsWith')),
    'equalsIgnoreCase/1': (s, [x]) => typeof x === 'string' && asString(s).toUpperCase().toLowerCase() === x.toUpperCase().toLowerCase(),
    'compareTo/1': (s, [x]) => sameTypeCompare(s, typeof x === 'string' ? x : x === null ? null : str(x), 'compareTo'),
    'compareToIgnoreCase/1': (s, [x]) => integerResult(compareStrings(asString(s).toUpperCase().toLowerCase(), chars(x, 'compareToIgnoreCase').toUpperCase().toLowerCase())),
    'toUpperCase/0': (s) => asString(s).toUpperCase(),
    'toLowerCase/0': (s) => asString(s).toLowerCase(),
    'trim/0': (s) => javaTrim(asString(s)),
    'strip/0': (s) => asString(s).trim(),
    'concat/1': (s, [x]) => asString(s) + str(x),
    'replace/2': (s, [a, b]) => asString(s).split(chars(a, 'replace')).join(chars(b, 'replace')),
    'replaceAll/2': (s, [p, r]) => asString(s).replace(regex(str(p), 'replaceAll', 'g'), replacement(str(r))),
    'replaceFirst/2': (s, [p, r]) => asString(s).replace(regex(str(p), 'replaceFirst'), replacement(str(r))),
    'matches/1': (s, [p]) => regex(`^(?:${str(p)})$`, 'matches').test(asString(s)),
    'split/1': (s, [p]) => split(asString(s), str(p), 0),
    'split/2': (s, [p, l]) => split(asString(s), str(p), int(l)),
    'repeat/1': (s, [n], maxLength) => {
      const count = int(n);
      if (count < 0) return invocation(`repeat: count is negative: ${count}`);
      if (asString(s).length * count > maxLength) return limit(`repeat: ${asString(s).length * count} characters exceed maxStringLength ${maxLength}`);
      return asString(s).repeat(count);
    },
    'hashCode/0': (s) => integerResult(stringHash(asString(s))),
  },
  List: {
    'size/0': (s) => integerResult(asList(s).items.length),
    'isEmpty/0': (s) => asList(s).items.length === 0,
    'contains/1': (s, [x]) => asList(s).items.some((item) => javaEquals(item, x)),
    'containsAll/1': (s, [c]) => collection(c, 'containsAll').items.every((x) => asList(s).items.some((item) => javaEquals(item, x))),
    'get/1': (s, [i]) => {
      const index = int(i);
      checkIndex(index, asList(s).items.length, 'get');
      return asList(s).items[index];
    },
    'indexOf/1': (s, [x]) => integerResult(asList(s).items.findIndex((item) => javaEquals(item, x))),
    'lastIndexOf/1': (s, [x]) => integerResult(lastIndex(asList(s).items, x)),
    'subList/2': (s, [b, e]) => {
      const begin = int(b);
      const end = int(e);
      checkRange(begin, end, asList(s).items.length, 'subList');
      return listValue(asList(s).items.slice(begin, end));
    },
  },
  Map: {
    'size/0': (s) => integerResult(asMap(s).entries.length),
    'isEmpty/0': (s) => asMap(s).entries.length === 0,
    'containsKey/1': (s, [k]) => typeof k === 'string' && asMap(s).entries.some(([key]) => key === k),
    'containsValue/1': (s, [x]) => asMap(s).entries.some(([, item]) => javaEquals(item, x)),
    'get/1': (s, [k]) => (typeof k === 'string' ? (asMap(s).entries.find(([key]) => key === k)?.[1] ?? null) : null),
    'getOrDefault/2': (s, [k, d]) => {
      const entry = typeof k === 'string' ? asMap(s).entries.find(([key]) => key === k) : undefined;
      return entry ? entry[1] : d;
    },
    'keySet/0': (s) => listValue(asMap(s).entries.map(([key]) => key)),
    'values/0': (s) => listValue(asMap(s).entries.map(([, item]) => item)),
  },
  Long: {
    'hashCode/0': (s) => {
      const v = BigInt.asUintN(64, numberLong(s));
      return integerResult(Number(BigInt.asIntN(32, v ^ (v >> 32n))));
    },
  },
  Double: {
    'isNaN/0': (s) => Number.isNaN(numberDouble(s)),
    'isInfinite/0': (s) => Math.abs(numberDouble(s)) === Infinity,
  },
  BigInteger: {
    'add/1': (s, [x]) => bigIntegerValue(bigIntegerOf(s) + bigIntegerOf(x)),
    'subtract/1': (s, [x]) => bigIntegerValue(bigIntegerOf(s) - bigIntegerOf(x)),
    'multiply/1': (s, [x]) => bigIntegerValue(bigIntegerOf(s) * bigIntegerOf(x)),
    'divide/1': (s, [x]) => {
      const d = bigIntegerOf(x);
      if (d === 0n) return invocation('divide: BigInteger divide by zero');
      return bigIntegerValue(bigIntegerOf(s) / d);
    },
    'remainder/1': (s, [x]) => {
      const d = bigIntegerOf(x);
      if (d === 0n) return invocation('remainder: BigInteger divide by zero');
      return bigIntegerValue(bigIntegerOf(s) % d);
    },
    'mod/1': (s, [x]) => {
      const m = bigIntegerOf(x);
      if (m <= 0n) return invocation('mod: BigInteger modulus not positive');
      return bigIntegerValue(((bigIntegerOf(s) % m) + m) % m);
    },
    'pow/1': (s, [x], maxLength) => {
      const e = int(x);
      if (e < 0) return invocation('pow: negative exponent');
      const digits = bigIntegerOf(s).toString().replace('-', '').length * e;
      if (digits > maxLength) return limit(`pow: a result of about ${digits} digits exceeds maxStringLength ${maxLength}`);
      return bigIntegerValue(bigIntegerOf(s) ** BigInt(e));
    },
    'abs/0': (s) => {
      const v = bigIntegerOf(s);
      return bigIntegerValue(v < 0n ? -v : v);
    },
    'negate/0': (s) => bigIntegerValue(-bigIntegerOf(s)),
    'signum/0': (s) => {
      const v = bigIntegerOf(s);
      return integerResult(v < 0n ? -1 : v > 0n ? 1 : 0);
    },
  },
  BigDecimal: {
    'add/1': (s, [x]) => decimalValue(decimalAdd(bigDecimalOf(s), coerceToDecimal(x))),
    'subtract/1': (s, [x]) => decimalValue(decimalSubtract(bigDecimalOf(s), coerceToDecimal(x))),
    'multiply/1': (s, [x]) => decimalValue(decimalMultiply(bigDecimalOf(s), coerceToDecimal(x))),
    'negate/0': (s) => decimalValue(decimalNegate(bigDecimalOf(s))),
    'abs/0': (s) => {
      const v = bigDecimalOf(s);
      return decimalValue(v.unscaled < 0n ? decimalNegate(v) : v);
    },
    'signum/0': (s) => {
      const v = bigDecimalOf(s).unscaled;
      return integerResult(v < 0n ? -1 : v > 0n ? 1 : 0);
    },
    'scale/0': (s) => integerResult(bigDecimalOf(s).scale),
    'precision/0': (s) => integerResult(decimalPrecision(bigDecimalOf(s))),
    'setScale/1': (s, [n]) => decimalValue(roundDecimal(bigDecimalOf(s), int(n), 7)),
    'setScale/2': (s, [n, mode]) => decimalValue(roundDecimal(bigDecimalOf(s), int(n), int(mode))),
    'stripTrailingZeros/0': (s) => decimalValue(decimalStripTrailingZeros(bigDecimalOf(s))),
    'toPlainString/0': (s) => decimalToPlainString(bigDecimalOf(s)),
    'toBigInteger/0': (s) => bigIntegerValue(decimalToBigInt(bigDecimalOf(s))),
    'compareTo/1': (s, [x]) => sameTypeCompare(s, x, 'compareTo'),
  },
  Number: {
    'intValue/0': (s) => integerResult(numberInt(s)),
    'longValue/0': (s) => longValue(numberLong(s)),
    'shortValue/0': (s) => integerResult((numberInt(s) << 16) >> 16),
    'byteValue/0': (s) => integerResult((numberInt(s) << 24) >> 24),
    'doubleValue/0': (s) => doubleValue(numberDouble(s)),
    'floatValue/0': (s) => doubleValue(Math.fround(numberDouble(s))),
    'compareTo/1': (s, [x]) => sameTypeCompare(s, x, 'compareTo'),
  },
  Boolean: {
    'booleanValue/0': (s) => s,
    'compareTo/1': (s, [x]) => sameTypeCompare(s, x, 'compareTo'),
    'hashCode/0': (s) => integerResult(s ? 1231 : 1237),
  },
  Object: {
    'toString/0': (s) => coerceToString(s),
    'equals/1': (s, [x]) => javaEquals(s, x),
  },
};

const RECEIVERS: Readonly<Record<string, readonly Receiver[]>> = {
  String: ['String', 'Object'],
  Boolean: ['Boolean', 'Object'],
  Long: ['Long', 'Number', 'Object'],
  Double: ['Double', 'Number', 'Object'],
  BigInteger: ['BigInteger', 'Number', 'Object'],
  BigDecimal: ['BigDecimal', 'Number', 'Object'],
  List: ['List', 'Object'],
  Map: ['Map', 'Object'],
};

/** Every `Type.name/arity` the table answers, for documentation and tests. */
export const METHOD_TABLE: readonly string[] = Object.entries(TABLE)
  .flatMap(([receiver, methods]) => Object.keys(methods).map((key) => `${receiver}.${key}`))
  .sort();

/** Invokes a fixed-table method on a value that is not null and not a host object. */
export function invokeMethod(self: Exclude<JuelValue, null>, name: string, args: readonly JuelValue[], maxLength: number): JuelValue {
  const type = javaType(self);
  for (const receiver of RECEIVERS[type] ?? ['Object']) {
    const impl = TABLE[receiver][`${name}/${args.length}`];
    if (impl) return impl(self, args, maxLength);
  }
  throw new JuelError('juel.method-not-found', `method ${name} with ${args.length} parameter(s) not found on ${type}`);
}

/** Bean properties of value types (`"".empty`, `"".blank`), as BeanELResolver finds their `is` getters. */
export function valueProperty(self: Exclude<JuelValue, null>, name: string): JuelValue {
  if (typeof self === 'string' && name === 'empty') return self.length === 0;
  if (typeof self === 'string' && name === 'blank') return self.trim().length === 0;
  if (typeof self === 'string' && name === 'bytes') return listValue([...new TextEncoderLike(self)].map((b) => integerResult(b)));
  throw new JuelError('juel.property-not-found', `property ${name} not found on type ${javaType(self)}`);
}

/** UTF-8 bytes as Java signed bytes, without the host TextEncoder. */
class TextEncoderLike implements Iterable<number> {
  constructor(private readonly text: string) {}
  *[Symbol.iterator](): Iterator<number> {
    for (const ch of this.text) {
      const cp = ch.codePointAt(0) ?? 0;
      const bytes =
        cp < 0x80
          ? [cp]
          : cp < 0x800
            ? [0xc0 | (cp >> 6), 0x80 | (cp & 63)]
            : cp < 0x10000
              ? [0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63)]
              : [0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63)];
      for (const b of bytes) yield (b << 24) >> 24;
    }
  }
}
