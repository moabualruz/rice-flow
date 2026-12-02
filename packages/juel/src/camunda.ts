// Camunda 7's internal context functions (Camunda 7.24 user guide, "Unified Expression Language", "Internal Context
// Functions"): currentUser(), currentUserGroups(), now() and dateTime(). Time is the evaluation's `now` (workflow time),
// never host time: dates are UTC epoch milliseconds computed with integer calendar arithmetic, no host Date. now() answers
// a java.util.Date and dateTime() a Joda-Time DateTime, as host objects with the methods real models use; at the JSON
// boundary both are ISO 8601 text.

import type { Json, JuelFunctionRegistry, JuelHostObject, JuelHostResult, JuelValue } from './types.js';
import { coerceToLong, coerceToString, JuelError, listValue } from './values.js';

const MS_PER_DAY = 86_400_000;

// ---- civil calendar (proleptic Gregorian, UTC) -------------------------------------------------------

/** Days since 1970-01-01 for a civil date (Howard Hinnant's days_from_civil). */
function daysFromCivil(y: number, m: number, d: number): number {
  const yy = m <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function civilFromDays(z: number): { y: number; m: number; d: number } {
  const zz = z + 719468;
  const era = Math.floor(zz / 146097);
  const doe = zz - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  return { y: yoe + era * 400 + (m <= 2 ? 1 : 0), m, d };
}

const isLeap = (y: number): boolean => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const daysInMonth = (y: number, m: number): number => [31, isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];

interface Fields {
  readonly y: number;
  readonly m: number;
  readonly d: number;
  readonly h: number;
  readonly min: number;
  readonly s: number;
  readonly ms: number;
}

function fields(epochMs: number): Fields {
  const days = Math.floor(epochMs / MS_PER_DAY);
  let rest = epochMs - days * MS_PER_DAY;
  const h = Math.floor(rest / 3_600_000);
  rest -= h * 3_600_000;
  const min = Math.floor(rest / 60_000);
  rest -= min * 60_000;
  const s = Math.floor(rest / 1000);
  return { ...civilFromDays(days), h, min, s, ms: rest - s * 1000 };
}

const toEpoch = (f: Fields): number => daysFromCivil(f.y, f.m, f.d) * MS_PER_DAY + f.h * 3_600_000 + f.min * 60_000 + f.s * 1000 + f.ms;

/** Adds months as Joda does: the day of month is clamped to the target month's length. */
function plusMonths(epochMs: number, months: number): number {
  const f = fields(epochMs);
  const total = f.y * 12 + (f.m - 1) + months;
  const y = Math.floor(total / 12);
  const m = total - y * 12 + 1;
  return toEpoch({ ...f, y, m, d: Math.min(f.d, daysInMonth(y, m)) });
}

const pad = (n: number, width: number): string => String(Math.abs(n)).padStart(width, '0');

/** ISO 8601 in UTC with milliseconds, as Joda's DateTime.toString() prints a UTC DateTime. */
export function isoInstant(epochMs: number): string {
  const f = fields(epochMs);
  const year = f.y < 0 ? `-${pad(f.y, 4)}` : f.y > 9999 ? `+${f.y}` : pad(f.y, 4);
  return `${year}-${pad(f.m, 2)}-${pad(f.d, 2)}T${pad(f.h, 2)}:${pad(f.min, 2)}:${pad(f.s, 2)}.${pad(f.ms, 3)}Z`;
}

const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?(Z|[+-]\d{2}(?::?\d{2})?)?$/;

/** Parses the evaluation's `now` (ISO 8601 date-time; a missing offset is UTC) to epoch milliseconds. */
export function parseInstant(text: string): number | undefined {
  const m = ISO.exec(text);
  if (!m) return undefined;
  const [, y, mo, d, h = '0', mi = '0', s = '0', frac = '', zone = 'Z'] = m;
  const f: Fields = { y: Number(y), m: Number(mo), d: Number(d), h: Number(h), min: Number(mi), s: Number(s), ms: Number(frac.padEnd(3, '0').slice(0, 3)) };
  if (f.m < 1 || f.m > 12 || f.d < 1 || f.d > daysInMonth(f.y, f.m) || f.h > 23 || f.min > 59 || f.s > 59) return undefined;
  let offset = 0;
  if (zone !== 'Z') {
    const digits = zone.replace(':', '');
    offset = (digits[0] === '-' ? -1 : 1) * (Number(digits.slice(1, 3)) * 60 + Number(digits.slice(3, 5) || '0')) * 60_000;
  }
  return toEpoch(f) - offset;
}

// ---- Joda DateTime.toString(pattern) --------------------------------------------------------------------

const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** ISO day of week: Monday 1 to Sunday 7 (1970-01-01 was a Thursday). */
const dayOfWeek = (epochMs: number): number => ((((Math.floor(epochMs / MS_PER_DAY) + 3) % 7) + 7) % 7) + 1;

/**
 * A fixed subset of Joda-Time's DateTimeFormat patterns, in English and UTC: y (year), M (month: M, MM, MMM, MMMM), d,
 * H, h, m, s, S (fraction), a (AM or PM), E (day name: E to EEE short, EEEE long), Z (offset, always +0000 or +00:00),
 * quoted literal text and any other non-letter. Another letter is an error rather than a guess.
 */
export function formatPattern(epochMs: number, pattern: string): string {
  const f = fields(epochMs);
  let out = '';
  for (let i = 0; i < pattern.length; ) {
    const c = pattern[i];
    if (c === "'") {
      const close = pattern.indexOf("'", i + 1);
      if (close === i + 1) out += "'";
      else out += pattern.slice(i + 1, close < 0 ? pattern.length : close);
      i = close < 0 ? pattern.length : close + 1;
      continue;
    }
    if (!/[A-Za-z]/.test(c)) {
      out += c;
      i++;
      continue;
    }
    let n = 1;
    while (pattern[i + n] === c) n++;
    i += n;
    switch (c) {
      case 'y':
      case 'Y':
        out += n === 2 ? pad(f.y % 100, 2) : pad(f.y, n);
        break;
      case 'M':
        out += n >= 4 ? MONTH_NAMES[f.m - 1] : n === 3 ? MONTH_NAMES[f.m - 1].slice(0, 3) : pad(f.m, n);
        break;
      case 'd':
        out += pad(f.d, n);
        break;
      case 'H':
        out += pad(f.h, n);
        break;
      case 'h':
        out += pad(f.h % 12 === 0 ? 12 : f.h % 12, n);
        break;
      case 'm':
        out += pad(f.min, n);
        break;
      case 's':
        out += pad(f.s, n);
        break;
      case 'S':
        out += pad(f.ms, 3).padEnd(n, '0').slice(0, n);
        break;
      case 'a':
        out += f.h < 12 ? 'AM' : 'PM';
        break;
      case 'E': {
        const name = DAY_NAMES[dayOfWeek(epochMs) - 1];
        out += n >= 4 ? name : name.slice(0, 3);
        break;
      }
      case 'Z':
        out += n === 1 ? '+0000' : '+00:00';
        break;
      default:
        throw new JuelError('juel.invocation', `toString: pattern letter ${c} is not supported`);
    }
  }
  return out;
}

// ---- host objects -------------------------------------------------------------------------------------

const INSTANTS = new WeakMap<JuelHostObject, number>();
const ok = (value: JuelValue): JuelHostResult => ({ ok: true, value });
const fail = (code: string, message: string): JuelHostResult => ({ ok: false, failure: { code, message } });
const longValue = (n: number): JuelValue => ({ kind: 'long', value: String(n) });
const bool = (b: boolean): JuelValue => b;

/** The epoch milliseconds of a date argument (a DateTime, a Date, or ISO text). */
function instantOf(value: JuelValue, method: string): number {
  if (value !== null && typeof value === 'object' && value.kind === 'object') {
    const ms = INSTANTS.get(value.object);
    if (ms !== undefined) return ms;
  }
  if (typeof value === 'string') {
    const ms = parseInstant(value);
    if (ms !== undefined) return ms;
  }
  if (value !== null && typeof value === 'object' && value.kind === 'long') return Number(value.value);
  throw new JuelError('juel.coercion', `${method}: the argument is not a date`);
}

const int = (value: JuelValue): number => {
  const n = Number(coerceToLong(value));
  if (!Number.isSafeInteger(n)) throw new JuelError('juel.arithmetic', 'the amount is out of range');
  return n;
};

function hostObject(type: string, epochMs: number, methods: Readonly<Record<string, (args: readonly JuelValue[]) => JuelValue>>, javaString: () => string): JuelHostObject {
  const object: JuelHostObject = {
    type,
    get(property) {
      // Bean properties: getX() is readable as `x`.
      const getter = methods[`get${property[0]?.toUpperCase() ?? ''}${property.slice(1)}/0`] ?? methods[`is${property[0]?.toUpperCase() ?? ''}${property.slice(1)}/0`];
      return getter ? call(() => getter([])) : fail('juel.property-not-found', `property ${property} not found on ${type}`);
    },
    invoke(method, args) {
      const impl = method === 'toString' && args.length === 0 ? () => javaString() : methods[`${method}/${args.length}`];
      return impl ? call(() => impl(args)) : fail('juel.method-not-found', `method ${method} with ${args.length} parameter(s) not found on ${type}`);
    },
    toJson: (): Json => isoInstant(epochMs),
  };
  INSTANTS.set(object, epochMs);
  return object;
}

function call(run: () => JuelValue): JuelHostResult {
  try {
    return ok(run());
  } catch (error) {
    if (error instanceof JuelError) return fail(error.code, error.message);
    throw error;
  }
}

const SHORT_DAYS = DAY_NAMES.map((n) => n.slice(0, 3));
const SHORT_MONTHS = MONTH_NAMES.map((n) => n.slice(0, 3));

/** A java.util.Date at `epochMs`, printed as the JVM prints it in UTC. */
export function javaDate(epochMs: number): JuelHostObject {
  const compare = (x: JuelValue, method: string): number => Math.sign(epochMs - instantOf(x, method));
  return hostObject(
    'java.util.Date',
    epochMs,
    {
      'getTime/0': () => longValue(epochMs),
      'before/1': ([x]) => bool(compare(x, 'before') < 0),
      'after/1': ([x]) => bool(compare(x, 'after') > 0),
      'compareTo/1': ([x]) => longValue(compare(x, 'compareTo')),
      'equals/1': ([x]) => bool(x !== null && typeof x === 'object' && x.kind === 'object' && INSTANTS.get(x.object) === epochMs),
    },
    () => {
      const f = fields(epochMs);
      return `${SHORT_DAYS[dayOfWeek(epochMs) - 1]} ${SHORT_MONTHS[f.m - 1]} ${pad(f.d, 2)} ${pad(f.h, 2)}:${pad(f.min, 2)}:${pad(f.s, 2)} UTC ${f.y}`;
    },
  );
}

/** A Joda-Time DateTime in UTC at `epochMs`. `now` backs isBeforeNow and isAfterNow. */
export function jodaDateTime(epochMs: number, now: number): JuelHostObject {
  const at = (ms: number): JuelValue => ({ kind: 'object', object: jodaDateTime(ms, now) });
  const shift = (unitMs: number) => (args: readonly JuelValue[]) => at(epochMs + int(args[0]) * unitMs);
  const f = fields(epochMs);
  const withFields = (change: Partial<Fields>): JuelValue => {
    const next = { ...f, ...change };
    if (
      next.m < 1 ||
      next.m > 12 ||
      next.d < 1 ||
      next.d > daysInMonth(next.y, next.m) ||
      next.h > 23 ||
      next.min > 59 ||
      next.s > 59 ||
      next.ms > 999 ||
      next.h < 0 ||
      next.min < 0 ||
      next.s < 0 ||
      next.ms < 0
    ) {
      throw new JuelError('juel.invocation', 'IllegalFieldValueException: a date or time field is out of range');
    }
    return at(toEpoch(next));
  };
  const methods: Record<string, (args: readonly JuelValue[]) => JuelValue> = {
    'plusYears/1': ([n]) => at(plusMonths(epochMs, int(n) * 12)),
    'plusMonths/1': ([n]) => at(plusMonths(epochMs, int(n))),
    'plusWeeks/1': shift(7 * MS_PER_DAY),
    'plusDays/1': shift(MS_PER_DAY),
    'plusHours/1': shift(3_600_000),
    'plusMinutes/1': shift(60_000),
    'plusSeconds/1': shift(1000),
    'plusMillis/1': shift(1),
    'minusYears/1': ([n]) => at(plusMonths(epochMs, -int(n) * 12)),
    'minusMonths/1': ([n]) => at(plusMonths(epochMs, -int(n))),
    'minusWeeks/1': ([n]) => at(epochMs - int(n) * 7 * MS_PER_DAY),
    'minusDays/1': ([n]) => at(epochMs - int(n) * MS_PER_DAY),
    'minusHours/1': ([n]) => at(epochMs - int(n) * 3_600_000),
    'minusMinutes/1': ([n]) => at(epochMs - int(n) * 60_000),
    'minusSeconds/1': ([n]) => at(epochMs - int(n) * 1000),
    'minusMillis/1': ([n]) => at(epochMs - int(n)),
    'withTime/4': ([h, m, s, ms]) => withFields({ h: int(h), min: int(m), s: int(s), ms: int(ms) }),
    'withTimeAtStartOfDay/0': () => withFields({ h: 0, min: 0, s: 0, ms: 0 }),
    'withDate/3': ([y, m, d]) => withFields({ y: int(y), m: int(m), d: int(d) }),
    'withYear/1': ([n]) => withFields({ y: int(n) }),
    'withMonthOfYear/1': ([n]) => withFields({ m: int(n) }),
    'withDayOfMonth/1': ([n]) => withFields({ d: int(n) }),
    'withHourOfDay/1': ([n]) => withFields({ h: int(n) }),
    'withMinuteOfHour/1': ([n]) => withFields({ min: int(n) }),
    'withSecondOfMinute/1': ([n]) => withFields({ s: int(n) }),
    'withMillisOfSecond/1': ([n]) => withFields({ ms: int(n) }),
    'toDate/0': () => ({ kind: 'object', object: javaDate(epochMs) }),
    'toString/1': ([pattern]) => formatPattern(epochMs, coerceToString(pattern)),
    'getMillis/0': () => longValue(epochMs),
    'getYear/0': () => longValue(f.y),
    'getMonthOfYear/0': () => longValue(f.m),
    'getDayOfMonth/0': () => longValue(f.d),
    'getDayOfWeek/0': () => longValue(dayOfWeek(epochMs)),
    'getDayOfYear/0': () => longValue(daysFromCivil(f.y, f.m, f.d) - daysFromCivil(f.y, 1, 1) + 1),
    'getHourOfDay/0': () => longValue(f.h),
    'getMinuteOfHour/0': () => longValue(f.min),
    'getSecondOfMinute/0': () => longValue(f.s),
    'getMillisOfSecond/0': () => longValue(f.ms),
    'isBefore/1': ([x]) => bool(epochMs < instantOf(x, 'isBefore')),
    'isAfter/1': ([x]) => bool(epochMs > instantOf(x, 'isAfter')),
    'isEqual/1': ([x]) => bool(epochMs === instantOf(x, 'isEqual')),
    'isBeforeNow/0': () => bool(epochMs < now),
    'isAfterNow/0': () => bool(epochMs > now),
    'isEqualNow/0': () => bool(epochMs === now),
    'equals/1': ([x]) => bool(x !== null && typeof x === 'object' && x.kind === 'object' && x.object.type === 'org.joda.time.DateTime' && INSTANTS.get(x.object) === epochMs),
    'compareTo/1': ([x]) => longValue(Math.sign(epochMs - instantOf(x, 'compareTo'))),
  };
  return hostObject('org.joda.time.DateTime', epochMs, methods, () => isoInstant(epochMs));
}

// ---- the registry -----------------------------------------------------------------------------------------

export interface CamundaFunctionOptions {
  /** The authenticated user, if any: currentUser() and currentUserGroups() answer null without one, as Camunda does. */
  readonly user?: { readonly id: string; readonly groups: readonly string[] };
}

/**
 * Camunda 7's internal context functions for an evaluation at `now` (ISO 8601; the engine's workflow time). An invalid
 * `now` makes now() and dateTime() fail with `juel.host` rather than guess.
 */
export function camundaFunctions(now: string, options: CamundaFunctionOptions = {}): JuelFunctionRegistry {
  const instant = parseInstant(now);
  const clock = (): number => {
    if (instant === undefined) throw new JuelError('juel.host', `the evaluation time ${JSON.stringify(now)} is not an ISO 8601 date-time`);
    return instant;
  };
  return Object.freeze({
    now: () => call(() => ({ kind: 'object', object: javaDate(clock()) })),
    dateTime: () => call(() => ({ kind: 'object', object: jodaDateTime(clock(), clock()) })),
    currentUser: () => ok(options.user?.id ?? null),
    currentUserGroups: () => ok(options.user ? listValue([...options.user.groups]) : null),
  });
}
