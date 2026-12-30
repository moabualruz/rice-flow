// FEEL temporal values: proleptic Gregorian dates over the full FEEL year range (-999999999..999999999), wall clock
// times with optional fixed offsets or IANA zones, date and time values and the two duration kinds. Calendar math is
// owned (epoch day arithmetic); IANA zone offsets come from the ECMAScript Intl time zone data with an explicit locale,
// never the host default zone. Instants are BigInt nanoseconds, so comparisons and differences are exact.
import type { FeelClock, FeelDate, FeelDateTime, FeelDaysTimeDuration, FeelTime, FeelYearsMonthsDuration } from './types.js';

export const MAX_YEAR = 999_999_999;
const NS = 1_000_000_000n;
const DAY_SECONDS = 86_400n;
const DAY_NS = DAY_SECONDS * NS;

const floorDiv = (a: number, b: number) => Math.floor(a / b);

export function isLeap(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number): number {
  return month === 2 ? (isLeap(year) ? 29 : 28) : [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

/** Days since 1970-01-01 (Hinnant's days_from_civil, valid for every integer year). */
export function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = floorDiv(y, 400);
  const yoe = y - era * 400;
  const mp = (month + 9) % 12;
  const doy = floorDiv(153 * mp + 2, 5) + day - 1;
  const doe = yoe * 365 + floorDiv(yoe, 4) - floorDiv(yoe, 100) + doy;
  return era * 146097 + doe - 719468;
}

export function civilFromDays(days: number): { year: number; month: number; day: number } {
  const z = days + 719468;
  const era = floorDiv(z, 146097);
  const doe = z - era * 146097;
  const yoe = floorDiv(doe - floorDiv(doe, 1460) + floorDiv(doe, 36524) - floorDiv(doe, 146096), 365);
  const doy = doe - (365 * yoe + floorDiv(yoe, 4) - floorDiv(yoe, 100));
  const mp = floorDiv(5 * doy + 2, 153);
  const day = doy - floorDiv(153 * mp + 2, 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  return { year: era * 400 + yoe + (month <= 2 ? 1 : 0), month, day };
}

/** ISO weekday: 1 Monday .. 7 Sunday. */
export function weekday(days: number): number {
  return ((((days + 3) % 7) + 7) % 7) + 1;
}

// ---------------------------------------------------------------------------------------------------------------
// Constructors (validating). Each returns undefined for an invalid value.

export function makeDate(year: number, month: number, day: number): FeelDate | undefined {
  if (![year, month, day].every(Number.isInteger)) return undefined;
  if (Math.abs(year) > MAX_YEAR || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return undefined;
  return Object.freeze({ kind: 'date', year, month, day });
}

export function dateFromDays(days: number): FeelDate | undefined {
  const c = civilFromDays(days);
  return makeDate(c.year, c.month, c.day);
}

const zoneCache = new Map<string, Intl.DateTimeFormat>();
function zoneFormat(zone: string): Intl.DateTimeFormat | null {
  const key = zone.toLowerCase();
  let format = zoneCache.get(key);
  if (format === undefined) {
    try {
      format = new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        hourCycle: 'h23',
        era: 'short',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
      });
    } catch {
      return null;
    }
    zoneCache.set(key, format);
  }
  return format;
}

export function isValidZone(zone: string): boolean {
  if (!/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/.test(zone) && !/^(UTC|GMT|Etc\/GMT[+-]\d{1,2})$/.test(zone)) return false;
  return zoneFormat(zone) !== null;
}

const MAX_DATE_MS = 8.64e15;
/** The UTC offset (seconds) of an IANA zone at an instant given in epoch seconds. */
export function zoneOffsetAt(zone: string, epochSeconds: number): number {
  const format = zoneFormat(zone);
  if (format === null) return 0;
  const ms = Math.max(-MAX_DATE_MS, Math.min(MAX_DATE_MS, epochSeconds * 1000));
  const parts: Record<string, string> = {};
  for (const part of format.formatToParts(new Date(Math.trunc(ms / 1000) * 1000))) parts[part.type] = part.value;
  let year = Number(parts.year);
  if (parts.era === 'BC' || parts.era === 'B') year = 1 - year;
  const local = daysFromCivil(year, Number(parts.month), Number(parts.day)) * 86400 + Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second);
  return local - Math.trunc(ms / 1000);
}

/** The offset that applies to a wall time in a zone (the earlier offset in an overlap, the pre-gap offset in a gap). */
export function zoneOffsetForLocal(zone: string, localSeconds: number): number {
  // The offsets around the wall time: one a day earlier and one a day later bracket any transition.
  const before = zoneOffsetAt(zone, localSeconds - 86400);
  const after = zoneOffsetAt(zone, localSeconds + 86400);
  const valid = [before, after].filter((o) => zoneOffsetAt(zone, localSeconds - o) === o);
  if (valid.length === 2 && before !== after) return Math.max(before, after); // overlap: the earlier instant
  if (valid.length > 0) return valid[0];
  const direct = zoneOffsetAt(zone, localSeconds);
  if (zoneOffsetAt(zone, localSeconds - direct) === direct) return direct;
  return before; // gap: the offset before the transition, so the wall time moves forward by the gap
}

function validClock(hour: number, minute: number, second: number, nanosecond: number, offsetSeconds: number | null, zone: string | null): boolean {
  if (![hour, minute, second, nanosecond].every(Number.isInteger)) return false;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59 || nanosecond < 0 || nanosecond > 999_999_999) return false;
  if (offsetSeconds !== null && (!Number.isInteger(offsetSeconds) || Math.abs(offsetSeconds) > 18 * 3600)) return false;
  if (zone !== null && !isValidZone(zone)) return false;
  return true;
}

export function makeTime(hour: number, minute: number, second: number, nanosecond: number, offsetSeconds: number | null, zone: string | null): FeelTime | undefined {
  if (!validClock(hour, minute, second, nanosecond, offsetSeconds, zone)) return undefined;
  return Object.freeze({ kind: 'time', hour, minute, second, nanosecond, offsetSeconds: zone === null ? offsetSeconds : null, zone });
}

export function makeDateTime(date: FeelDate, clock: Omit<FeelClock, never>): FeelDateTime | undefined {
  const { hour, minute, second, nanosecond, offsetSeconds, zone } = clock;
  if (!validClock(hour, minute, second, nanosecond, offsetSeconds, zone)) return undefined;
  return Object.freeze({
    kind: 'dateTime',
    year: date.year,
    month: date.month,
    day: date.day,
    hour,
    minute,
    second,
    nanosecond,
    offsetSeconds: zone === null ? offsetSeconds : null,
    zone,
  });
}

export function dtDuration(totalNs: bigint): FeelDaysTimeDuration {
  return Object.freeze({ kind: 'daysTimeDuration', seconds: nsToSecondsText(totalNs) });
}

export function ymDuration(months: number): FeelYearsMonthsDuration | undefined {
  if (!Number.isSafeInteger(months)) return undefined;
  return Object.freeze({ kind: 'yearsMonthsDuration', months: months === 0 ? 0 : months });
}

export function nsToSecondsText(ns: bigint): string {
  const negative = ns < 0n;
  const abs = negative ? -ns : ns;
  const whole = abs / NS;
  const frac = abs % NS;
  let text = whole.toString();
  if (frac !== 0n) text += `.${frac.toString().padStart(9, '0').replace(/0+$/, '')}`;
  return negative && abs !== 0n ? `-${text}` : text;
}

export function durationNs(value: FeelDaysTimeDuration): bigint {
  const match = /^(-?)(\d+)(?:\.(\d{1,9}))?$/.exec(value.seconds);
  if (!match) throw new RangeError('invalid duration seconds');
  const ns = BigInt(match[2]) * NS + BigInt((match[3] ?? '').padEnd(9, '0') || '0');
  return match[1] === '-' ? -ns : ns;
}

// ---------------------------------------------------------------------------------------------------------------
// Epoch helpers.

export function dateDays(value: { year: number; month: number; day: number }): number {
  return daysFromCivil(value.year, value.month, value.day);
}

function clockNs(value: FeelClock): bigint {
  return BigInt(value.hour * 3600 + value.minute * 60 + value.second) * NS + BigInt(value.nanosecond);
}

/** Wall time of a date and time as nanoseconds since the epoch, ignoring offset and zone. */
export function wallNs(value: FeelDateTime): bigint {
  return BigInt(dateDays(value)) * DAY_NS + clockNs(value);
}

export function hasTimezone(value: FeelClock): boolean {
  return value.offsetSeconds !== null || value.zone !== null;
}

/** Offset in seconds that applies to a date and time (zone resolved at its wall time), or null when local. */
export function effectiveOffset(value: FeelDateTime): number | null {
  if (value.zone !== null) return zoneOffsetForLocal(value.zone, Number(wallNs(value) / NS));
  return value.offsetSeconds;
}

/** The instant (epoch nanoseconds) of a date and time with a timezone; undefined when it is local. */
export function instantNs(value: FeelDateTime): bigint | undefined {
  const offset = effectiveOffset(value);
  if (offset === null) return undefined;
  return wallNs(value) - BigInt(offset) * NS;
}

/** Builds a date and time from wall nanoseconds, keeping the given offset and zone. */
export function fromWallNs(wall: bigint, offsetSeconds: number | null, zone: string | null): FeelDateTime | undefined {
  const days = floorBig(wall, DAY_NS);
  const rest = wall - days * DAY_NS;
  const date = dateFromDays(Number(days));
  if (!date) return undefined;
  const secs = Number(rest / NS);
  return makeDateTime(date, {
    hour: Math.floor(secs / 3600),
    minute: Math.floor((secs % 3600) / 60),
    second: secs % 60,
    nanosecond: Number(rest % NS),
    offsetSeconds,
    zone,
  });
}

export function floorBig(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q;
}

/** Seconds of the day of a time, adjusted to UTC when the time has a fixed offset. */
export function timeNs(value: FeelTime): bigint {
  const base = clockNs(value);
  const offset = value.offsetSeconds ?? (value.zone !== null ? zoneOffsetAt(value.zone, 0) : 0);
  return value.offsetSeconds !== null || value.zone !== null ? base - BigInt(offset) * NS : base;
}

// ---------------------------------------------------------------------------------------------------------------
// Parsing.

const DATE_RE = /^(-?)(\d{4,9})-(\d{2})-(\d{2})$/;
const TIME_RE = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:(Z|z)|([+-])(\d{2}):(\d{2})(?::(\d{2}))?)?(?:@(.+))?$/;

export function parseDate(text: string): FeelDate | undefined {
  const m = DATE_RE.exec(text);
  if (!m) return undefined;
  if (m[2].length > 4 && m[2].startsWith('0')) return undefined;
  const year = Number(m[2]) * (m[1] === '-' ? -1 : 1);
  return makeDate(year, Number(m[3]), Number(m[4]));
}

export function parseTime(text: string): FeelTime | undefined {
  const m = TIME_RE.exec(text);
  if (!m) return undefined;
  const clock = clockFromMatch(m);
  if (!clock) return undefined;
  return makeTime(clock.hour, clock.minute, clock.second, clock.nanosecond, clock.offsetSeconds, clock.zone);
}

function clockFromMatch(m: RegExpExecArray): FeelClock | undefined {
  const fraction = m[4] ?? '';
  const nanosecond = Number(fraction.slice(0, 9).padEnd(9, '0'));
  let offsetSeconds: number | null = null;
  if (m[5]) offsetSeconds = 0;
  else if (m[6]) {
    const hh = Number(m[7]);
    const mm = Number(m[8]);
    const ss = Number(m[9] ?? '0');
    if (hh > 18 || mm > 59 || ss > 59) return undefined;
    offsetSeconds = (m[6] === '-' ? -1 : 1) * (hh * 3600 + mm * 60 + ss);
  }
  const zone = m[10] ?? null;
  if (zone !== null && offsetSeconds !== null) return undefined;
  return { hour: Number(m[1]), minute: Number(m[2]), second: Number(m[3]), nanosecond, offsetSeconds, zone };
}

export function parseDateTime(text: string): FeelDateTime | undefined {
  const t = text.indexOf('T');
  if (t < 0) {
    const date = parseDate(text);
    return date ? makeDateTime(date, { hour: 0, minute: 0, second: 0, nanosecond: 0, offsetSeconds: null, zone: null }) : undefined;
  }
  const date = parseDate(text.slice(0, t));
  const m = TIME_RE.exec(text.slice(t + 1));
  if (!date || !m) return undefined;
  const clock = clockFromMatch(m);
  if (!clock) return undefined;
  if (clock.hour === 24) {
    // XML Schema end of day: 24:00:00 is midnight of the next day.
    if (clock.minute !== 0 || clock.second !== 0 || clock.nanosecond !== 0) return undefined;
    const next = dateFromDays(dateDays(date) + 1);
    return next ? makeDateTime(next, { ...clock, hour: 0 }) : undefined;
  }
  return makeDateTime(date, clock);
}

const DT_RE = /^(-)?P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)(?:\.(\d*))?S)?)?$/;
const YM_RE = /^(-)?P(?:(\d+)Y)?(?:(\d+)M)?$/;

export function parseDaysTimeDuration(text: string): FeelDaysTimeDuration | undefined {
  const m = DT_RE.exec(text);
  if (!m || text.endsWith('T') || text === 'P' || text === '-P') return undefined;
  if (m[2] === undefined && m[3] === undefined && m[4] === undefined && m[5] === undefined) return undefined;
  const seconds = BigInt(m[2] ?? '0') * DAY_SECONDS + BigInt(m[3] ?? '0') * 3600n + BigInt(m[4] ?? '0') * 60n + BigInt(m[5] ?? '0');
  const ns = seconds * NS + BigInt((m[6] ?? '').slice(0, 9).padEnd(9, '0') || '0');
  return dtDuration(m[1] ? -ns : ns);
}

export function parseYearsMonthsDuration(text: string): FeelYearsMonthsDuration | undefined {
  const m = YM_RE.exec(text);
  if (!m || (m[2] === undefined && m[3] === undefined)) return undefined;
  const months = Number(m[2] ?? '0') * 12 + Number(m[3] ?? '0');
  return ymDuration(m[1] ? -months : months);
}

// ---------------------------------------------------------------------------------------------------------------
// Formatting.

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

export function formatDate(value: { year: number; month: number; day: number }): string {
  const year = value.year < 0 ? `-${pad(-value.year, 4)}` : pad(value.year, 4);
  return `${year}-${pad(value.month)}-${pad(value.day)}`;
}

export function formatOffset(seconds: number): string {
  if (seconds === 0) return 'Z';
  const abs = Math.abs(seconds);
  const text = `${seconds < 0 ? '-' : '+'}${pad(Math.floor(abs / 3600))}:${pad(Math.floor((abs % 3600) / 60))}`;
  return abs % 60 === 0 ? text : `${text}:${pad(abs % 60)}`;
}

export function formatClock(value: FeelClock): string {
  let text = `${pad(value.hour)}:${pad(value.minute)}:${pad(value.second)}`;
  if (value.nanosecond !== 0) text += `.${pad(value.nanosecond, 9).replace(/0+$/, '')}`;
  if (value.zone !== null) text += `@${value.zone}`;
  else if (value.offsetSeconds !== null) text += formatOffset(value.offsetSeconds);
  return text;
}

export function formatDateTime(value: FeelDateTime): string {
  return `${formatDate(value)}T${formatClock(value)}`;
}

export function formatDaysTimeDuration(value: FeelDaysTimeDuration): string {
  const ns = durationNs(value);
  if (ns === 0n) return 'PT0S';
  const negative = ns < 0n;
  let rest = negative ? -ns : ns;
  const days = rest / DAY_NS;
  rest %= DAY_NS;
  const hours = rest / (3600n * NS);
  rest %= 3600n * NS;
  const minutes = rest / (60n * NS);
  rest %= 60n * NS;
  let text = `${negative ? '-' : ''}P`;
  if (days > 0n) text += `${days}D`;
  if (hours > 0n || minutes > 0n || rest > 0n) {
    text += 'T';
    if (hours > 0n) text += `${hours}H`;
    if (minutes > 0n) text += `${minutes}M`;
    if (rest > 0n) text += `${nsToSecondsText(rest)}S`;
  }
  return text;
}

export function formatYearsMonthsDuration(value: FeelYearsMonthsDuration): string {
  const abs = Math.abs(value.months);
  const years = Math.floor(abs / 12);
  const months = abs % 12;
  let text = `${value.months < 0 ? '-' : ''}P`;
  if (years > 0) text += `${years}Y`;
  if (months > 0 || years === 0) text += `${months}M`;
  return text;
}

// ---------------------------------------------------------------------------------------------------------------
// Arithmetic.

export function addMonthsToDate<T extends { year: number; month: number; day: number }>(value: T, months: number): FeelDate | undefined {
  const total = value.year * 12 + (value.month - 1) + months;
  const year = Math.floor(total / 12);
  const month = total - year * 12 + 1;
  return makeDate(year, month, Math.min(value.day, daysInMonth(year, month)));
}

export function addDurationToDateTime(value: FeelDateTime, ns: bigint): FeelDateTime | undefined {
  if (value.zone !== null) {
    const instant = instantNs(value);
    if (instant === undefined) return undefined;
    const target = instant + ns;
    const offset = zoneOffsetAt(value.zone, Number(floorBig(target, NS)));
    return fromWallNs(target + BigInt(offset) * NS, null, value.zone);
  }
  return fromWallNs(wallNs(value) + ns, value.offsetSeconds, null);
}

export function addDurationToTime(value: FeelTime, ns: bigint): FeelTime | undefined {
  const day = clockNs(value);
  let next = (day + ns) % DAY_NS;
  if (next < 0n) next += DAY_NS;
  const secs = Number(next / NS);
  return makeTime(Math.floor(secs / 3600), Math.floor((secs % 3600) / 60), secs % 60, Number(next % NS), value.offsetSeconds, value.zone);
}

export function dateToDateTime(value: FeelDate): FeelDateTime {
  return makeDateTime(value, { hour: 0, minute: 0, second: 0, nanosecond: 0, offsetSeconds: 0, zone: null }) as FeelDateTime;
}

export function dateToLocalDateTime(value: FeelDate): FeelDateTime {
  return makeDateTime(value, { hour: 0, minute: 0, second: 0, nanosecond: 0, offsetSeconds: null, zone: null }) as FeelDateTime;
}

export function dateOf(value: FeelDateTime): FeelDate {
  return makeDate(value.year, value.month, value.day) as FeelDate;
}

export function timeOf(value: FeelDateTime): FeelTime {
  return makeTime(value.hour, value.minute, value.second, value.nanosecond, value.offsetSeconds, value.zone) as FeelTime;
}

/** Whole months between the calendar dates of two values, truncated toward zero (Java Period.between on dates). */
export function monthsBetween(from: FeelDate | FeelDateTime, to: FeelDate | FeelDateTime): number {
  let months = (to.year - from.year) * 12 + (to.month - from.month);
  if (months > 0 && to.day < from.day) months -= 1;
  else if (months < 0 && to.day > from.day) months += 1;
  return months;
}

/** ISO 8601 week of the year. */
export function isoWeek(value: { year: number; month: number; day: number }): number {
  const days = dateDays(value);
  const wd = weekday(days);
  const thursday = days - wd + 4;
  const year = civilFromDays(thursday).year;
  const jan1 = daysFromCivil(year, 1, 1);
  return Math.floor((thursday - jan1) / 7) + 1;
}

export function dayOfYear(value: { year: number; month: number; day: number }): number {
  return dateDays(value) - daysFromCivil(value.year, 1, 1) + 1;
}

export { DAY_NS, NS };
