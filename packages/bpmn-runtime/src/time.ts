// ISO 8601 timer arithmetic for BPMN timer event definitions: a date, a duration from now, or a repeating interval
// (`R[n]/[start/]duration`). Pure: the current instant is always passed in, never read from the host.
import { isCron, nextCron, parseCron } from '@moabualruz/rice-flow-bpmn';
import { instantNs, parseDateTime } from '@moabualruz/rice-flow-feel';
import type { Json } from './types.js';

export interface Duration {
  readonly negative: boolean;
  readonly years: number;
  readonly months: number;
  readonly days: number;
  readonly milliseconds: number;
}

const DURATION =
  /^(-)?P(?:(\d+(?:[.,]\d+)?)Y)?(?:(\d+(?:[.,]\d+)?)M)?(?:(\d+(?:[.,]\d+)?)W)?(?:(\d+(?:[.,]\d+)?)D)?(?:T(?:(\d+(?:[.,]\d+)?)H)?(?:(\d+(?:[.,]\d+)?)M)?(?:(\d+(?:[.,]\d+)?)S)?)?$/;

const num = (text: string | undefined): number => (text === undefined ? 0 : Number(text.replace(',', '.')));

export function parseDuration(text: string): Duration | undefined {
  const match = DURATION.exec(text.trim());
  if (!match || text.trim() === 'P' || /T$/.test(text.trim())) return undefined;
  const [, sign, y, mo, w, d, h, mi, s] = match;
  if ([y, mo, w, d, h, mi, s].every((part) => part === undefined)) return undefined;
  const years = num(y);
  const months = num(mo);
  if (!Number.isInteger(years) || !Number.isInteger(months)) return undefined;
  const days = num(w) * 7 + num(d);
  const wholeDays = Math.trunc(days);
  const milliseconds = Math.round(((days - wholeDays) * 24 * 3600 + num(h) * 3600 + num(mi) * 60 + num(s)) * 1000);
  return { negative: sign === '-', years, months, days: wholeDays, milliseconds };
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

export function addDuration(instantMs: number, duration: Duration): number {
  const sign = duration.negative ? -1 : 1;
  const date = new Date(instantMs);
  let year = date.getUTCFullYear();
  let month = date.getUTCMonth() + sign * (duration.years * 12 + duration.months);
  year += Math.floor(month / 12);
  month = ((month % 12) + 12) % 12;
  const day = Math.min(date.getUTCDate(), daysInMonth(year, month));
  const shifted = Date.UTC(year, month, day, date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds());
  return shifted + sign * (duration.days * 86_400_000 + duration.milliseconds);
}

const INSTANT = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(:\d{2}(?:\.\d+)?)?(?:(Z)|([+-]\d{2}):?(\d{2}))?(?:@([\w/+-]+))?)?$/i;

/** The instant of a date or date-time in milliseconds, or undefined when there is no such date, time or zone. */
export function parseInstant(text: string): number | undefined {
  const match = INSTANT.exec(text.trim());
  if (!match) return undefined;
  const [, date, minutes = '00:00', seconds = ':00', , hours, offsetMinutes, zone] = match;
  // An offset decides over a zone name. Without both it is UTC, so evaluation never depends on the host time zone.
  const place = hours ? `${hours}:${offsetMinutes}` : zone && !match[4] ? `@${zone}` : 'Z';
  const value = parseDateTime(`${date}T${minutes}${seconds}${place}`);
  const ns = value && instantNs(value);
  return ns === undefined ? undefined : Number(ns / 1_000_000n);
}

export interface TimerSchedule {
  readonly at: string;
  // Repetitions left after this one (-1 means unbounded) and the period between them.
  readonly cycle?: { readonly remaining: number; readonly period: string };
}

export type TimerResult = { readonly ok: true; readonly schedule: TimerSchedule } | { readonly ok: false; readonly message: string };

const iso = (ms: number): string => new Date(ms).toISOString();
const LAST_INSTANT = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
const inCalendar = (ms: number): boolean => ms >= 0 && ms <= LAST_INSTANT;

export function scheduleTimer(type: 'date' | 'duration' | 'cycle', value: Json, now: string, syntax?: 'cron'): TimerResult {
  const nowMs = parseInstant(now);
  if (nowMs === undefined) return { ok: false, message: `invalid current time '${now}'` };
  if (typeof value !== 'string') return { ok: false, message: `timer ${type} must evaluate to a string, got ${JSON.stringify(value)}` };
  if (type === 'date') {
    const at = parseInstant(value);
    return at === undefined ? { ok: false, message: `invalid timer date '${value}'` } : { ok: true, schedule: { at: iso(at) } };
  }
  if (type === 'duration') {
    const duration = parseDuration(value);
    if (!duration) return { ok: false, message: `invalid timer duration '${value}'` };
    const at = addDuration(nowMs, duration);
    return inCalendar(at) ? { ok: true, schedule: { at: iso(at) } } : { ok: false, message: `timer duration '${value}' leaves the calendar` };
  }
  if (type === 'cycle' && (syntax === 'cron' || isCron(value))) {
    // A cron cycle repeats without end; its expression is kept as the period.
    const parsed = parseCron(value);
    if (!parsed.ok) return { ok: false, message: parsed.message };
    const at = nextCron(parsed.cron, nowMs);
    if (at === undefined) return { ok: false, message: `cron cycle '${value}' never fires` };
    return { ok: true, schedule: { at: iso(at), cycle: { remaining: -1, period: value.trim() } } };
  }
  // The start may name a zone such as `@Europe/Berlin`, so only the first and the last slash separate.
  const repeat = /^R(\d*)\/(?:(.+)\/)?([^/]*)$/.exec(value.trim());
  if (!repeat) return { ok: false, message: `unsupported timer cycle '${value}' (expected R[n]/[start/]duration or a cron expression)` };
  const count = repeat[1] === '' ? -1 : Number(repeat[1]);
  if (count === 0) return { ok: false, message: `timer cycle '${value}' repeats zero times` };
  const [, , startText, periodText = ''] = repeat;
  const period = parseDuration(periodText);
  if (!period) return { ok: false, message: `invalid timer cycle period '${periodText}'` };
  const first = addDuration(nowMs, period);
  if (!inCalendar(first)) return { ok: false, message: `timer cycle '${value}' leaves the calendar` };
  if (count === -1 && first <= nowMs) return { ok: false, message: `timer cycle '${value}' repeats without end and without a pause` };
  const remaining = count === -1 ? -1 : count - 1;
  if (startText !== undefined) {
    const start = parseInstant(startText);
    if (start === undefined) return { ok: false, message: `invalid timer cycle start '${startText}'` };
    return { ok: true, schedule: { at: iso(start), cycle: { remaining, period: periodText } } };
  }
  return { ok: true, schedule: { at: iso(first), cycle: { remaining, period: periodText } } };
}

// The next firing of a cycle after the one at `previous`, or undefined when the cycle is exhausted.
export function nextCycle(previous: string, cycle: { readonly remaining: number; readonly period: string }): TimerSchedule | undefined {
  if (cycle.remaining === 0) return undefined;
  const prev = parseInstant(previous);
  if (prev !== undefined && isCron(cycle.period)) {
    const parsed = parseCron(cycle.period);
    const at = parsed.ok ? nextCron(parsed.cron, prev) : undefined;
    return at === undefined ? undefined : { at: iso(at), cycle: { remaining: -1, period: cycle.period } };
  }
  const period = parseDuration(cycle.period);
  if (prev === undefined || !period) return undefined;
  const at = addDuration(prev, period);
  if (!inCalendar(at)) return undefined;
  return { at: iso(at), cycle: { remaining: cycle.remaining === -1 ? -1 : cycle.remaining - 1, period: cycle.period } };
}
