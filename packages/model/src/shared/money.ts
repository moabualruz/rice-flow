// Exact money rules shared by API values and canonical models. No binary floating point:
// amounts are decimal strings with the currency's fixed minor units, converted only through
// bigint. The currency table must equal common.schema.json CurrencyCode (equivalence-tested).

export const CURRENCY_MINOR_UNITS = Object.freeze({
  AED: 2,
  BHD: 3,
  CAD: 2,
  EGP: 2,
  EUR: 2,
  GBP: 2,
  JOD: 3,
  JPY: 0,
  KWD: 3,
  OMR: 3,
  QAR: 2,
  SAR: 2,
  USD: 2,
} as const);

export type CurrencyCode = keyof typeof CURRENCY_MINOR_UNITS;
export const SUPPORTED_CURRENCIES = Object.freeze(Object.keys(CURRENCY_MINOR_UNITS) as CurrencyCode[]);

/** Non-negative decimal string: no sign, exponent, leading zeros or more than 18 integer digits. */
export const DECIMAL_AMOUNT_PATTERN = /^(?:0|[1-9][0-9]{0,17})(?:\.[0-9]{1,3})?$/;

export interface ExactMoney {
  readonly amount: string;
  readonly currency: CurrencyCode;
}

export function hasCurrencyScale(amount: string, currency: CurrencyCode): boolean {
  const dot = amount.indexOf('.');
  const scale = dot < 0 ? 0 : amount.length - dot - 1;
  return scale === CURRENCY_MINOR_UNITS[currency];
}

export function moneyToMinorUnits(money: ExactMoney): bigint {
  if (!DECIMAL_AMOUNT_PATTERN.test(money.amount) || !hasCurrencyScale(money.amount, money.currency)) {
    throw new RangeError('Money amount does not match the currency minor-unit contract');
  }
  return BigInt(money.amount.replace('.', ''));
}

export function minorUnitsToMoney(minorUnits: bigint, currency: CurrencyCode): ExactMoney {
  if (minorUnits < 0n) throw new RangeError('Money minor units must be non-negative');
  const scale = CURRENCY_MINOR_UNITS[currency];
  const digits = minorUnits.toString().padStart(scale + 1, '0');
  const amount = scale === 0 ? digits : `${digits.slice(0, digits.length - scale)}.${digits.slice(digits.length - scale)}`;
  if (!DECIMAL_AMOUNT_PATTERN.test(amount)) throw new RangeError('Money amount exceeds the contract bound');
  return { amount, currency };
}

/** Canonical model representation (safe integer minor units). Rejects values beyond Number.MAX_SAFE_INTEGER. */
export function toMinorUnitMoney(money: ExactMoney): { readonly currency: CurrencyCode; readonly minorUnits: number } {
  const minor = moneyToMinorUnits(money);
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('Money exceeds the safe integer minor-unit model bound');
  return { currency: money.currency, minorUnits: Number(minor) };
}
