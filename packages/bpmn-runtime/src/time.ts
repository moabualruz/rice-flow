// ISO 8601 timer arithmetic for BPMN timer event definitions: a date, a duration from now, or a repeating interval
// (`R[n]/[start/]duration`). Pure: the current instant is always passed in, never read from the host.
import { isCron, nextCron, parseCron } from '@moabualruz/rice-flow-bpmn';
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

const ZONED = /(?:Z|[+-]\d{2}:?\d{2})$/i;

export function parseInstant(text: string): number | undefined {
  const trimmed = text.trim().replace(/@[A-Za-z_/+-]+$/, '');
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?/.test(trimmed)) return undefined;
  // A date-time without an offset is read as UTC so evaluation never depends on the host time zone.
  const value = /T/.test(trimmed) && !ZONED.test(trimmed) ? `${trimmed}Z` : trimmed;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}

export interface TimerSchedule {
  readonly at: string;
  // Repetitions left after this one (-1 means unbounded) and the period between them.
  readonly cycle?: { readonly remaining: number; readonly period: string };
}

export type TimerResult = { readonly ok: true; readonly schedule: TimerSchedule } | { readonly ok: false; readonly message: string };

const iso = (ms: number): string => new Date(ms).toISOString();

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
    return duration ? { ok: true, schedule: { at: iso(addDuration(nowMs, duration)) } } : { ok: false, message: `invalid timer duration '${value}'` };
  }
  if (type === 'cycle' && (syntax === 'cron' || isCron(value))) {
    // A cron cycle repeats without end; its expression is kept as the period.
    const parsed = parseCron(value);
    if (!parsed.ok) return { ok: false, message: parsed.message };
    const at = nextCron(parsed.cron, nowMs);
    if (at === undefined) return { ok: false, message: `cron cycle '${value}' never fires` };
    return { ok: true, schedule: { at: iso(at), cycle: { remaining: -1, period: value.trim() } } };
  }
  const parts = value.trim().split('/');
  const repeat = /^R(\d*)$/.exec(parts[0] ?? '');
  if (!repeat || parts.length < 2 || parts.length > 3) return { ok: false, message: `unsupported timer cycle '${value}' (expected R[n]/[start/]duration or a cron expression)` };
  const count = repeat[1] === '' ? -1 : Number(repeat[1]);
  if (count === 0) return { ok: false, message: `timer cycle '${value}' repeats zero times` };
  const periodText = parts[parts.length - 1] as string;
  const period = parseDuration(periodText);
  if (!period) return { ok: false, message: `invalid timer cycle period '${periodText}'` };
  const remaining = count === -1 ? -1 : count - 1;
  if (parts.length === 3) {
    const start = parseInstant(parts[1] as string);
    if (start === undefined) return { ok: false, message: `invalid timer cycle start '${parts[1]}'` };
    return { ok: true, schedule: { at: iso(start), cycle: { remaining, period: periodText } } };
  }
  return { ok: true, schedule: { at: iso(addDuration(nowMs, period)), cycle: { remaining, period: periodText } } };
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
  return { at: iso(addDuration(prev, period)), cycle: { remaining: cycle.remaining === -1 ? -1 : cycle.remaining - 1, period: cycle.period } };
}
