// The one home of the cron rules (coordinator decision 2026-12-01): the BPMN compiler, the token engine
// (rice-flow-bpmn-runtime) and the Temporal adapter (rice-flow-bpmn-temporal) all import from here, because both of those
// packages depend on this one and never the reverse. One grammar: `isCron` is `parseCron(...).ok`. Portable and
// deterministic: UTC only, the current instant is always passed in, no host clock, time zone, locale or Node built-ins.
//
// Fields (5 to 7, whitespace separated):
//   5: minute hour day-of-month month day-of-week                          (Unix; seconds are 0)
//   6: second minute hour day-of-month month day-of-week                   (Spring, as Camunda 8 reads timer cycles)
//   7: second minute hour day-of-month month day-of-week year              (Quartz, as Camunda 7 reads them)
// Day of week: Unix and Spring count 0 to 7 with 0 and 7 Sunday; Quartz counts 1 to 7 with 1 Sunday. Names (MON, JAN) are
// accepted in any case. Syntax: `*`, `?` (no specific value, day fields only), lists `a,b`, ranges `a-b`, steps `a/n`,
// `*/n` and `a-b/n`; day of month `L` (last day), `L-n` (n days before it), `nW` (nearest weekday to n, inside the month),
// `LW` (last weekday); day of week `nL` (last such weekday of the month) and `n#k` (the k-th such weekday). Macros:
// `@yearly`, `@annually`, `@monthly`, `@weekly`, `@daily`, `@midnight`, `@hourly`.
// When both day fields are restricted, a Unix expression matches either (Vixie cron) and a Spring or Quartz expression
// must match both.

export type CronDialect = 'unix' | 'spring' | 'quartz';

interface DaySpec {
  readonly any: boolean;
  readonly values: readonly number[];
  readonly last: boolean;
  readonly lastOffset: number;
  readonly nearestWeekday: readonly number[];
  readonly lastWeekday: boolean;
}

interface WeekSpec {
  readonly any: boolean;
  readonly values: readonly number[]; // 0 = Sunday
  readonly lastOf: readonly number[];
  readonly nth: readonly (readonly [number, number])[];
}

export interface CronExpression {
  readonly source: string;
  readonly dialect: CronDialect;
  readonly seconds: readonly number[];
  readonly minutes: readonly number[];
  readonly hours: readonly number[];
  readonly months: readonly number[]; // 1 to 12
  readonly years?: readonly number[];
  readonly dayOfMonth: DaySpec;
  readonly dayOfWeek: WeekSpec;
}

export type CronResult = { readonly ok: true; readonly cron: CronExpression } | { readonly ok: false; readonly message: string };

const MACROS: Readonly<Record<string, string>> = {
  '@yearly': '0 0 0 1 1 *',
  '@annually': '0 0 0 1 1 *',
  '@monthly': '0 0 0 1 * *',
  '@weekly': '0 0 0 * * 0',
  '@daily': '0 0 0 * * *',
  '@midnight': '0 0 0 * * *',
  '@hourly': '0 0 * * * *',
};
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

// True when the text is a valid cron expression (Unix, Spring or Quartz; see `parseCron`), as opposed to an ISO 8601 date,
// duration or repeating interval.
export function isCron(text: string): boolean {
  return parseCron(text).ok;
}

class CronError extends Error {}

function number(text: string, names: readonly string[] | undefined, offset: number): number {
  const upper = text.toUpperCase();
  if (names) {
    const i = names.indexOf(upper);
    if (i >= 0) return i + offset;
  }
  if (!/^\d+$/.test(text)) throw new CronError(`'${text}' is not a number`);
  return Number(text);
}

// Expand a plain field (no L, W or #) into its sorted values within [min, max].
function expand(field: string, min: number, max: number, names?: readonly string[], nameOffset = 0): number[] {
  const out = new Set<number>();
  for (const part of field.split(',')) {
    if (part === '') throw new CronError(`empty list item in '${field}'`);
    const [range, stepText] = part.split('/') as [string, string | undefined];
    const step = stepText === undefined ? 1 : number(stepText, undefined, 0);
    if (step < 1) throw new CronError(`step must be at least 1 in '${part}'`);
    let lo: number;
    let hi: number;
    if (range === '*' || range === '?') {
      lo = min;
      hi = max;
    } else if (range.includes('-')) {
      const [a, b] = range.split('-') as [string, string];
      lo = number(a, names, nameOffset);
      hi = number(b, names, nameOffset);
    } else {
      lo = number(range, names, nameOffset);
      hi = stepText === undefined ? lo : max;
    }
    if (lo < min || hi > max || lo > hi) throw new CronError(`'${part}' is outside ${min} to ${max}`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return [...out].sort((a, b) => a - b);
}

function parseDayOfMonth(field: string): DaySpec {
  const spec = { any: false, values: [] as number[], last: false, lastOffset: 0, nearestWeekday: [] as number[], lastWeekday: false };
  if (field === '*' || field === '?') return { ...spec, any: true };
  const plain: string[] = [];
  for (const part of field.split(',')) {
    const upper = part.toUpperCase();
    if (upper === 'L') spec.last = true;
    else if (upper === 'LW') spec.lastWeekday = true;
    else if (/^L-\d+$/.test(upper)) {
      spec.last = true;
      spec.lastOffset = Number(upper.slice(2));
      if (spec.lastOffset > 30) throw new CronError(`'${part}' is outside the month`);
    } else if (/^\d+W$/.test(upper)) {
      const day = Number(upper.slice(0, -1));
      if (day < 1 || day > 31) throw new CronError(`'${part}' is outside 1 to 31`);
      spec.nearestWeekday.push(day);
    } else plain.push(part);
  }
  if (plain.length > 0) spec.values = expand(plain.join(','), 1, 31);
  return spec;
}

function parseDayOfWeek(field: string, dialect: CronDialect): WeekSpec {
  const spec = { any: false, values: [] as number[], lastOf: [] as number[], nth: [] as [number, number][] };
  if (field === '*' || field === '?') return { ...spec, any: true };
  // Normalize to 0 = Sunday. Quartz: 1 = Sunday to 7 = Saturday. Unix and Spring: 0 or 7 = Sunday.
  const quartz = dialect === 'quartz';
  const toSunday0 = (v: number) => {
    if (v < (quartz ? 1 : 0) || v > 7) throw new CronError(`day of week ${v} is outside ${quartz ? 1 : 0} to 7`);
    return quartz ? v - 1 : v % 7;
  };
  const min = quartz ? 1 : 0;
  const max = 7;
  const plain: string[] = [];
  for (const part of field.split(',')) {
    const upper = part.toUpperCase();
    const hash = /^(\w+)#(\d)$/.exec(upper);
    const last = /^(\w+)L$/.exec(upper);
    if (hash) {
      const k = Number(hash[2]);
      if (k < 1 || k > 5) throw new CronError(`'${part}': the occurrence must be 1 to 5`);
      spec.nth.push([toSunday0(number(hash[1] as string, DAYS, min)), k]);
    } else if (last && upper !== 'L') {
      spec.lastOf.push(toSunday0(number(last[1] as string, DAYS, min)));
    } else if (upper === 'L') {
      spec.values.push(6); // Quartz: L alone in day of week is Saturday
    } else plain.push(part);
  }
  if (plain.length > 0) for (const v of expand(plain.join(','), min, max, DAYS, min)) spec.values.push(toSunday0(v));
  spec.values = [...new Set(spec.values)].sort((a, b) => a - b);
  return spec;
}

export function parseCron(text: string, dialect?: CronDialect): CronResult {
  try {
    let source = text.trim();
    const macro = MACROS[source.toLowerCase()];
    if (macro) source = macro;
    const fields = source.split(/\s+/);
    if (fields.length < 5 || fields.length > 7) throw new CronError(`expected 5 to 7 fields, got ${fields.length}`);
    const d: CronDialect = dialect ?? (fields.length === 5 ? 'unix' : fields.length === 7 ? 'quartz' : 'spring');
    const [sec, min, hour, dom, mon, dow, year] = fields.length === 5 ? ['0', ...fields] : fields;
    if ((dom === '?' || dow === '?') === false && d === 'quartz' && dom !== '*' && dow !== '*') {
      throw new CronError('Quartz requires ? in day of month or day of week');
    }
    if ((sec as string).includes('?') || (min as string).includes('?') || (hour as string).includes('?') || (mon as string).includes('?')) {
      throw new CronError('? is allowed only in the day fields');
    }
    const cron: CronExpression = {
      source: text.trim(),
      dialect: d,
      seconds: expand(sec as string, 0, 59),
      minutes: expand(min as string, 0, 59),
      hours: expand(hour as string, 0, 23),
      months: expand(mon as string, 1, 12, MONTHS, 1),
      ...(year !== undefined && year !== '*' ? { years: expand(year, 1970, 2199) } : {}),
      dayOfMonth: parseDayOfMonth(dom as string),
      dayOfWeek: parseDayOfWeek(dow as string, d),
    };
    return { ok: true, cron };
  } catch (error) {
    return { ok: false, message: `invalid cron expression '${text}': ${error instanceof Error ? error.message : String(error)}` };
  }
}

const daysIn = (year: number, month: number): number => new Date(Date.UTC(year, month, 0)).getUTCDate(); // month 1 to 12
const weekday = (year: number, month: number, day: number): number => new Date(Date.UTC(year, month - 1, day)).getUTCDay();

function domMatches(spec: DaySpec, year: number, month: number, day: number): boolean {
  const last = daysIn(year, month);
  if (spec.values.includes(day)) return true;
  if (spec.last && day === last - spec.lastOffset) return true;
  if (spec.lastWeekday) {
    let d = last;
    while (weekday(year, month, d) === 0 || weekday(year, month, d) === 6) d -= 1;
    if (day === d) return true;
  }
  for (const target of spec.nearestWeekday) {
    if (target > last) continue;
    const wd = weekday(year, month, target);
    let d = target;
    if (wd === 6) d = target === 1 ? target + 2 : target - 1;
    else if (wd === 0) d = target === last ? target - 2 : target + 1;
    if (day === d) return true;
  }
  return false;
}

function dowMatches(spec: WeekSpec, year: number, month: number, day: number): boolean {
  const wd = weekday(year, month, day);
  if (spec.values.includes(wd)) return true;
  if (spec.lastOf.includes(wd) && day + 7 > daysIn(year, month)) return true;
  return spec.nth.some(([w, k]) => w === wd && Math.ceil(day / 7) === k);
}

function dayMatches(cron: CronExpression, year: number, month: number, day: number): boolean {
  const { dayOfMonth: dom, dayOfWeek: dow } = cron;
  if (dom.any && dow.any) return true;
  if (dow.any) return domMatches(dom, year, month, day);
  if (dom.any) return dowMatches(dow, year, month, day);
  const a = domMatches(dom, year, month, day);
  const b = dowMatches(dow, year, month, day);
  return cron.dialect === 'unix' ? a || b : a && b;
}

const MAX_YEARS = 400;

// The first instant strictly after `afterMs` (epoch milliseconds, UTC) the expression matches, or undefined if there is
// none within 400 years.
export function nextCron(cron: CronExpression, afterMs: number): number | undefined {
  const start = new Date(Math.floor(afterMs / 1000) * 1000 + 1000);
  const firstYear = start.getUTCFullYear();
  for (let year = firstYear; year < firstYear + MAX_YEARS; year++) {
    if (cron.years && !cron.years.includes(year)) continue;
    for (const month of cron.months) {
      if (year === firstYear && month < start.getUTCMonth() + 1) continue;
      const sameMonth = year === firstYear && month === start.getUTCMonth() + 1;
      for (let day = sameMonth ? start.getUTCDate() : 1; day <= daysIn(year, month); day++) {
        if (!dayMatches(cron, year, month, day)) continue;
        const sameDay = sameMonth && day === start.getUTCDate();
        for (const hour of cron.hours) {
          if (sameDay && hour < start.getUTCHours()) continue;
          const sameHour = sameDay && hour === start.getUTCHours();
          for (const minute of cron.minutes) {
            if (sameHour && minute < start.getUTCMinutes()) continue;
            const sameMinute = sameHour && minute === start.getUTCMinutes();
            for (const second of cron.seconds) {
              if (sameMinute && second < start.getUTCSeconds()) continue;
              return Date.UTC(year, month - 1, day, hour, minute, second);
            }
          }
        }
      }
    }
  }
  return undefined;
}
