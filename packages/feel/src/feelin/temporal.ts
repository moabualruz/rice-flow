// rice-flow: this module keeps feelin's temporal API (the wrapper classes and the helper functions the interpreter and
// built-ins import) but implements it on the owned calendar (../calendar.ts) instead of temporal-polyfill: dates span
// the full FEEL year range (-999999999..999999999), instants are exact BigInt nanoseconds, zone offsets come from the
// ECMAScript time zone data with an explicit locale, and nothing reads the host clock (`now()` and `today()` read the
// clock injected for the current evaluation through setClock).

import * as C from '../calendar.js';

import { Num, int, num, Decimal } from '../number.js';

import type {
  FeelDate as DateData,
  FeelTime as TimeData,
  FeelDateTime as DateTimeData,
  FeelDaysTimeDuration as DtData,
  FeelYearsMonthsDuration as YmData
} from '../types.js';

/**
 * This module is the single place in the code base that talks to the
 * underlying temporal implementation.
 *
 * FEEL temporal values are represented by the wrapper classes
 * {@link FeelDate}, {@link FeelTime}, {@link FeelDateTime} and
 * {@link FeelDuration}. Each wraps the plain C1 data value (`data`, kept
 * non-enumerable) and exposes the FEEL properties as getters.
 */


// wrapper classes ///////////////////////////////////////////////////

function hide(target: object, key: string) {
  Object.defineProperty(target, key, { enumerable: false });
}

/**
 * A FEEL <date> (e.g. `2020-04-06`).
 */
export class FeelDate {

  readonly data: DateData;

  constructor(data: DateData) {
    this.data = data;
    hide(this, 'data');
  }

  get year() { return int(this.data.year); }
  get month() { return int(this.data.month); }
  get day() { return int(this.data.day); }
  get weekday() { return int(C.weekday(C.dateDays(this.data))); }

  unwrap() : DateData {
    return this.data;
  }

  toString() : string {
    return C.formatDate(this.data);
  }

  toJSON() : string {
    return this.toString();
  }
}

function seconds(data: TimeData | DateTimeData) {
  return data.nanosecond === 0 ? int(data.second) : num(new Decimal(data.second).plus(new Decimal(data.nanosecond).div(1e9)));
}

function offsetOf(data: TimeData | DateTimeData) : FeelDuration | null {
  return data.offsetSeconds === null ? null : new FeelDuration(C.dtDuration(BigInt(data.offsetSeconds) * C.NS));
}

/**
 * A FEEL <time>, either local (e.g. `10:30:00`) or zoned
 * (e.g. `10:30:00Z`, `10:30:00+05:00`, `10:30:00@Europe/Paris`).
 */
export class FeelTime {

  readonly data: TimeData;

  constructor(data: TimeData) {
    this.data = data;
    hide(this, 'data');
  }

  get hour() { return int(this.data.hour); }
  get minute() { return int(this.data.minute); }
  get second() { return seconds(this.data); }
  get timezone() { return this.data.zone; }
  get 'time offset'() { return offsetOf(this.data); }

  /** @internal the zone or offset text, null when local (feelin's `zone`) */
  get zone() { return zoneText(this.data); }

  unwrap() : TimeData {
    return this.data;
  }

  toString() : string {
    return C.formatClock(this.data);
  }

  toJSON() : string {
    return this.toString();
  }
}

/**
 * A FEEL <date and time>, either local (e.g. `2020-04-06T10:30:00`) or
 * zoned (e.g. `...Z`, `...+05:00`, `...@Europe/Paris`).
 */
export class FeelDateTime {

  readonly data: DateTimeData;

  constructor(data: DateTimeData) {
    this.data = data;
    hide(this, 'data');
  }

  get year() { return int(this.data.year); }
  get month() { return int(this.data.month); }
  get day() { return int(this.data.day); }
  get hour() { return int(this.data.hour); }
  get minute() { return int(this.data.minute); }
  get second() { return seconds(this.data); }
  get weekday() { return int(C.weekday(C.dateDays(this.data))); }
  get timezone() { return this.data.zone; }
  get 'time offset'() { return this.data.zone === null ? offsetOf(this.data) : null; }

  /** @internal the zone or offset text, null when local (feelin's `zone`) */
  get zone() { return zoneText(this.data); }

  unwrap() : DateTimeData {
    return this.data;
  }

  toString() : string {
    return C.formatDateTime(this.data);
  }

  toJSON() : string {
    return this.toString();
  }
}

/**
 * A FEEL <duration>, both `years and months` and `days and time`
 * durations (e.g. `P1Y2M`, `P2DT3H`).
 */
export class FeelDuration {

  readonly data: DtData | YmData;

  constructor(data: DtData | YmData) {
    this.data = data;
    hide(this, 'data');
  }

  get yearsMonths() : boolean { return this.data.kind === 'yearsMonthsDuration'; }

  // rice-flow: a property of the other duration kind is undefined, so path access reports it
  get years() { return ym(this) === null ? undefined : int(Math.trunc(ym(this) / 12)); }
  get months() { return ym(this) === null ? undefined : int(ym(this) % 12 === 0 ? 0 : ym(this) % 12); }
  get days() { return dtPart(this, 'days'); }
  get hours() { return dtPart(this, 'hours'); }
  get minutes() { return dtPart(this, 'minutes'); }
  get seconds() { return dtPart(this, 'seconds'); }

  unwrap() : DtData | YmData {
    return this.data;
  }

  toString() : string {
    return this.data.kind === 'yearsMonthsDuration' ? C.formatYearsMonthsDuration(this.data) : C.formatDaysTimeDuration(this.data);
  }

  toJSON() : string {
    return this.toString();
  }
}

function ym(d: FeelDuration) : number | null {
  return d.data.kind === 'yearsMonthsDuration' ? d.data.months : null;
}

/** Signed nanoseconds of a days and time duration, or null for a years and months duration. */
export function durationNs(d: FeelDuration) : bigint | null {
  return d.data.kind === 'daysTimeDuration' ? C.durationNs(d.data) : null;
}

function dtPart(d: FeelDuration, part: 'days' | 'hours' | 'minutes' | 'seconds') {
  const ns = durationNs(d);

  if (ns === null) {
    return undefined;
  }

  const sign = ns < 0n ? -1n : 1n;
  const abs = ns * sign;

  switch (part) {
  case 'days': return int(Number((abs / C.DAY_NS) * sign));
  case 'hours': return int(Number(((abs % C.DAY_NS) / (3600n * C.NS)) * sign));
  case 'minutes': return int(Number(((abs % (3600n * C.NS)) / (60n * C.NS)) * sign));
  default: return num(new Decimal(C.nsToSecondsText((abs % (60n * C.NS)) * sign)));
  }
}

/**
 * Any FEEL temporal instant (date, time or date time).
 */
export type FeelTemporal = FeelDate | FeelTime | FeelDateTime;


// type guards ///////////////////////////////////////////////////////

export function isDate(obj) : obj is FeelDate {
  return obj instanceof FeelDate;
}

export function isTime(obj) : obj is FeelTime {
  return obj instanceof FeelTime;
}

export function isDateTime(obj) : obj is FeelDateTime {
  return obj instanceof FeelDateTime;
}

export function isDuration(obj) : obj is FeelDuration {
  return obj instanceof FeelDuration;
}

/**
 * Whether the value is any temporal instant (date, time or date time),
 * i.e. anything but a duration.
 */
export function isTemporal(obj) : obj is FeelTemporal {
  return isDate(obj) || isTime(obj) || isDateTime(obj);
}

/**
 * Whether the temporal value carries a time zone.
 */
export function isZoned(obj) : boolean {
  return (isTime(obj) || isDateTime(obj)) && C.hasTimezone(obj.data);
}


// zone helpers //////////////////////////////////////////////////////

function zoneText(data: TimeData | DateTimeData) : string | null {
  if (data.zone !== null) {
    return data.zone;
  }

  return data.offsetSeconds === null ? null : C.formatOffset(data.offsetSeconds);
}

export function zoneEquals(a: string | null, b: string | null) : boolean {
  return a === b;
}


// comparison ////////////////////////////////////////////////////////

// Time and date and time values compare at the resolution of seconds (DMN 1.5 valuet and valuedt).
const toSeconds = (ns: bigint) => C.floorBig(ns, C.NS);

/**
 * Convert a temporal value to a comparable key: epoch days for a date,
 * whole seconds (instant for zoned, wall clock for local) for times and
 * date times, months or nanoseconds for durations.
 */
export function toComparable(value) : bigint | number | null {

  if (isDate(value)) {
    return C.dateDays(value.data);
  }

  if (isDateTime(value)) {
    return toSeconds(C.hasTimezone(value.data) ? C.instantNs(value.data) as bigint : C.wallNs(value.data));
  }

  if (isTime(value)) {
    return toSeconds(C.timeNs(value.data));
  }

  if (isDuration(value)) {
    return value.data.kind === 'yearsMonthsDuration' ? value.data.months : C.durationNs(value.data);
  }

  return null;
}

/**
 * Order two temporal values of the same FEEL type: -1, 0 or 1, or
 * undefined when they are not comparable (different types, a zoned and a
 * local value, or the two duration kinds).
 */
export function compareTemporals(a, b) : number | undefined {

  if (isDuration(a) && isDuration(b)) {
    if (a.yearsMonths !== b.yearsMonths) {
      return undefined;
    }
  } else if (isTemporal(a) && isTemporal(b)) {
    if (a.constructor !== b.constructor || isZoned(a) !== isZoned(b)) {
      return undefined;
    }
  } else {
    return undefined;
  }

  const x = toComparable(a);
  const y = toComparable(b);

  return x < y ? -1 : x > y ? 1 : 0;
}


// duration //////////////////////////////////////////////////////////

/**
 * Whether two durations are equal: both years and months durations by
 * month, both days and time durations by nanosecond.
 */
export function durationEquals(a: FeelDuration, b: FeelDuration) : boolean {
  return compareTemporals(a, b) === 0;
}

export function duration(opts: string | number) : FeelDuration | null {

  if (typeof opts === 'number') {
    return new FeelDuration(C.dtDuration(BigInt(Math.trunc(opts)) * 1_000_000n));
  }

  const data = C.parseYearsMonthsDuration(opts) ?? C.parseDaysTimeDuration(opts);

  return data ? new FeelDuration(data) : null;
}

export function absDuration(d: FeelDuration) : FeelDuration {

  if (d.data.kind === 'yearsMonthsDuration') {
    return new FeelDuration(C.ymDuration(Math.abs(d.data.months)) as YmData);
  }

  const ns = C.durationNs(d.data);

  return new FeelDuration(C.dtDuration(ns < 0n ? -ns : ns));
}

export function negateDuration(d: FeelDuration) : FeelDuration {

  if (d.data.kind === 'yearsMonthsDuration') {
    return new FeelDuration(C.ymDuration(-d.data.months) as YmData);
  }

  return new FeelDuration(C.dtDuration(-C.durationNs(d.data)));
}

/**
 * Add a duration (times `sign`) to a temporal instant. Returns null for an
 * undefined combination (a years and months duration on a time).
 */
export function addDuration(temporal: FeelTemporal, dur: FeelDuration, sign: number) : FeelTemporal | null {

  if (dur.data.kind === 'yearsMonthsDuration') {
    const months = sign * dur.data.months;

    if (isDate(temporal)) {
      const d = C.addMonthsToDate(temporal.data, months);

      return d ? new FeelDate(d) : null;
    }

    if (isDateTime(temporal)) {
      const d = C.addMonthsToDate(temporal.data, months);
      const dt = d ? C.makeDateTime(d, temporal.data) : undefined;

      return dt ? new FeelDateTime(dt) : null;
    }

    return null;
  }

  const ns = BigInt(sign) * C.durationNs(dur.data);

  if (isDate(temporal)) {

    // a date is midnight UTC; the result keeps the date part
    const dt = C.addDurationToDateTime(C.dateToDateTime(temporal.data), ns);

    return dt ? new FeelDate(C.dateOf(dt)) : null;
  }

  if (isDateTime(temporal)) {
    const dt = C.addDurationToDateTime(temporal.data, ns);

    return dt ? new FeelDateTime(dt) : null;
  }

  const t = C.addDurationToTime(temporal.data, ns);

  return t ? new FeelTime(t) : null;
}

/**
 * Subtract two temporal instants. A date is midnight UTC when combined
 * with a date and time. Returns null when undefined (a zoned and a local
 * value, or different types).
 */
export function subtractTemporals(a: FeelTemporal, b: FeelTemporal) : FeelDuration | null {

  if (isDate(a) && isDate(b)) {
    return new FeelDuration(C.dtDuration(BigInt(C.dateDays(a.data) - C.dateDays(b.data)) * C.DAY_NS));
  }

  if (isTime(a) && isTime(b)) {
    if (isZoned(a) !== isZoned(b)) {
      return null;
    }

    return new FeelDuration(C.dtDuration(C.timeNs(a.data) - C.timeNs(b.data)));
  }

  if ((isDate(a) || isDateTime(a)) && (isDate(b) || isDateTime(b))) {
    const x = isDate(a) ? C.dateToDateTime(a.data) : a.data;
    const y = isDate(b) ? C.dateToDateTime(b.data) : b.data;

    if (C.hasTimezone(x) !== C.hasTimezone(y)) {
      return null;
    }

    const xi = C.hasTimezone(x) ? C.instantNs(x) as bigint : C.wallNs(x);
    const yi = C.hasTimezone(y) ? C.instantNs(y) as bigint : C.wallNs(y);

    return new FeelDuration(C.dtDuration(xi - yi));
  }

  return null;
}

/**
 * Add two durations of the same kind; null when the kinds differ.
 */
export function addDurations(a: FeelDuration, b: FeelDuration, sign: number) : FeelDuration | null {

  if (a.data.kind === 'yearsMonthsDuration' && b.data.kind === 'yearsMonthsDuration') {
    const d = C.ymDuration(a.data.months + sign * b.data.months);

    return d ? new FeelDuration(d) : null;
  }

  if (a.data.kind === 'daysTimeDuration' && b.data.kind === 'daysTimeDuration') {
    return new FeelDuration(C.dtDuration(C.durationNs(a.data) + BigInt(sign) * C.durationNs(b.data)));
  }

  return null;
}

/**
 * Multiply a duration by a decimal factor: days and time durations round
 * to the nanosecond (half even), years and months durations truncate to
 * whole months.
 */
export function scaleDuration(d: FeelDuration, factor: InstanceType<typeof Decimal>, divide = false) : FeelDuration | null {

  if (d.data.kind === 'yearsMonthsDuration') {
    const exact = divide ? new Decimal(d.data.months).div(factor) : new Decimal(d.data.months).times(factor);

    if (!exact.isFinite()) {
      return null;
    }

    const r = C.ymDuration(exact.trunc().toNumber());

    return r ? new FeelDuration(r) : null;
  }

  const ns = new Decimal(C.durationNs(d.data).toString());
  const exact = divide ? ns.div(factor) : ns.times(factor);

  if (!exact.isFinite()) {
    return null;
  }

  return new FeelDuration(C.dtDuration(BigInt(exact.toDecimalPlaces(0, Decimal.ROUND_HALF_EVEN).toFixed())));
}

/**
 * Divide two durations of the same kind; null when the kinds differ or
 * the divisor is zero.
 */
export function divideDurations(a: FeelDuration, b: FeelDuration) : Num | null {

  if (a.yearsMonths !== b.yearsMonths) {
    return null;
  }

  const x = new Decimal(String(toComparable(a)));
  const y = new Decimal(String(toComparable(b)));

  return y.isZero() ? null : num(x.div(y));
}

/**
 * Whole months between the calendar dates of two dates or date and times.
 */
export function yearsAndMonthsDuration(from: FeelDate | FeelDateTime, to: FeelDate | FeelDateTime) : FeelDuration | null {
  const d = C.ymDuration(C.monthsBetween(from.data, to.data));

  return d ? new FeelDuration(d) : null;
}

export function dateOf(dateTime: FeelDateTime) : FeelDate {
  return new FeelDate(C.dateOf(dateTime.data));
}

export function timeOf(dateTime: FeelDateTime) : FeelTime {
  return new FeelTime(C.timeOf(dateTime.data));
}

/**
 * The time of a date: midnight UTC.
 */
export function timeOfDate(_date: FeelDate) : FeelTime {
  return new FeelTime(C.makeTime(0, 0, 0, 0, 0, null) as TimeData);
}

export function combine(date: FeelDate | FeelDateTime, time: FeelTime) : FeelDateTime | null {
  const d = isDate(date) ? date.data : C.dateOf(date.data);
  const dt = C.makeDateTime(d, time.data);

  return dt ? new FeelDateTime(dt) : null;
}

/**
 * A date at midnight; local when `utc` is false.
 */
export function dateToDateTime(date: FeelDate, utc = true) : FeelDateTime {
  return new FeelDateTime(utc ? C.dateToDateTime(date.data) : C.dateToLocalDateTime(date.data));
}

export function dateFrom(year: number, month: number, day: number) : FeelDate | null {
  const d = C.makeDate(year, month, day);

  return d ? new FeelDate(d) : null;
}

/**
 * A time from components; `second` may carry a fraction, `offset` is a
 * whole-second days and time duration or null.
 */
export function timeFrom(hour: number, minute: number, second: Num | number, offset: FeelDuration | null = null) : FeelTime | null {

  let offsetSeconds: number | null = null;

  if (offset !== null) {
    const ns = durationNs(offset);

    if (ns === null || ns % C.NS !== 0n) {
      return null;
    }

    offsetSeconds = Number(ns / C.NS);
  }

  const sec = second instanceof Num ? second.d : new Decimal(second);
  const whole = sec.floor();
  const nanos = sec.minus(whole).times(1e9).toDecimalPlaces(0, Decimal.ROUND_FLOOR).toNumber();
  const t = C.makeTime(hour, minute, whole.toNumber(), nanos, offsetSeconds, null);

  return t ? new FeelTime(t) : null;
}

export function parseDate(str: string) : FeelDate | null {
  const d = C.parseDate(str);

  return d ? new FeelDate(d) : null;
}

export function parseTime(str: string) : FeelTime | null {
  const t = C.parseTime(str);

  return t ? new FeelTime(t) : null;
}

export function parseDateTime(str: string) : FeelDateTime | null {
  const dt = C.parseDateTime(str);

  return dt ? new FeelDateTime(dt) : null;
}

export function date(str: string) : FeelTemporal | null {
  return parseDate(str);
}

export function time(str: string) : FeelTime | null {
  return parseTime(str);
}

export function dateAndTime(str: string) : FeelDateTime | null {
  return parseDateTime(str);
}


// clock /////////////////////////////////////////////////////////////

let clock: DateTimeData | null = null;

/**
 * Sets the clock `now()` and `today()` read for the evaluation in progress
 * (evaluation is synchronous); null clears it.
 */
export function setClock(value: DateTimeData | null) : void {
  clock = value;
}

export function now() : FeelDateTime | null {
  return clock === null ? null : new FeelDateTime(clock);
}

export function today() : FeelDate | null {
  return clock === null ? null : new FeelDate(C.dateOf(clock));
}

/**
 * Wrap plain C1 temporal data values as FEEL wrapper values; anything
 * else passes through.
 */
export function toFeel(value) {

  if (value === null || typeof value !== 'object' || isTemporal(value) || isDuration(value)) {
    return value;
  }

  switch (value.kind) {
  case 'date': return new FeelDate(value);
  case 'time': return new FeelTime(value);
  case 'dateTime': return new FeelDateTime(value);
  case 'daysTimeDuration':
  case 'yearsMonthsDuration': return new FeelDuration(value);
  default: return value;
  }
}
