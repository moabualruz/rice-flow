// Java number semantics the EL needs, without the Java runtime: 64-bit long arithmetic that wraps, Double.toString,
// the Long.valueOf and Double.valueOf grammars, and java.math.BigDecimal as an unscaled BigInt plus a scale. Pure and
// deterministic: no host locale, time or random state.

export const LONG_MIN = -(2n ** 63n);
export const LONG_MAX = 2n ** 63n - 1n;
/** 2^63 as a double (exact), the first double past the Long range. */
export const TWO_63 = 2 ** 63;

/** Java long arithmetic: two's complement, wraps on overflow. */
export const wrapLong = (value: bigint): bigint => BigInt.asIntN(64, value);

/** Java `(long) d`: NaN is 0, out-of-range values saturate, the rest truncate toward zero. */
export function doubleToLong(value: number): bigint {
  if (Number.isNaN(value)) return 0n;
  if (value >= TWO_63) return LONG_MAX;
  if (value <= -TWO_63) return LONG_MIN;
  return BigInt(Math.trunc(value));
}

/** Java `(int) d`, then widened: used for list indexes and int parameters. */
export function doubleToInt(value: number): number {
  if (Number.isNaN(value)) return 0;
  if (value >= 2147483647) return 2147483647;
  if (value <= -2147483648) return -2147483648;
  return Math.trunc(value);
}

/** Java `(int) l` on a long: keeps the low 32 bits. */
export const longToInt = (value: bigint): number => Number(BigInt.asIntN(32, value));

const LONG_PATTERN = /^[+-]?[0-9]+$/;

/** `Long.valueOf(String)`: an optional sign and decimal digits, in range. Undefined when the text is not a long. */
export function parseJavaLong(text: string): bigint | undefined {
  if (!LONG_PATTERN.test(text)) return undefined;
  const value = BigInt(text);
  return value < LONG_MIN || value > LONG_MAX ? undefined : value;
}

const DOUBLE_PATTERN = /^[+-]?(?:NaN|Infinity|(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?[fFdD]?)$/;

/** `Double.valueOf(String)`: trims characters up to U+0020, accepts NaN, Infinity and a type suffix. Hex is not used. */
export function parseJavaDouble(text: string): number | undefined {
  let start = 0;
  let end = text.length;
  while (start < end && text.charCodeAt(start) <= 0x20) start++;
  while (end > start && text.charCodeAt(end - 1) <= 0x20) end--;
  const trimmed = text.slice(start, end);
  if (!DOUBLE_PATTERN.test(trimmed)) return undefined;
  const body = trimmed.replace(/[fFdD]$/, '');
  if (body.endsWith('NaN')) return Number.NaN;
  if (body.endsWith('Infinity')) return body.startsWith('-') ? -Infinity : Infinity;
  return Number(body);
}

/** `Double.toString(double)`: shortest round-trip digits, plain between 10^-3 and 10^7, otherwise `d.dddE<n>`. */
export function javaDoubleToString(value: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Infinity) return 'Infinity';
  if (value === -Infinity) return '-Infinity';
  if (value === 0) return Object.is(value, -0) ? '-0.0' : '0.0';
  const magnitude = Math.abs(value);
  if (magnitude >= 1e-3 && magnitude < 1e7) {
    const text = String(value);
    return text.includes('.') ? text : `${text}.0`;
  }
  const [mantissa, exponent] = value.toExponential().split('e');
  const digits = mantissa.includes('.') ? mantissa : `${mantissa}.0`;
  return `${digits}E${exponent.startsWith('+') ? exponent.slice(1) : exponent}`;
}

// ---- BigDecimal ------------------------------------------------------------------------------------

/** java.math.BigDecimal: the value is `unscaled * 10^-scale`. */
export interface Decimal {
  readonly unscaled: bigint;
  readonly scale: number;
}

/** The largest BigDecimal scale magnitude a parsed string may have. */
export const MAX_DECIMAL_SCALE = 100_000;

const DECIMAL_PATTERN = /^([+-]?)([0-9]*)(?:\.([0-9]*))?(?:[eE]([+-]?[0-9]+))?$/;

/** `new BigDecimal(String)`. Undefined when the text is not a BigDecimal literal. */
export function parseDecimal(text: string): Decimal | undefined {
  const match = DECIMAL_PATTERN.exec(text);
  if (!match) return undefined;
  const [, sign, whole, fraction = '', exponent] = match;
  if (whole.length === 0 && fraction.length === 0) return undefined;
  const digits = BigInt(`${whole}${fraction}` || '0');
  const scale = fraction.length - (exponent === undefined ? 0 : Number(exponent));
  // Java allows any int scale; a bounded evaluator refuses scales whose plain form would not fit in memory.
  if (Math.abs(scale) > MAX_DECIMAL_SCALE) return undefined;
  return { unscaled: sign === '-' ? -digits : digits, scale };
}

const pow10 = (n: number): bigint => 10n ** BigInt(n);

/** The exact decimal value of a finite double (`new BigDecimal(double)`). */
export function decimalFromDouble(value: number): Decimal {
  if (!Number.isFinite(value)) throw new RangeError('not a finite double');
  if (value === 0) return { unscaled: 0n, scale: 0 };
  // value = mantissa * 2^exponent with an integral mantissa.
  let exponent = 0;
  let mantissa = value;
  while (!Number.isInteger(mantissa)) {
    mantissa *= 2;
    exponent--;
  }
  let unscaled = BigInt(mantissa);
  if (exponent === 0) return { unscaled, scale: 0 };
  // m * 2^-k = m * 5^k / 10^k.
  const k = -exponent;
  unscaled *= 5n ** BigInt(k);
  return normalizeTrailing({ unscaled, scale: k }, 0);
}

/** Removes trailing zeros while the scale stays at or above `minScale`. */
function normalizeTrailing(value: Decimal, minScale: number): Decimal {
  let { unscaled, scale } = value;
  while (scale > minScale && unscaled % 10n === 0n && unscaled !== 0n) {
    unscaled /= 10n;
    scale--;
  }
  return { unscaled, scale };
}

export const decimalFromBigInt = (value: bigint): Decimal => ({ unscaled: value, scale: 0 });

function align(a: Decimal, b: Decimal): [bigint, bigint, number] {
  if (a.scale === b.scale) return [a.unscaled, b.unscaled, a.scale];
  if (a.scale > b.scale) return [a.unscaled, b.unscaled * pow10(a.scale - b.scale), a.scale];
  return [a.unscaled * pow10(b.scale - a.scale), b.unscaled, b.scale];
}

export function decimalAdd(a: Decimal, b: Decimal): Decimal {
  const [x, y, scale] = align(a, b);
  return { unscaled: x + y, scale };
}

export function decimalSubtract(a: Decimal, b: Decimal): Decimal {
  const [x, y, scale] = align(a, b);
  return { unscaled: x - y, scale };
}

export const decimalMultiply = (a: Decimal, b: Decimal): Decimal => ({ unscaled: a.unscaled * b.unscaled, scale: a.scale + b.scale });

export const decimalNegate = (a: Decimal): Decimal => ({ unscaled: -a.unscaled, scale: a.scale });

export function decimalCompare(a: Decimal, b: Decimal): number {
  const [x, y] = align(a, b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** `BigDecimal.equals`: value and scale. */
export const decimalEquals = (a: Decimal, b: Decimal): boolean => a.unscaled === b.unscaled && a.scale === b.scale;

/** Rounds `numerator / denominator` (denominator positive) half up, away from zero on a tie. */
function divideHalfUp(numerator: bigint, denominator: bigint): bigint {
  const negative = numerator < 0n;
  const n = negative ? -numerator : numerator;
  const quotient = n / denominator;
  const remainder = n % denominator;
  const rounded = remainder * 2n >= denominator ? quotient + 1n : quotient;
  return negative ? -rounded : rounded;
}

/** `a.divide(b, RoundingMode.HALF_UP)`: the result keeps the dividend's scale. Undefined when b is zero. */
export function decimalDivideHalfUp(a: Decimal, b: Decimal): Decimal | undefined {
  if (b.unscaled === 0n) return undefined;
  // result = a / b at scale a.scale: unscaled = a.u * 10^(b.scale) / b.u, at scale a.scale.
  let numerator = a.unscaled * pow10(Math.max(0, b.scale));
  let denominator = b.unscaled * pow10(Math.max(0, -b.scale));
  if (denominator < 0n) {
    numerator = -numerator;
    denominator = -denominator;
  }
  return { unscaled: divideHalfUp(numerator, denominator), scale: a.scale };
}

/** `BigDecimal.toBigInteger()`: truncates toward zero. */
export function decimalToBigInt(a: Decimal): bigint {
  if (a.scale <= 0) return a.unscaled * pow10(-a.scale);
  return a.unscaled / pow10(a.scale);
}

/** `BigDecimal.doubleValue()`: correctly rounded. */
export const decimalToDouble = (a: Decimal): number => Number(decimalToScientific(a));

function decimalToScientific(a: Decimal): string {
  return `${a.unscaled}e${-a.scale}`;
}

/**
 * True when the JSON number text of the nearest double denotes exactly this decimal value (2.10 is the JSON number 2.1),
 * so a JSON number carries the value without loss.
 */
export function decimalIsJsonExact(a: Decimal): boolean {
  const d = decimalToDouble(a);
  if (!Number.isFinite(d)) return false;
  const text = parseDecimal(String(d));
  return text !== undefined && decimalCompare(text, a) === 0;
}

/** `BigDecimal.toString()`: plain when the scale is not negative and the adjusted exponent is at least -6. */
export function decimalToString(a: Decimal): string {
  const negative = a.unscaled < 0n;
  const digits = (negative ? -a.unscaled : a.unscaled).toString();
  const sign = negative ? '-' : '';
  const adjusted = digits.length - 1 - a.scale;
  if (a.scale >= 0 && adjusted >= -6) {
    if (a.scale === 0) return `${sign}${digits}`;
    const padded = digits.padStart(a.scale + 1, '0');
    return `${sign}${padded.slice(0, padded.length - a.scale)}.${padded.slice(padded.length - a.scale)}`;
  }
  const mantissa = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
  return `${sign}${mantissa}E${adjusted >= 0 ? '+' : ''}${adjusted}`;
}

/** `BigDecimal.toPlainString()`. */
export function decimalToPlainString(a: Decimal): string {
  if (a.scale <= 0) return (a.unscaled * pow10(-a.scale)).toString();
  return plainWithScale(a);
}

function plainWithScale(a: Decimal): string {
  const negative = a.unscaled < 0n;
  const digits = (negative ? -a.unscaled : a.unscaled).toString().padStart(a.scale + 1, '0');
  return `${negative ? '-' : ''}${digits.slice(0, digits.length - a.scale)}.${digits.slice(digits.length - a.scale)}`;
}

/** `BigDecimal.stripTrailingZeros()`. */
export function decimalStripTrailingZeros(a: Decimal): Decimal {
  if (a.unscaled === 0n) return { unscaled: 0n, scale: 0 };
  let { unscaled, scale } = a;
  while (unscaled % 10n === 0n) {
    unscaled /= 10n;
    scale--;
  }
  return { unscaled, scale };
}

/** `BigDecimal.setScale(n, RoundingMode.HALF_UP)`. */
export function decimalSetScaleHalfUp(a: Decimal, scale: number): Decimal {
  if (scale >= a.scale) return { unscaled: a.unscaled * pow10(scale - a.scale), scale };
  return { unscaled: divideHalfUp(a.unscaled, pow10(a.scale - scale)), scale };
}

/** `BigDecimal.precision()`. */
export const decimalPrecision = (a: Decimal): number => (a.unscaled < 0n ? -a.unscaled : a.unscaled).toString().length;

/** True when a string holds `.`, `e` or `E`: the EL arithmetic rules treat it as floating (EL 2.2 section 1.7). */
export const looksFloating = (text: string): boolean => /[.eE]/.test(text);
