// The FEEL built-in functions of DMN 1.5 (10.3.4), with the parameter names the specification gives, so named
// invocation works. Invalid arguments evaluate to null with a warning; nothing here reads host time or locale.
import { type BuiltinParameter, Fn, type Invoker, Overloaded } from './functions.js';
import { type Dec, Decimal, dec, int, isNumber, type Num, num, type Rounding } from './number.js';
import * as T from './temporal.js';
import type { FeelContext, FeelDate, FeelDateTime, FeelDaysTimeDuration, FeelFunction, FeelList, FeelRange, FeelTime, FeelType, FeelValue } from './types.js';
import { compare, context, equals, isContext, isFunction, isList, isRange, kindOf, list, range, same, toFeelString } from './values.js';

type Impl = (args: readonly FeelValue[], ctx: Invoker) => FeelValue;
interface Sig {
  params: string[];
  types?: Record<string, FeelType>;
  variadic?: boolean;
  impl: Impl;
}

const ANY: FeelType = { kind: 'any' };
const RANGE: FeelType = { kind: 'range', item: ANY };
const LIST: FeelType = { kind: 'list', item: ANY };

/** Parameter types implied by the specification's parameter names; they drive the implicit list conversions. */
const DEFAULT_TYPES: Record<string, FeelType> = {
  list: LIST,
  entries: LIST,
  contexts: LIST,
  context: { kind: 'context', fields: [] },
  m: { kind: 'context', fields: [] },
};

let table: Map<string, FeelFunction> | undefined;

export function builtin(name: string): FeelFunction | undefined {
  if (table === undefined) table = buildTable();
  return table.get(name);
}

export function builtinNames(): string[] {
  if (table === undefined) table = buildTable();
  return [...table.keys()];
}

function fn(name: string, sig: Sig): Fn {
  const params: BuiltinParameter[] = sig.params.map((p) => {
    const optional = p.endsWith('?');
    const n = optional ? p.slice(0, -1) : p;
    const type = sig.types?.[n] ?? (sig.variadic ? undefined : DEFAULT_TYPES[n]);
    return { name: n, ...(type ? { type } : {}), ...(optional ? { optional } : {}) };
  });
  return new Fn(params, sig.impl, name, sig.variadic ?? false);
}

function buildTable(): Map<string, FeelFunction> {
  const t = new Map<string, FeelFunction>();
  const def = (name: string, ...sigs: Sig[]) => {
    t.set(
      name,
      sigs.length === 1
        ? fn(name, sigs[0])
        : new Overloaded(
            name,
            sigs.map((s) => fn(name, s)),
          ),
    );
  };
  conversions(def);
  strings(def);
  lists(def);
  numbers(def);
  temporal(def);
  ranges(def);
  contexts(def);
  def('not', { params: ['negand'], impl: ([v], ctx) => (typeof v === 'boolean' ? !v : v === null ? null : bad(ctx, 'not')) });
  return t;
}

type Def = (name: string, ...sigs: Sig[]) => void;

// ---------------------------------------------------------------------------------------------------------------
// Helpers.

const str = (v: FeelValue): v is string => typeof v === 'string';
const n = (v: FeelValue) => dec(v as Num);
const isInt = (v: FeelValue) => isNumber(v);
const whole = (v: FeelValue) =>
  dec(v as Num)
    .trunc()
    .toNumber();
const codePoints = (s: string) => Array.from(s);

function bad(ctx: Invoker, name: string): null {
  return ctx.fail('feel.invalid-argument', `invalid arguments for ${name}`);
}

/** Varargs or a single list argument, as `min`, `max`, `sum` and friends accept. */
function items(args: readonly FeelValue[]): readonly FeelValue[] | undefined {
  if (args.length === 1 && isList(args[0])) return args[0].items;
  if (args.length === 1 && args[0] === null) return undefined;
  return args;
}

// ---------------------------------------------------------------------------------------------------------------
// Conversion functions.

function conversions(def: Def): void {
  def(
    'date',
    {
      params: ['from'],
      impl: ([v], ctx) => {
        if (str(v)) return T.parseDate(v) ?? bad(ctx, 'date');
        if (kindOf(v) === 'date') return v;
        if (kindOf(v) === 'dateTime') return T.dateOf(v as FeelDateTime);
        return bad(ctx, 'date');
      },
    },
    {
      params: ['year', 'month', 'day'],
      impl: ([y, m, d], ctx) => {
        if (![y, m, d].every((v) => isNumber(v) && dec(v).isInteger())) return bad(ctx, 'date');
        return T.makeDate(n(y).toNumber(), n(m).toNumber(), n(d).toNumber()) ?? bad(ctx, 'date');
      },
    },
  );
  def(
    'date and time',
    {
      params: ['from'],
      impl: ([v], ctx) => {
        if (str(v)) return T.parseDateTime(v) ?? bad(ctx, 'date and time');
        if (kindOf(v) === 'dateTime') return v;
        if (kindOf(v) === 'date') return T.dateToLocalDateTime(v as FeelDate);
        return bad(ctx, 'date and time');
      },
    },
    {
      params: ['date', 'time'],
      impl: ([d, tm], ctx) => {
        const k = kindOf(d);
        if ((k !== 'date' && k !== 'dateTime') || kindOf(tm) !== 'time') return bad(ctx, 'date and time');
        return T.makeDateTime(d as FeelDate, tm as FeelTime) ?? bad(ctx, 'date and time');
      },
    },
  );
  def(
    'time',
    {
      params: ['from'],
      impl: ([v], ctx) => {
        if (str(v)) return T.parseTime(v) ?? bad(ctx, 'time');
        const k = kindOf(v);
        if (k === 'time') return v;
        if (k === 'dateTime') return T.timeOf(v as FeelDateTime);
        if (k === 'date') return T.makeTime(0, 0, 0, 0, 0, null) as FeelTime;
        return bad(ctx, 'time');
      },
    },
    {
      params: ['hour', 'minute', 'second', 'offset?'],
      impl: ([h, m, s, offset], ctx) => {
        if (![h, m].every((v) => isNumber(v) && dec(v).isInteger()) || !isNumber(s)) return bad(ctx, 'time');
        let offsetSeconds: number | null = null;
        if (offset !== undefined && offset !== null) {
          if (kindOf(offset) !== 'daysTimeDuration') return bad(ctx, 'time');
          const ns = T.durationNs(offset as FeelDaysTimeDuration);
          if (ns % T.NS !== 0n) return bad(ctx, 'time');
          offsetSeconds = Number(ns / T.NS);
        }
        const sec = n(s);
        const whole = sec.floor();
        const nanos = sec.minus(whole).times(1e9).toDecimalPlaces(0, Decimal.ROUND_FLOOR).toNumber();
        return T.makeTime(n(h).toNumber(), n(m).toNumber(), whole.toNumber(), nanos, offsetSeconds, null) ?? bad(ctx, 'time');
      },
    },
  );
  def('number', {
    params: ['from', 'grouping separator?', 'decimal separator?'],
    impl: ([from, group, decimal], ctx) => {
      if (!str(from)) return bad(ctx, 'number');
      const g = group ?? null;
      const d = decimal ?? null;
      if (g !== null && (!str(g) || ![' ', ',', '.'].includes(g))) return bad(ctx, 'number');
      if (d !== null && (!str(d) || !['.', ','].includes(d))) return bad(ctx, 'number');
      if (g !== null && g === d) return bad(ctx, 'number');
      let text = from;
      if (g !== null) text = text.split(g).join('');
      if (d !== null && d !== '.') {
        if (text.includes('.')) return bad(ctx, 'number');
        text = text.replace(d, '.');
      }
      if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(text)) return bad(ctx, 'number');
      return num(new Decimal(text));
    },
  });
  def('string', { params: ['from'], impl: ([v]) => (v === null ? null : toFeelString(v)) });
  def('duration', {
    params: ['from'],
    impl: ([v], ctx) => {
      if (!str(v)) return bad(ctx, 'duration');
      return T.parseYearsMonthsDuration(v) ?? T.parseDaysTimeDuration(v) ?? bad(ctx, 'duration');
    },
  });
  def('years and months duration', {
    params: ['from', 'to'],
    impl: ([from, to], ctx) => {
      const a = asDateTime(from);
      const b = asDateTime(to);
      if (!a || !b) return bad(ctx, 'years and months duration');
      return T.ymDuration(T.monthsBetween(a, b)) ?? null;
    },
  });
}

function asDateTime(v: FeelValue): FeelDateTime | undefined {
  if (kindOf(v) === 'dateTime') return v as FeelDateTime;
  if (kindOf(v) === 'date') return T.dateToLocalDateTime(v as FeelDate);
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// String functions.

/** Translates an XPath regular expression and flags to a JavaScript RegExp; undefined when invalid. */
export function xpathRegex(pattern: string, flags: string | null, allMatches: boolean): RegExp | undefined {
  if (flags !== null && !/^[smixq]*$/.test(flags)) return undefined;
  let source = pattern;
  const f = flags ?? '';
  if (f.includes('q')) source = source.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
  else {
    if (f.includes('x')) source = stripRegexWhitespace(source);
    if (/\(\?[^:]|\\0/.test(source)) return undefined;
    const blocks = translateBlocks(source);
    if (blocks === undefined) return undefined;
    source = blocks;
  }
  const subtraction = !f.includes('q') && /\[[^\]]*-\[/.test(source);
  if (subtraction) source = translateSubtraction(source);
  let js = subtraction ? 'v' : 'u';
  if (f.includes('s')) js += 's';
  if (f.includes('m')) js += 'm';
  if (f.includes('i')) js += 'i';
  if (allMatches) js += 'g';
  try {
    return new RegExp(source, js);
  } catch {
    return undefined;
  }
}

/** Unicode blocks XPath names with \p{IsBlock}; JavaScript has no block escapes, so they become ranges. */
const BLOCKS: Record<string, string> = {
  BasicLatin: '\\u0000-\\u007F',
  'Latin-1Supplement': '\\u0080-\\u00FF',
  'LatinExtended-A': '\\u0100-\\u017F',
  'LatinExtended-B': '\\u0180-\\u024F',
  Greek: '\\u0370-\\u03FF',
  GreekandCoptic: '\\u0370-\\u03FF',
  Cyrillic: '\\u0400-\\u04FF',
  Hebrew: '\\u0590-\\u05FF',
  Arabic: '\\u0600-\\u06FF',
  CJKUnifiedIdeographs: '\\u4E00-\\u9FFF',
};

function translateBlocks(source: string): string | undefined {
  let failed = false;
  const out = source.replace(/\\([pP])\{Is([A-Za-z0-9-]+)\}/g, (_m, p: string, name: string) => {
    const range = BLOCKS[name];
    if (range === undefined) {
      failed = true;
      return '';
    }
    return p === 'p' ? `[${range}]` : `[^${range}]`;
  });
  return failed ? undefined : out;
}

/** XPath character class subtraction [A-Z-[OI]] becomes the v-flag form [[A-Z]--[OI]]. */
function translateSubtraction(source: string): string {
  return source.replace(/\[([^\][]*)-\[([^\]]*)\]\]/g, (_m, base: string, minus: string) => `[[${base}]--[${minus}]]`);
}

function stripRegexWhitespace(source: string): string {
  let out = '';
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '[') inClass = true;
    if (c === ']') inClass = false;
    if (!inClass && /\s/.test(c)) continue;
    out += c;
  }
  return out;
}

function strings(def: Def): void {
  def('substring', {
    params: ['string', 'start position', 'length?'],
    impl: ([s, start, length], ctx) => {
      if (!str(s) || !isNumber(start) || (length !== undefined && length !== null && !isNumber(length))) return bad(ctx, 'substring');
      const cps = codePoints(s);
      let from = n(start).trunc().toNumber();
      if (from === 0) return bad(ctx, 'substring');
      from = from > 0 ? from - 1 : cps.length + from;
      if (from < 0) from = 0;
      if (length === undefined || length === null) return cps.slice(from).join('');
      const len = n(length).trunc().toNumber();
      if (len < 0) return bad(ctx, 'substring');
      return cps.slice(from, from + len).join('');
    },
  });
  def('string length', { params: ['string'], impl: ([s], ctx) => (str(s) ? int(codePoints(s).length) : bad(ctx, 'string length')) });
  def('upper case', { params: ['string'], impl: ([s], ctx) => (str(s) ? s.toUpperCase() : bad(ctx, 'upper case')) });
  def('lower case', { params: ['string'], impl: ([s], ctx) => (str(s) ? s.toLowerCase() : bad(ctx, 'lower case')) });
  def('substring before', {
    params: ['string', 'match'],
    impl: ([s, m], ctx) => {
      if (!str(s) || !str(m)) return bad(ctx, 'substring before');
      const i = s.indexOf(m);
      return i < 0 ? '' : s.slice(0, i);
    },
  });
  def('substring after', {
    params: ['string', 'match'],
    impl: ([s, m], ctx) => {
      if (!str(s) || !str(m)) return bad(ctx, 'substring after');
      const i = s.indexOf(m);
      return i < 0 ? '' : s.slice(i + m.length);
    },
  });
  def('contains', { params: ['string', 'match'], impl: ([s, m], ctx) => (str(s) && str(m) ? s.includes(m) : bad(ctx, 'contains')) });
  def('starts with', { params: ['string', 'match'], impl: ([s, m], ctx) => (str(s) && str(m) ? s.startsWith(m) : bad(ctx, 'starts with')) });
  def('ends with', { params: ['string', 'match'], impl: ([s, m], ctx) => (str(s) && str(m) ? s.endsWith(m) : bad(ctx, 'ends with')) });
  def('matches', {
    params: ['input', 'pattern', 'flags?'],
    impl: ([s, p, f], ctx) => {
      if (!str(s) || !str(p) || (f !== undefined && f !== null && !str(f))) return bad(ctx, 'matches');
      const re = xpathRegex(p, (f as string | undefined) ?? null, false);
      return re ? re.test(s) : bad(ctx, 'matches');
    },
  });
  def('replace', {
    params: ['input', 'pattern', 'replacement', 'flags?'],
    impl: ([s, p, r, f], ctx) => {
      if (!str(s) || !str(p) || !str(r) || (f !== undefined && f !== null && !str(f))) return bad(ctx, 'replace');
      const flags = (f as string | undefined) ?? null;
      const re = xpathRegex(p, flags, true);
      if (!re || re.test('')) return bad(ctx, 'replace');
      re.lastIndex = 0;
      const replacement = flags?.includes('q') ? r.replace(/\$/g, '$$$$') : xpathReplacement(r);
      if (replacement === undefined) return bad(ctx, 'replace');
      const out = s.replace(re, replacement);
      ctx.checkLength(out.length);
      return out;
    },
  });
  def('split', {
    params: ['string', 'delimiter'],
    impl: ([s, d], ctx) => {
      if (!str(s) || !str(d)) return bad(ctx, 'split');
      const re = xpathRegex(d, null, true);
      if (!re || re.test('')) return bad(ctx, 'split');
      re.lastIndex = 0;
      const out: FeelValue[] = [];
      let last = 0;
      for (const m of s.matchAll(re)) {
        out.push(s.slice(last, m.index));
        last = (m.index as number) + m[0].length;
      }
      out.push(s.slice(last));
      return list(out);
    },
  });
  def('string join', {
    params: ['list', 'delimiter?'],
    impl: ([l, d], ctx) => {
      if (!isList(l) || (d !== undefined && d !== null && !str(d))) return bad(ctx, 'string join');
      const parts: string[] = [];
      for (const item of l.items) {
        if (item === null) continue;
        if (!str(item)) return bad(ctx, 'string join');
        parts.push(item);
      }
      return parts.join((d as string | undefined) ?? '');
    },
  });
}

function xpathReplacement(r: string): string | undefined {
  let out = '';
  for (let i = 0; i < r.length; i++) {
    const c = r[i];
    if (c === '\\') {
      const next = r[i + 1];
      if (next !== '\\' && next !== '$') return undefined;
      out += next === '$' ? '$$' : '\\';
      i++;
    } else if (c === '$') {
      if (!/[0-9]/.test(r[i + 1] ?? '')) return undefined;
      if (r[i + 1] === '0') {
        out += '$&';
        i++;
      } else out += '$';
    } else out += c;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// List functions.

function sortValues(values: readonly FeelValue[]): FeelValue[] | undefined {
  let failed = false;
  const out = [...values].sort((a, b) => {
    const c = compare(a, b);
    if (c === undefined) failed = true;
    return c ?? 0;
  });
  return failed ? undefined : out;
}

function extreme(name: string, sign: number): Sig {
  return {
    params: ['list'],
    variadic: true,
    impl: (args, ctx) => {
      const values = items(args);
      if (values === undefined || values.length === 0) return values === undefined ? bad(ctx, name) : null;
      let best = values[0];
      for (const v of values.slice(1)) {
        const c = compare(v, best);
        if (c === undefined) return bad(ctx, name);
        if (c * sign > 0) best = v;
      }
      if (values.length === 1 && compare(best, best) === undefined) return bad(ctx, name);
      return best;
    },
  };
}

function numeric(values: readonly FeelValue[] | undefined): Dec[] | undefined {
  if (values === undefined) return undefined;
  const out: Dec[] = [];
  for (const v of values) {
    if (!isNumber(v)) return undefined;
    out.push(dec(v));
  }
  return out;
}

function lists(def: Def): void {
  def('list contains', {
    params: ['list', 'element'],
    impl: ([l, e], ctx) => {
      if (!isList(l)) return bad(ctx, 'list contains');
      return l.items.some((item) => equals(item, e) === true);
    },
  });
  def('count', {
    params: ['list'],
    variadic: true,
    impl: (args, ctx) => {
      const values = items(args);
      return values === undefined ? bad(ctx, 'count') : int(values.length);
    },
  });
  def('min', extreme('min', -1));
  def('max', extreme('max', 1));
  def('sum', {
    params: ['list'],
    variadic: true,
    impl: (args, ctx) => {
      const values = numeric(items(args));
      if (values === undefined) return bad(ctx, 'sum');
      if (values.length === 0) return null;
      return num(values.reduce((a, b) => a.plus(b), new Decimal(0)));
    },
  });
  def('product', {
    params: ['list'],
    variadic: true,
    impl: (args, ctx) => {
      const values = numeric(items(args));
      if (values === undefined || values.length === 0) return bad(ctx, 'product');
      return num(values.reduce((a, b) => a.times(b), new Decimal(1)));
    },
  });
  def('mean', {
    params: ['list'],
    variadic: true,
    impl: (args, ctx) => {
      const values = numeric(items(args));
      if (values === undefined) return bad(ctx, 'mean');
      if (values.length === 0) return null;
      return num(values.reduce((a, b) => a.plus(b), new Decimal(0)).div(values.length));
    },
  });
  def('median', {
    params: ['list'],
    variadic: true,
    impl: (args, ctx) => {
      const values = numeric(items(args));
      if (values === undefined) return bad(ctx, 'median');
      if (values.length === 0) return null;
      const sorted = [...values].sort((a, b) => a.cmp(b));
      const mid = Math.floor(sorted.length / 2);
      return num(sorted.length % 2 === 1 ? sorted[mid] : sorted[mid - 1].plus(sorted[mid]).div(2));
    },
  });
  def('stddev', {
    params: ['list'],
    variadic: true,
    impl: (args, ctx) => {
      const values = numeric(items(args));
      if (values === undefined || values.length < 2) return bad(ctx, 'stddev');
      const mean = values.reduce((a, b) => a.plus(b), new Decimal(0)).div(values.length);
      const variance = values.reduce((a, b) => a.plus(b.minus(mean).pow(2)), new Decimal(0)).div(values.length - 1);
      return num(variance.sqrt());
    },
  });
  def('mode', {
    params: ['list'],
    variadic: true,
    impl: (args, ctx) => {
      const values = items(args);
      if (values === undefined) return bad(ctx, 'mode');
      if (values.length === 0) return list([]);
      const groups: { v: FeelValue; c: number }[] = [];
      for (const v of values) {
        if (!isNumber(v)) return bad(ctx, 'mode');
        const g = groups.find((x) => equals(x.v, v) === true);
        if (g) g.c++;
        else groups.push({ v, c: 1 });
      }
      const max = Math.max(...groups.map((g) => g.c));
      return list(sortValues(groups.filter((g) => g.c === max).map((g) => g.v)) ?? []);
    },
  });
  def('all', {
    params: ['list'],
    variadic: true,
    impl: (args, ctx) => {
      const values = items(args);
      if (values === undefined) return bad(ctx, 'all');
      let sawNull = false;
      let result: boolean | null = true;
      for (const v of values) {
        if (v !== null && typeof v !== 'boolean') return bad(ctx, 'all');
        if (v === false) result = false;
        if (v === null) sawNull = true;
      }
      return result === false ? false : sawNull ? null : true;
    },
  });
  def('any', {
    params: ['list'],
    variadic: true,
    impl: (args, ctx) => {
      const values = items(args);
      if (values === undefined) return bad(ctx, 'any');
      let sawNull = false;
      let result: boolean | null = false;
      for (const v of values) {
        if (v !== null && typeof v !== 'boolean') return bad(ctx, 'any');
        if (v === true) result = true;
        if (v === null) sawNull = true;
      }
      return result === true ? true : sawNull ? null : false;
    },
  });
  def('sublist', {
    params: ['list', 'start position', 'length?'],
    impl: ([l, start, length], ctx) => {
      if (!isList(l) || !isInt(start) || (length !== undefined && length !== null && !isInt(length))) return bad(ctx, 'sublist');
      const s = whole(start);
      if (s === 0 || Math.abs(s) > l.items.length) return bad(ctx, 'sublist');
      const from = s > 0 ? s - 1 : l.items.length + s;
      if (length === undefined || length === null) return list(l.items.slice(from));
      const len = whole(length);
      if (len < 0 || from + len > l.items.length) return bad(ctx, 'sublist');
      return list(l.items.slice(from, from + len));
    },
  });
  def('append', {
    params: ['list', 'item'],
    variadic: true,
    impl: ([l, ...rest], ctx) => {
      if (!isList(l)) return bad(ctx, 'append');
      ctx.checkLength(l.items.length + rest.length);
      return list([...l.items, ...rest]);
    },
  });
  def('concatenate', {
    params: ['list'],
    variadic: true,
    impl: (args, ctx) => {
      const out: FeelValue[] = [];
      for (const a of args) {
        if (!isList(a)) return bad(ctx, 'concatenate');
        out.push(...a.items);
        ctx.checkLength(out.length);
      }
      return list(out);
    },
  });
  def('insert before', {
    params: ['list', 'position', 'newItem'],
    impl: ([l, p, item], ctx) => {
      if (!isList(l) || !isInt(p)) return bad(ctx, 'insert before');
      const pos = whole(p);
      if (pos === 0 || Math.abs(pos) > l.items.length) return bad(ctx, 'insert before');
      const at = pos > 0 ? pos - 1 : l.items.length + pos;
      return list([...l.items.slice(0, at), item, ...l.items.slice(at)]);
    },
  });
  def('remove', {
    params: ['list', 'position'],
    impl: ([l, p], ctx) => {
      if (!isList(l) || !isInt(p)) return bad(ctx, 'remove');
      const pos = whole(p);
      if (pos === 0 || Math.abs(pos) > l.items.length) return bad(ctx, 'remove');
      const at = pos > 0 ? pos - 1 : l.items.length + pos;
      return list([...l.items.slice(0, at), ...l.items.slice(at + 1)]);
    },
  });
  def('reverse', { params: ['list'], impl: ([l], ctx) => (isList(l) ? list([...l.items].reverse()) : bad(ctx, 'reverse')) });
  def('index of', {
    params: ['list', 'match'],
    impl: ([l, m], ctx) => {
      if (!isList(l)) return bad(ctx, 'index of');
      const out: FeelValue[] = [];
      l.items.forEach((item, i) => {
        if (equals(item, m) === true) out.push(int(i + 1));
      });
      return list(out);
    },
  });
  def('union', {
    params: ['list'],
    variadic: true,
    impl: (args, ctx) => {
      const out: FeelValue[] = [];
      for (const a of args) {
        if (!isList(a)) return bad(ctx, 'union');
        for (const item of a.items) if (!out.some((x) => equals(x, item) === true)) out.push(item);
      }
      return list(out);
    },
  });
  def('distinct values', {
    params: ['list'],
    impl: ([l], ctx) => {
      if (!isList(l)) return bad(ctx, 'distinct values');
      const out: FeelValue[] = [];
      for (const item of l.items) if (!out.some((x) => equals(x, item) === true)) out.push(item);
      return list(out);
    },
  });
  def('flatten', {
    params: ['list'],
    impl: ([l], ctx) => {
      if (!isList(l)) return bad(ctx, 'flatten');
      const out: FeelValue[] = [];
      const walk = (xs: readonly FeelValue[]) => {
        for (const x of xs) {
          if (isList(x)) walk(x.items);
          else out.push(x);
          ctx.checkLength(out.length);
        }
      };
      walk(l.items);
      return list(out);
    },
  });
  def('sort', {
    params: ['list', 'precedes?'],
    impl: ([l, precedes], ctx) => {
      if (!isList(l)) return bad(ctx, 'sort');
      if (precedes === undefined || precedes === null) return sortValues(l.items) ? list(sortValues(l.items) as FeelValue[]) : bad(ctx, 'sort');
      if (!isFunction(precedes)) return bad(ctx, 'sort');
      let failed = false;
      const out = mergeSort([...l.items], (a, b) => {
        ctx.tick();
        const r = ctx.invokeFunction(precedes, [a, b]);
        if (typeof r !== 'boolean') failed = true;
        return r === true;
      });
      return failed ? bad(ctx, 'sort') : list(out);
    },
  });
  def(
    'list replace',
    {
      params: ['list', 'position', 'newItem'],
      types: { list: LIST, position: { kind: 'number' } },
      impl: ([l, p, item], ctx) => {
        if (!isList(l) || !isInt(p)) return bad(ctx, 'list replace');
        const pos = whole(p);
        if (pos === 0 || Math.abs(pos) > l.items.length) return bad(ctx, 'list replace');
        const at = pos > 0 ? pos - 1 : l.items.length + pos;
        const out = [...l.items];
        out[at] = item;
        return list(out);
      },
    },
    {
      params: ['list', 'match', 'newItem'],
      types: { list: LIST, match: { kind: 'function', result: ANY } },
      impl: ([l, m, item], ctx) => {
        if (!isList(l) || !isFunction(m)) return bad(ctx, 'list replace');
        const out: FeelValue[] = [];
        for (const x of l.items) {
          const r = ctx.invokeFunction(m, [x, item]);
          if (typeof r !== 'boolean') return bad(ctx, 'list replace');
          out.push(r ? item : x);
        }
        return list(out);
      },
    },
  );
}

/** A stable merge sort driven by a `precedes` predicate. */
function mergeSort<T>(xs: T[], precedes: (a: T, b: T) => boolean): T[] {
  if (xs.length < 2) return xs;
  const mid = Math.floor(xs.length / 2);
  const a = mergeSort(xs.slice(0, mid), precedes);
  const b = mergeSort(xs.slice(mid), precedes);
  const out: T[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (precedes(b[j], a[i])) out.push(b[j++]);
    else out.push(a[i++]);
  }
  return out.concat(a.slice(i), b.slice(j));
}

// ---------------------------------------------------------------------------------------------------------------
// Numeric functions.

function scaled(name: string, rounding: Rounding, scaleOptional: boolean): Sig {
  return {
    params: ['n', scaleOptional ? 'scale?' : 'scale'],
    impl: ([v, s], ctx) => {
      if (!isNumber(v)) return bad(ctx, name);
      let scale = 0;
      if (s === null) return bad(ctx, name);
      if (s !== undefined) {
        if (!isNumber(s)) return bad(ctx, name);
        scale = whole(s);
        if (scale < -6111 || scale > 6176) return bad(ctx, name);
      } else if (!scaleOptional) return bad(ctx, name);
      const d = n(v);
      if (scale >= 0) return num(d.toDecimalPlaces(scale, rounding));
      const factor = new Decimal(10).pow(-scale);
      return num(d.div(factor).toDecimalPlaces(0, rounding).times(factor));
    },
  };
}

function numbers(def: Def): void {
  def('decimal', scaled('decimal', Decimal.ROUND_HALF_EVEN, false));
  def('floor', scaled('floor', Decimal.ROUND_FLOOR, true));
  def('ceiling', scaled('ceiling', Decimal.ROUND_CEIL, true));
  def('round up', scaled('round up', Decimal.ROUND_UP, false));
  def('round down', scaled('round down', Decimal.ROUND_DOWN, false));
  def('round half up', scaled('round half up', Decimal.ROUND_HALF_UP, false));
  def('round half down', scaled('round half down', Decimal.ROUND_HALF_DOWN, false));
  def('abs', {
    params: ['n'],
    impl: ([v], ctx) => {
      if (isNumber(v)) return num(n(v).abs());
      if (kindOf(v) === 'daysTimeDuration') {
        const ns = T.durationNs(v as FeelDaysTimeDuration);
        return T.dtDuration(ns < 0n ? -ns : ns);
      }
      if (kindOf(v) === 'yearsMonthsDuration') return T.ymDuration(Math.abs((v as { months: number }).months)) ?? null;
      return bad(ctx, 'abs');
    },
  });
  def('modulo', {
    params: ['dividend', 'divisor'],
    impl: ([a, b], ctx) => {
      if (!isNumber(a) || !isNumber(b) || n(b).isZero()) return bad(ctx, 'modulo');
      const x = n(a);
      const y = n(b);
      return num(x.minus(y.times(x.div(y).floor())));
    },
  });
  def('sqrt', { params: ['number'], impl: ([v], ctx) => (isNumber(v) && !n(v).isNeg() ? num(n(v).sqrt()) : bad(ctx, 'sqrt')) });
  def('log', { params: ['number'], impl: ([v], ctx) => (isNumber(v) && n(v).gt(0) ? num(n(v).ln()) : bad(ctx, 'log')) });
  def('exp', { params: ['number'], impl: ([v], ctx) => (isNumber(v) ? num(n(v).exp()) : bad(ctx, 'exp')) });
  const integral = (v: FeelValue) => isNumber(v) && dec(v).isInteger();
  def('odd', { params: ['number'], impl: ([v], ctx) => (integral(v) ? n(v).mod(2).abs().eq(1) : bad(ctx, 'odd')) });
  def('even', { params: ['number'], impl: ([v], ctx) => (integral(v) ? n(v).mod(2).isZero() : bad(ctx, 'even')) });
}

// ---------------------------------------------------------------------------------------------------------------
// Date and time functions.

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function dateLike(v: FeelValue): FeelDate | undefined {
  const k = kindOf(v);
  return k === 'date' || k === 'dateTime' ? (v as FeelDate) : undefined;
}

function temporal(def: Def): void {
  def('is', { params: ['value1', 'value2'], impl: ([a, b]) => same(a, b) });
  def('day of year', { params: ['date'], impl: ([v], ctx) => (dateLike(v) ? int(T.dayOfYear(v as FeelDate)) : bad(ctx, 'day of year')) });
  def('day of week', { params: ['date'], impl: ([v], ctx) => (dateLike(v) ? DAYS[T.weekday(T.dateDays(v as FeelDate)) - 1] : bad(ctx, 'day of week')) });
  def('month of year', { params: ['date'], impl: ([v], ctx) => (dateLike(v) ? MONTHS[(v as FeelDate).month - 1] : bad(ctx, 'month of year')) });
  def('week of year', { params: ['date'], impl: ([v], ctx) => (dateLike(v) ? int(T.isoWeek(v as FeelDate)) : bad(ctx, 'week of year')) });
  def('now', { params: [], impl: (_args, ctx) => ctx.env.now });
  def('today', { params: [], impl: (_args, ctx) => T.dateOf(ctx.env.now) });
}

// ---------------------------------------------------------------------------------------------------------------
// Range functions (DMN 1.5 10.3.4.9). Endpoints carry an infinity marker for unbounded sides.

interface End {
  v: FeelValue;
  inf: number;
}
const lo = (r: FeelRange): End => ({ v: r.start ?? null, inf: r.start === undefined ? -1 : 0 });
const hi = (r: FeelRange): End => ({ v: r.end ?? null, inf: r.end === undefined ? 1 : 0 });
const pt = (v: FeelValue): End => ({ v, inf: 0 });

class Incomparable extends Error {}
function cmp(a: End, b: End): number {
  if (a.inf !== 0 || b.inf !== 0) {
    if (a.inf === b.inf) return 0;
    return a.inf - b.inf < 0 ? -1 : 1;
  }
  const c = compare(a.v, b.v);
  if (c === undefined) throw new Incomparable();
  return c;
}
const lt = (a: End, b: End) => cmp(a, b) < 0;
const gt = (a: End, b: End) => cmp(a, b) > 0;
const eq = (a: End, b: End) => cmp(a, b) === 0;

function rangeFn(name: string, sigs: { params: [string, string]; kinds: ['range' | 'point', 'range' | 'point']; test: (a: FeelValue, b: FeelValue) => boolean }[]): Sig[] {
  return sigs.map((s) => ({
    params: s.params,
    types: Object.fromEntries(s.params.map((p, i) => [p, s.kinds[i] === 'range' ? RANGE : ANY])),
    impl: ([a, b], ctx) => {
      if (a === null || b === null) return bad(ctx, name);
      if (s.kinds[0] === 'point' && isRange(a)) return bad(ctx, name);
      if (s.kinds[1] === 'point' && isRange(b)) return bad(ctx, name);
      try {
        return s.test(a, b);
      } catch (error) {
        if (error instanceof Incomparable) return bad(ctx, name);
        throw error;
      }
    },
  }));
}

function ranges(def: Def): void {
  const R = (v: FeelValue) => v as FeelRange;
  def(
    'before',
    ...rangeFn('before', [
      { params: ['range1', 'range2'], kinds: ['range', 'range'], test: (a, b) => lt(hi(R(a)), lo(R(b))) || ((!R(a).endIncluded || !R(b).startIncluded) && eq(hi(R(a)), lo(R(b)))) },
      { params: ['range', 'point'], kinds: ['range', 'point'], test: (a, b) => lt(hi(R(a)), pt(b)) || (eq(hi(R(a)), pt(b)) && !R(a).endIncluded) },
      { params: ['point', 'range'], kinds: ['point', 'range'], test: (a, b) => lt(pt(a), lo(R(b))) || (eq(pt(a), lo(R(b))) && !R(b).startIncluded) },
      { params: ['point1', 'point2'], kinds: ['point', 'point'], test: (a, b) => lt(pt(a), pt(b)) },
    ]),
  );
  def(
    'after',
    ...rangeFn('after', [
      { params: ['range1', 'range2'], kinds: ['range', 'range'], test: (a, b) => gt(lo(R(a)), hi(R(b))) || ((!R(a).startIncluded || !R(b).endIncluded) && eq(lo(R(a)), hi(R(b)))) },
      { params: ['range', 'point'], kinds: ['range', 'point'], test: (a, b) => gt(lo(R(a)), pt(b)) || (eq(lo(R(a)), pt(b)) && !R(a).startIncluded) },
      { params: ['point', 'range'], kinds: ['point', 'range'], test: (a, b) => gt(pt(a), hi(R(b))) || (eq(pt(a), hi(R(b))) && !R(b).endIncluded) },
      { params: ['point1', 'point2'], kinds: ['point', 'point'], test: (a, b) => gt(pt(a), pt(b)) },
    ]),
  );
  def(
    'meets',
    ...rangeFn('meets', [{ params: ['range1', 'range2'], kinds: ['range', 'range'], test: (a, b) => R(a).endIncluded && R(b).startIncluded && eq(hi(R(a)), lo(R(b))) }]),
  );
  def(
    'met by',
    ...rangeFn('met by', [{ params: ['range1', 'range2'], kinds: ['range', 'range'], test: (a, b) => R(a).startIncluded && R(b).endIncluded && eq(lo(R(a)), hi(R(b))) }]),
  );
  const overlaps = (a: FeelRange, b: FeelRange) =>
    (gt(hi(a), lo(b)) || (eq(hi(a), lo(b)) && a.endIncluded && b.startIncluded)) && (lt(lo(a), hi(b)) || (eq(lo(a), hi(b)) && a.startIncluded && b.endIncluded));
  def('overlaps', ...rangeFn('overlaps', [{ params: ['range1', 'range2'], kinds: ['range', 'range'], test: (a, b) => overlaps(R(a), R(b)) }]));
  const overlapsBefore = (a: FeelRange, b: FeelRange) =>
    (lt(lo(a), lo(b)) || (eq(lo(a), lo(b)) && a.startIncluded && !b.startIncluded)) &&
    (gt(hi(a), lo(b)) || (eq(hi(a), lo(b)) && a.endIncluded && b.startIncluded)) &&
    (lt(hi(a), hi(b)) || (eq(hi(a), hi(b)) && (!a.endIncluded || b.endIncluded)));
  def('overlaps before', ...rangeFn('overlaps before', [{ params: ['range1', 'range2'], kinds: ['range', 'range'], test: (a, b) => overlapsBefore(R(a), R(b)) }]));
  def('overlaps after', ...rangeFn('overlaps after', [{ params: ['range1', 'range2'], kinds: ['range', 'range'], test: (a, b) => overlapsBefore(R(b), R(a)) }]));
  def(
    'finishes',
    ...rangeFn('finishes', [
      {
        params: ['range1', 'range2'],
        kinds: ['range', 'range'],
        test: (a, b) =>
          R(a).endIncluded === R(b).endIncluded && eq(hi(R(a)), hi(R(b))) && (gt(lo(R(a)), lo(R(b))) || (eq(lo(R(a)), lo(R(b))) && (!R(a).startIncluded || R(b).startIncluded))),
      },
      { params: ['point', 'range'], kinds: ['point', 'range'], test: (a, b) => R(b).endIncluded && eq(hi(R(b)), pt(a)) },
    ]),
  );
  def(
    'finished by',
    ...rangeFn('finished by', [
      {
        params: ['range1', 'range2'],
        kinds: ['range', 'range'],
        test: (a, b) =>
          R(a).endIncluded === R(b).endIncluded && eq(hi(R(a)), hi(R(b))) && (lt(lo(R(a)), lo(R(b))) || (eq(lo(R(a)), lo(R(b))) && (R(a).startIncluded || !R(b).startIncluded))),
      },
      { params: ['range', 'point'], kinds: ['range', 'point'], test: (a, b) => R(a).endIncluded && eq(hi(R(a)), pt(b)) },
    ]),
  );
  const includesPoint = (r: FeelRange, p: FeelValue) => (lt(lo(r), pt(p)) && gt(hi(r), pt(p))) || (eq(lo(r), pt(p)) && r.startIncluded) || (eq(hi(r), pt(p)) && r.endIncluded);
  const includesRange = (a: FeelRange, b: FeelRange) =>
    (lt(lo(a), lo(b)) || (eq(lo(a), lo(b)) && (a.startIncluded || !b.startIncluded))) && (gt(hi(a), hi(b)) || (eq(hi(a), hi(b)) && (a.endIncluded || !b.endIncluded)));
  def(
    'includes',
    ...rangeFn('includes', [
      { params: ['range1', 'range2'], kinds: ['range', 'range'], test: (a, b) => includesRange(R(a), R(b)) },
      { params: ['range', 'point'], kinds: ['range', 'point'], test: (a, b) => includesPoint(R(a), b) },
    ]),
  );
  def(
    'during',
    ...rangeFn('during', [
      { params: ['range1', 'range2'], kinds: ['range', 'range'], test: (a, b) => includesRange(R(b), R(a)) },
      { params: ['point', 'range'], kinds: ['point', 'range'], test: (a, b) => includesPoint(R(b), a) },
    ]),
  );
  def(
    'starts',
    ...rangeFn('starts', [
      {
        params: ['range1', 'range2'],
        kinds: ['range', 'range'],
        test: (a, b) =>
          R(a).startIncluded === R(b).startIncluded && eq(lo(R(a)), lo(R(b))) && (lt(hi(R(a)), hi(R(b))) || (eq(hi(R(a)), hi(R(b))) && (!R(a).endIncluded || R(b).endIncluded))),
      },
      { params: ['point', 'range'], kinds: ['point', 'range'], test: (a, b) => R(b).startIncluded && eq(lo(R(b)), pt(a)) },
    ]),
  );
  def(
    'started by',
    ...rangeFn('started by', [
      {
        params: ['range1', 'range2'],
        kinds: ['range', 'range'],
        test: (a, b) =>
          R(a).startIncluded === R(b).startIncluded && eq(lo(R(a)), lo(R(b))) && (lt(hi(R(b)), hi(R(a))) || (eq(hi(R(b)), hi(R(a))) && (!R(b).endIncluded || R(a).endIncluded))),
      },
      { params: ['range', 'point'], kinds: ['range', 'point'], test: (a, b) => R(a).startIncluded && eq(lo(R(a)), pt(b)) },
    ]),
  );
  def(
    'coincides',
    ...rangeFn('coincides', [
      {
        params: ['range1', 'range2'],
        kinds: ['range', 'range'],
        test: (a, b) => eq(lo(R(a)), lo(R(b))) && eq(hi(R(a)), hi(R(b))) && R(a).startIncluded === R(b).startIncluded && R(a).endIncluded === R(b).endIncluded,
      },
      { params: ['point1', 'point2'], kinds: ['point', 'point'], test: (a, b) => eq(pt(a), pt(b)) },
    ]),
  );
  def('range', {
    params: ['from'],
    impl: ([v], ctx) => {
      if (!str(v)) return bad(ctx, 'range');
      return parseRangeString(v, ctx) ?? bad(ctx, 'range');
    },
  });
}

/** Parses the `range()` built-in's string: an interval of literal endpoints or a unary comparison. */
function parseRangeString(text: string, ctx: Invoker): FeelValue | undefined {
  const s = text.trim();
  const literal = (t: string): FeelValue | undefined => {
    const x = t.trim();
    if (x === '') return undefined;
    if (x === 'null') return null;
    if (/^-?(\d+(\.\d+)?|\.\d+)$/.test(x)) return num(new Decimal(x));
    const string = /^"((?:[^"\\]|\\.)*)"$/.exec(x);
    if (string) return string[1].replace(/\\(.)/g, '$1');
    const at = /^@"(.*)"$/.exec(x);
    const fn = /^(date and time|date|time|duration)\("(.*)"\)$/.exec(x);
    const body = at ? at[1] : fn ? fn[2] : undefined;
    if (body === undefined) return undefined;
    if (fn) {
      const kind = fn[1];
      const v =
        kind === 'date'
          ? T.parseDate(body)
          : kind === 'time'
            ? T.parseTime(body)
            : kind === 'date and time'
              ? T.parseDateTime(body)
              : (T.parseYearsMonthsDuration(body) ?? T.parseDaysTimeDuration(body));
      return v;
    }
    if (/^-?P/.test(body)) return T.parseYearsMonthsDuration(body) ?? T.parseDaysTimeDuration(body);
    if (body.includes('T')) return T.parseDateTime(body);
    if (/^\d{2}:/.test(body)) return T.parseTime(body);
    return T.parseDate(body);
  };
  const m = /^([[(\]])(.*)\.\.(.*)([\])[])$/s.exec(s);
  if (!m) return undefined;
  const a = literal(m[2]);
  const b = literal(m[3]);
  if (a === undefined || b === undefined || (a === null && b === null)) return undefined;
  if (a !== null && b !== null) {
    const c = compare(a, b);
    if (c === undefined || c > 0) return undefined;
  }
  void ctx;
  return range(a, b, m[1] === '[', m[4] === ']');
}

// ---------------------------------------------------------------------------------------------------------------
// Context functions.

function contexts(def: Def): void {
  def('get value', {
    params: ['m', 'key'],
    impl: ([m, k], ctx) => {
      if (!isContext(m) || !str(k)) return bad(ctx, 'get value');
      return m.entries.has(k) ? (m.entries.get(k) as FeelValue) : null;
    },
  });
  def('get entries', {
    params: ['m'],
    impl: ([m], ctx) => {
      if (!isContext(m)) return bad(ctx, 'get entries');
      return list(
        [...m.entries].map(([key, value]) =>
          context([
            ['key', key],
            ['value', value],
          ]),
        ),
      );
    },
  });
  def('context', {
    params: ['entries'],
    impl: ([l], ctx) => {
      const entries = isList(l) ? l.items : isContext(l) ? [l] : undefined;
      if (entries === undefined) return bad(ctx, 'context');
      const out = new Map<string, FeelValue>();
      for (const e of entries) {
        if (!isContext(e) || !e.entries.has('key') || !e.entries.has('value')) return bad(ctx, 'context');
        const key = e.entries.get('key') as FeelValue;
        if (!str(key) || out.has(key)) return bad(ctx, 'context');
        out.set(key, e.entries.get('value') as FeelValue);
      }
      return { kind: 'context', entries: out };
    },
  });
  def(
    'context put',
    {
      params: ['context', 'key', 'value'],
      types: { key: { kind: 'string' } },
      impl: ([c, k, v], ctx) => {
        if (!isContext(c) || !str(k)) return bad(ctx, 'context put');
        return put(c, [k], v);
      },
    },
    {
      params: ['context', 'keys', 'value'],
      types: { keys: { kind: 'list', item: { kind: 'string' } } },
      impl: ([c, ks, v], ctx) => {
        if (!isContext(c) || !isList(ks) || ks.items.length === 0 || !ks.items.every(str)) return bad(ctx, 'context put');
        return put(c, ks.items as string[], v) ?? bad(ctx, 'context put');
      },
    },
  );
  def('context merge', {
    params: ['contexts'],
    impl: ([l], ctx) => {
      if (!isList(l)) return bad(ctx, 'context merge');
      const out = new Map<string, FeelValue>();
      for (const c of l.items) {
        if (!isContext(c)) return bad(ctx, 'context merge');
        for (const [k, v] of c.entries) out.set(k, v);
      }
      return { kind: 'context', entries: out };
    },
  });
}

function put(c: FeelContext, keys: string[], value: FeelValue): FeelValue {
  const [head, ...rest] = keys;
  let next = value;
  if (rest.length > 0) {
    const inner = c.entries.get(head);
    if (!isContext(inner ?? null)) return null;
    next = put(inner as FeelContext, rest, value);
    if (next === null) return null;
  }
  const out = new Map(c.entries);
  out.set(head, next);
  return { kind: 'context', entries: out };
}

export type { FeelList };
