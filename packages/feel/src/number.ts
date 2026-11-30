// FEEL numbers: IEEE 754 decimal128 semantics (34 significant digits, round half even, exponent range of decimal128)
// over decimal.js. A FeelNumber travels as `{ kind: 'number', decimal }`; the internal Num class carries the parsed
// Decimal so arithmetic does not re-parse strings, while plain objects from JSON or callers are accepted everywhere.
import { Decimal as DecimalJs } from 'decimal.js';
import type { FeelNumber } from './types.js';

export const Decimal = DecimalJs.clone({
  precision: 34,
  rounding: DecimalJs.ROUND_HALF_EVEN,
  toExpNeg: -35,
  toExpPos: 34,
  maxE: 6144,
  minE: -6176,
  modulo: DecimalJs.ROUND_FLOOR,
  crypto: false,
});
export type Dec = InstanceType<typeof Decimal>;
export type Rounding = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

/** Canonical decimal string: plain notation inside the exponent window, no trailing zeros, no negative zero. */
export function canonical(d: Dec): string {
  if (d.isZero()) return '0';
  return d.toString().replace('e', 'E');
}

export class Num implements FeelNumber {
  readonly kind = 'number' as const;
  readonly d: Dec;
  private text: string | undefined;
  constructor(d: Dec) {
    this.d = d;
  }
  get decimal(): string {
    if (this.text === undefined) this.text = canonical(this.d);
    return this.text;
  }
  toJSON(): FeelNumber {
    return { kind: 'number', decimal: this.decimal };
  }
}

const cache = new Map<number, Num>();
/** A number from a finite Decimal, or null when the result left the decimal128 range (overflow, NaN). */
export function num(d: Dec): Num | null {
  if (!d.isFinite()) return null;
  if (d.isZero() && d.isNeg()) return new Num(new Decimal(0));
  return new Num(d);
}

export function int(value: number): Num {
  let hit = cache.get(value);
  if (hit === undefined) {
    hit = new Num(new Decimal(value));
    if (cache.size < 1024) cache.set(value, hit);
  }
  return hit;
}

export function isNumber(value: unknown): value is FeelNumber {
  return typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind === 'number';
}

export function dec(value: FeelNumber): Dec {
  return value instanceof Num ? value.d : new Decimal(value.decimal);
}

/** A number from decimal text (FEEL numeric literal syntax or canonical text); undefined when the text is not a number. */
export function parseNumber(text: string): Num | null | undefined {
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(text)) return undefined;
  return num(new Decimal(text));
}

/** True when the number is an integer. */
export function isInteger(value: FeelNumber): boolean {
  return dec(value).isInteger();
}

/** The number as a safe JavaScript integer, or undefined when it is fractional or out of the safe range. */
export function toSafeInteger(value: FeelNumber): number | undefined {
  const d = dec(value);
  if (!d.isInteger()) return undefined;
  const n = d.toNumber();
  return Number.isSafeInteger(n) ? n : undefined;
}

/** Truncates toward zero to a safe integer (FEEL positions accept integers; fractions truncate). */
export function toTruncatedInteger(value: FeelNumber): number | undefined {
  const n = dec(value).trunc().toNumber();
  return Number.isSafeInteger(n) ? n : undefined;
}
