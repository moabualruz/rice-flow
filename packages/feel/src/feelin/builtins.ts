import {
  isArray,
  equals,
  compare,
  isString,
  isNumber,
  isContext,
  getType,
  isDate,
  isTime,
  isDateTime,
  isDuration,
  isNil
} from './types.js';

import {
  createRange,
  isRange,
  relations,
  FeelRange
} from './range.js';

import {
  FeelFunction,
  InvocationFailure,
  invalidArguments,
  isFunction,
  parameterMismatch
} from './function.js';

import {
  getFromContext,
  has
} from './utils.js';

import {
  duration,
  parseDate,
  parseTime,
  parseDateTime,
  now,
  today,
  dateFrom,
  timeFrom,
  dateOf,
  timeOf,
  timeOfDate,
  combine,
  dateToDateTime,
  yearsAndMonthsDuration,
  absDuration,
  durationNs,
  FeelDate
} from './temporal.js';

// rice-flow: decimal128 numbers, typed parameters and the calendar
import { Decimal, type Dec, type Rounding, dec, int, num } from '../number.js';

import { conformsWithConversion, type TypeEnvironment } from './conformance.js';

import type { FeelType } from '../types.js';

import * as C from '../calendar.js';

/**
 * rice-flow: the built-ins follow DMN 1.5 10.3.4 with decimal128 numbers.
 * Each is a {@link BuiltinFunction}: one or more signatures with the
 * parameter names the specification gives (so named invocation works),
 * optional parameters, and parameter types that drive the implicit
 * conversions. Invalid arguments are an {@link InvocationFailure}, which
 * the interpreter reports as a warning and evaluates to null.
 */


const names = [

  // 10.3.4.1 Conversion functions
  'date and time',
  'time',
  'date',
  'number',
  'string',
  'duration',
  'years and months duration',

  // 10.3.4.2 Boolean function
  'not',

  // 10.3.4.3 String functions
  'substring',
  'string length',
  'upper case',
  'lower case',
  'substring before',
  'substring after',
  'replace',
  'contains',
  'matches',
  'starts with',
  'ends with',
  'split',
  'string join',

  // 10.3.4.4 List functions
  'list contains',
  'list replace',
  'count',
  'min',
  'max',
  'sum',
  'mean',
  'all',
  'any',
  'sublist',
  'append',
  'concatenate',
  'insert before',
  'remove',
  'reverse',
  'index of',
  'union',
  'distinct values',
  'flatten',
  'product',
  'median',
  'stddev',
  'mode',

  // 10.3.4.5 Numeric functions
  'decimal',
  'floor',
  'ceiling',
  'round up',
  'round down',
  'round half up',
  'round half down',
  'abs',
  'modulo',
  'sqrt',
  'log',
  'exp',
  'odd',
  'even',

  // 10.3.4.6 Date and time functions
  'is',

  // 10.3.4.7 Range Functions
  'before',
  'after',
  'meets',
  'met by',
  'overlaps',
  'overlaps before',
  'overlaps after',
  'finishes',
  'finished by',
  'includes',
  'during',
  'starts',
  'started by',
  'coincides',
  'range',

  // 10.3.4.8 Temporal built-in functions
  'day of year',
  'day of week',
  'month of year',
  'week of year',

  // 10.3.4.9 Sort
  'sort',

  // 10.3.4.10 Context function
  'get value',
  'get entries',
  'context',
  'context merge',
  'context put'
];


// signatures ////////////////////////////////////////////////////////

const ANY: FeelType = { kind: 'any' };
const LIST: FeelType = { kind: 'list', item: ANY };
const RANGE: FeelType = { kind: 'range', item: ANY };
const CONTEXT: FeelType = { kind: 'context', fields: [] };

/** Parameter types implied by the specification's parameter names. */
const DEFAULT_TYPES: Record<string, FeelType> = {
  list: LIST,
  entries: LIST,
  contexts: LIST,
  context: CONTEXT,
  m: CONTEXT,
  string: { kind: 'string' }
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Impl = (args: any[], types?: TypeEnvironment) => any;

type Sig = {
  params: string[],
  types?: Record<string, FeelType>,
  variadic?: boolean,
  impl: Impl
};

type Param = { name: string, optional: boolean, type?: FeelType };

/**
 * A built-in function with one or more signatures; the first signature
 * that binds and converts the arguments wins.
 */
export class BuiltinFunction extends FeelFunction {

  readonly signatures: { params: Param[], variadic: boolean, impl: Impl }[];

  constructor(readonly name: string, sigs: Sig[]) {

    const signatures = sigs.map(sig => ({
      variadic: sig.variadic ?? false,
      impl: sig.impl,
      params: sig.params.map(p => {
        const optional = p.endsWith('?');
        const name = optional ? p.slice(0, -1) : p;
        const type = sig.types?.[name] ?? (sig.variadic ? undefined : DEFAULT_TYPES[name]);

        return { name, optional, ...(type ? { type } : {}) };
      })
    }));

    super(() => null, signatures[0].params.map(p => p.name));

    this.signatures = signatures;
    Object.defineProperty(this, 'signatures', { enumerable: false });
  }

  invoke(contextOrArgs, types?: TypeEnvironment) {

    let failure: InvocationFailure | null = null;

    for (const sig of this.signatures) {

      const bound = bind(sig, contextOrArgs);

      if (bound === undefined) {
        continue;
      }

      const converted = [];
      let ok = true;

      for (let i = 0; i < bound.length; i++) {
        const type = sig.params[Math.min(i, sig.params.length - 1)]?.type;

        if (type === undefined || type.kind === 'any' || isNil(bound[i])) {
          converted.push(bound[i]);
          continue;
        }

        const c = conformsWithConversion(bound[i], type, types);

        if (c === undefined) {
          ok = false;
          break;
        }

        converted.push(c.value);
      }

      if (!ok) {
        failure = bad(this.name);
        continue;
      }

      return sig.impl(converted, types);
    }

    return failure ?? parameterMismatch(this, contextOrArgs);
  }
}

function bind(sig: { params: Param[], variadic: boolean }, contextOrArgs) : unknown[] | undefined {

  const params = sig.params;
  const required = params.filter(p => !p.optional).length;

  if (isArray(contextOrArgs)) {
    const args = contextOrArgs;

    if (sig.variadic) {
      return args.length >= required ? [ ...args ] : undefined;
    }

    if (args.length < required || args.length > params.length) {
      return undefined;
    }

    return [ ...args ];
  }

  const named = contextOrArgs ?? {};
  const keys = Object.keys(named);

  if (keys.some(k => !params.some(p => p.name === k))) {
    return undefined;
  }

  const out = [];
  let last = -1;

  for (let i = 0; i < params.length; i++) {
    const p = params[i];

    if (has(named, p.name)) {
      out[i] = named[p.name];
      last = i;
    } else if (!p.optional) {
      out[i] = null;
      last = Math.max(last, i);
    }
  }

  for (let i = 0; i <= last; i++) {
    if (out[i] === undefined) {
      return undefined;
    }
  }

  return out.slice(0, last + 1);
}

function def(name: string, ...sigs: Sig[]) : BuiltinFunction {
  return new BuiltinFunction(name, sigs);
}


// helpers ///////////////////////////////////////////////////////////

const str = (v): v is string => isString(v);
const n = (v) => dec(v);
const whole = (v) => dec(v).trunc().toNumber();
const isInteger = (v) => isNumber(v) && dec(v).isInteger();
const codePoints = (s: string) => Array.from(s);

function bad(name: string) : InvocationFailure {
  return invalidArguments(`invalid arguments for ${name}`);
}

/** Varargs or a single list argument, as `min`, `max`, `sum` and friends accept. */
function items(args: unknown[]) : unknown[] | undefined {

  if (args.length === 1 && isArray(args[0])) {
    return args[0] as unknown[];
  }

  if (args.length === 1 && args[0] === null) {
    return undefined;
  }

  return args;
}

function numeric(values: unknown[] | undefined) : Dec[] | undefined {

  if (values === undefined) {
    return undefined;
  }

  const out: Dec[] = [];

  for (const v of values) {
    if (!isNumber(v)) {
      return undefined;
    }

    out.push(dec(v));
  }

  return out;
}

function sortValues(values: unknown[]) : unknown[] | undefined {

  let failed = false;

  const out = [ ...values ].sort((a, b) => {
    const c = compare(a, b);

    if (c === undefined) {
      failed = true;
    }

    return c ?? 0;
  });

  return failed ? undefined : out;
}

function distinct(values: unknown[]) : unknown[] {

  const out = [];

  for (const item of values) {
    if (!out.some(x => equals(x, item) === true)) {
      out.push(item);
    }
  }

  return out;
}

function position(list: unknown[], p) : number | undefined {

  const pos = whole(p);

  if (pos === 0 || Math.abs(pos) > list.length) {
    return undefined;
  }

  return pos > 0 ? pos - 1 : list.length + pos;
}

function extreme(name: string, sign: number) : Sig {
  return {
    params: [ 'list' ],
    variadic: true,
    impl: (args) => {
      const values = items(args);

      if (values === undefined) {
        return bad(name);
      }

      if (values.length === 0) {
        return null;
      }

      let best = values[0];

      for (const v of values) {
        const c = compare(v, best);

        if (c === undefined) {
          return bad(name);
        }

        if (c * sign > 0) {
          best = v;
        }
      }

      return best;
    }
  };
}

function scaled(name: string, rounding: Rounding, scaleOptional: boolean) : Sig {
  return {
    params: [ 'n', scaleOptional ? 'scale?' : 'scale' ],
    impl: ([ v, s ]) => {

      if (!isNumber(v) || s === null) {
        return bad(name);
      }

      let scale = 0;

      if (s !== undefined) {
        if (!isNumber(s)) {
          return bad(name);
        }

        scale = whole(s);

        if (scale < -6111 || scale > 6176) {
          return bad(name);
        }
      }

      const d = n(v);

      if (scale >= 0) {
        return num(d.toDecimalPlaces(scale, rounding));
      }

      const factor = new Decimal(10).pow(-scale);

      return num(d.div(factor).toDecimalPlaces(0, rounding).times(factor));
    }
  };
}

function asDateTime(v) {
  if (isDateTime(v)) {
    return v;
  }

  if (isDate(v)) {
    return dateToDateTime(v, false);
  }

  return undefined;
}

const dateLike = (v) => isDate(v) || isDateTime(v);

const WEEKDAY_NAMES = [
  'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'
];

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

const DURATION_START_PATTERN = /^-?P/;

const TIME_START_PATTERN = /^\d{2}:\d{2}:\d{2}/;

const DATE_TIME_PATTERN = /^-?\d{4,}-\d{2}-\d{2}T/;

function rangeRelation(name: string, sigs: { params: [ string, string ], kinds: [ 'range' | 'point', 'range' | 'point' ], test: (a, b) => boolean | null }[]) : Sig[] {
  return sigs.map(s => ({
    params: s.params,
    types: Object.fromEntries(s.params.map((p, i) => [ p, s.kinds[i] === 'range' ? RANGE : ANY ])),
    impl: ([ a, b ]) => {

      if (isNil(a) || isNil(b)) {
        return bad(name);
      }

      if ((s.kinds[0] === 'point' && isRange(a)) || (s.kinds[1] === 'point' && isRange(b))) {
        return bad(name);
      }

      const r = s.test(a, b);

      return r === null ? bad(name) : r;
    }
  }));
}


// 10.3.4 Built-in functions

const builtins = {

  // 10.3.4.1 Conversion functions

  'number': def('number', {
    params: [ 'from', 'grouping separator?', 'decimal separator?' ],
    impl: ([ from, group, decimal ]) => {
      if (!str(from)) {
        return bad('number');
      }

      const g = group ?? null;
      const d = decimal ?? null;

      if ((g !== null && (!str(g) || ![ ' ', ',', '.' ].includes(g))) || (d !== null && (!str(d) || ![ '.', ',' ].includes(d))) || (g !== null && g === d)) {
        return bad('number');
      }

      let text = from;

      if (g !== null) {
        text = text.split(g).join('');
      }

      if (d !== null && d !== '.') {
        if (text.includes('.')) {
          return bad('number');
        }

        text = text.replace(d, '.');
      }

      if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(text)) {
        return bad('number');
      }

      return num(new Decimal(text));
    }
  }),

  'string': def('string', {
    params: [ 'from' ],
    impl: ([ from ]) => from === null ? null : toString(from)
  }),

  // date(from) => date string
  // date(from) => date and time
  // date(year, month, day)
  'date': def('date', {
    params: [ 'from' ],
    impl: ([ v ]) => {
      if (str(v)) {
        return parseDate(v) ?? bad('date');
      }

      if (isDate(v)) {
        return v;
      }

      if (isDateTime(v)) {
        return dateOf(v);
      }

      return bad('date');
    }
  }, {
    params: [ 'year', 'month', 'day' ],
    impl: ([ y, m, d ]) => {
      if (![ y, m, d ].every(isInteger)) {
        return bad('date');
      }

      return dateFrom(n(y).toNumber(), n(m).toNumber(), n(d).toNumber()) ?? bad('date');
    }
  }),

  // date and time(from) => date time string
  // date and time(date, time)
  'date and time': def('date and time', {
    params: [ 'from' ],
    impl: ([ v ]) => {
      if (str(v)) {
        return parseDateTime(v) ?? bad('date and time');
      }

      if (isDateTime(v)) {
        return v;
      }

      if (isDate(v)) {
        return dateToDateTime(v, false);
      }

      return bad('date and time');
    }
  }, {
    params: [ 'date', 'time' ],
    impl: ([ d, t ]) => dateLike(d) && isTime(t) ? combine(d, t) ?? bad('date and time') : bad('date and time')
  }),

  // time(from) => time string
  // time(from) => time, date and time
  // time(hour, minute, second, offset?) => ...
  'time': def('time', {
    params: [ 'from' ],
    impl: ([ v ]) => {
      if (str(v)) {
        return parseTime(v) ?? bad('time');
      }

      if (isTime(v)) {
        return v;
      }

      if (isDateTime(v)) {
        return timeOf(v);
      }

      // a date converts to its midnight (UTC) time
      if (isDate(v)) {
        return timeOfDate(v);
      }

      return bad('time');
    }
  }, {
    params: [ 'hour', 'minute', 'second', 'offset?' ],
    impl: ([ h, m, s, offset ]) => {
      if (!isInteger(h) || !isInteger(m) || !isNumber(s) || (!isNil(offset) && !isDuration(offset))) {
        return bad('time');
      }

      return timeFrom(n(h).toNumber(), n(m).toNumber(), s, offset ?? null) ?? bad('time');
    }
  }),

  'duration': def('duration', {
    params: [ 'from' ],
    impl: ([ from ]) => str(from) ? duration(from) ?? bad('duration') : bad('duration')
  }),

  'years and months duration': def('years and months duration', {
    params: [ 'from', 'to' ],
    impl: ([ from, to ]) => {
      const a = asDateTime(from);
      const b = asDateTime(to);

      return a && b ? yearsAndMonthsDuration(a, b) ?? bad('years and months duration') : bad('years and months duration');
    }
  }),

  '@': def('@', {
    params: [ 'string' ],
    impl: ([ string ]) => {

      if (!str(string)) {
        return bad('@');
      }

      let t;

      if (DURATION_START_PATTERN.test(string)) {
        t = duration(string);
      } else if (TIME_START_PATTERN.test(string)) {
        t = parseTime(string);
      } else if (DATE_TIME_PATTERN.test(string)) {
        t = parseDateTime(string);
      } else {
        t = parseDate(string);
      }

      return t ?? invalidArguments('@"{string}" is not a valid temporal literal', { string });
    }
  }),

  'now': def('now', {
    params: [],
    impl: () => now() ?? invalidArguments('now() has no clock')
  }),

  'today': def('today', {
    params: [],
    impl: () => today() ?? invalidArguments('today() has no clock')
  }),

  // 10.3.4.2 Boolean function
  'not': def('not', {
    params: [ 'negand' ],
    impl: ([ v ]) => typeof v === 'boolean' ? !v : (v === null ? null : bad('not'))
  }),

  // 10.3.4.3 String functions
  'substring': def('substring', {
    params: [ 'string', 'start position', 'length?' ],
    impl: ([ s, start, length ]) => {

      if (!str(s) || !isNumber(start) || (!isNil(length) && !isNumber(length))) {
        return bad('substring');
      }

      const cps = codePoints(s);

      let from = whole(start);

      if (from === 0) {
        return bad('substring');
      }

      from = Math.max(0, from > 0 ? from - 1 : cps.length + from);

      if (isNil(length)) {
        return cps.slice(from).join('');
      }

      const len = whole(length);

      return len < 0 ? bad('substring') : cps.slice(from, from + len).join('');
    }
  }),

  'string length': def('string length', {
    params: [ 'string' ],
    impl: ([ s ]) => str(s) ? int(codePoints(s).length) : bad('string length')
  }),

  'upper case': def('upper case', {
    params: [ 'string' ],
    impl: ([ s ]) => str(s) ? s.toUpperCase() : bad('upper case')
  }),

  'lower case': def('lower case', {
    params: [ 'string' ],
    impl: ([ s ]) => str(s) ? s.toLowerCase() : bad('lower case')
  }),

  'substring before': def('substring before', {
    params: [ 'string', 'match' ],
    impl: ([ s, m ]) => {
      if (!str(s) || !str(m)) {
        return bad('substring before');
      }

      const index = s.indexOf(m);

      return index === -1 ? '' : s.substring(0, index);
    }
  }),

  'substring after': def('substring after', {
    params: [ 'string', 'match' ],
    impl: ([ s, m ]) => {
      if (!str(s) || !str(m)) {
        return bad('substring after');
      }

      const index = s.indexOf(m);

      return index === -1 ? '' : s.substring(index + m.length);
    }
  }),

  'replace': def('replace', {
    params: [ 'input', 'pattern', 'replacement', 'flags?' ],
    impl: ([ input, pattern, replacement, flags ]) => {

      if (!str(input) || !str(pattern) || !str(replacement) || (!isNil(flags) && !str(flags))) {
        return bad('replace');
      }

      const f = flags ?? null;
      const regexp = createRegexp(pattern, f, true);

      if (!regexp || regexp.test('')) {
        return invalidArguments('replace(input, pattern, replacement) expects a valid pattern, got {pattern}', { pattern });
      }

      regexp.lastIndex = 0;

      const r = f?.includes('q') ? replacement.replace(/\$/g, '$$$$') : xpathReplacement(replacement);

      return r === undefined ? bad('replace') : input.replace(regexp, r);
    }
  }),

  'contains': def('contains', {
    params: [ 'string', 'match' ],
    impl: ([ s, m ]) => str(s) && str(m) ? s.includes(m) : bad('contains')
  }),

  'matches': def('matches', {
    params: [ 'input', 'pattern', 'flags?' ],
    impl: ([ input, pattern, flags ]) => {

      if (!str(input) || !str(pattern) || (!isNil(flags) && !str(flags))) {
        return bad('matches');
      }

      const regexp = createRegexp(pattern, flags ?? null, false);

      if (!regexp) {
        return invalidArguments('matches(input, pattern) expects a valid pattern, got {pattern}', { pattern });
      }

      return regexp.test(input);
    }
  }),

  'starts with': def('starts with', {
    params: [ 'string', 'match' ],
    impl: ([ s, m ]) => str(s) && str(m) ? s.startsWith(m) : bad('starts with')
  }),

  'ends with': def('ends with', {
    params: [ 'string', 'match' ],
    impl: ([ s, m ]) => str(s) && str(m) ? s.endsWith(m) : bad('ends with')
  }),

  'split': def('split', {
    params: [ 'string', 'delimiter' ],
    impl: ([ s, delimiter ]) => {

      if (!str(s) || !str(delimiter)) {
        return bad('split');
      }

      const regexp = createRegexp(delimiter, null, true);

      if (!regexp || regexp.test('')) {
        return invalidArguments('split(string, delimiter) expects a valid pattern, got {delimiter}', { delimiter });
      }

      regexp.lastIndex = 0;

      const out = [];

      let last = 0;

      for (const m of s.matchAll(regexp)) {
        out.push(s.slice(last, m.index));
        last = m.index + m[0].length;
      }

      out.push(s.slice(last));

      return out;
    }
  }),

  'string join': def('string join', {
    params: [ 'list', 'delimiter?' ],
    impl: ([ list, delimiter ]) => {

      if (!isArray(list) || (!isNil(delimiter) && !str(delimiter))) {
        return bad('string join');
      }

      const invalidItem = list.find(e => !isString(e) && e !== null);

      if (invalidItem !== undefined) {
        return invalidArguments('string join(list) expects a list of strings, got {item}', { item: invalidItem });
      }

      return list.filter(l => l !== null).join(delimiter ?? '');
    }
  }),

  // 10.3.4.4 List functions

  'list contains': def('list contains', {
    params: [ 'list', 'element' ],
    impl: ([ list, element ]) => isArray(list) ? list.some(el => equals(el, element) === true) : bad('list contains')
  }),

  // list replace(list, position, newItem)
  // list replace(list, match, newItem)
  'list replace': def('list replace', {
    params: [ 'list', 'position', 'newItem' ],
    types: { list: LIST, position: { kind: 'number' } },
    impl: ([ list, p, item ]) => {
      const at = isArray(list) && isNumber(p) ? position(list, p) : undefined;

      if (at === undefined) {
        return bad('list replace');
      }

      const out = [ ...list ];

      out[at] = item;

      return out;
    }
  }, {
    params: [ 'list', 'match', 'newItem' ],
    types: { list: LIST, match: { kind: 'function', result: ANY } },
    impl: ([ list, match, item ], types) => {

      if (!isArray(list) || !isFunction(match)) {
        return bad('list replace');
      }

      const out = [];

      for (const x of list) {
        const r = match.invoke([ x, item ], types);

        if (typeof r !== 'boolean') {
          return bad('list replace');
        }

        out.push(r ? item : x);
      }

      return out;
    }
  }),

  'count': def('count', {
    params: [ 'list' ],
    variadic: true,
    impl: (args) => {
      const values = items(args);

      return values === undefined ? bad('count') : int(values.length);
    }
  }),

  'min': def('min', extreme('min', -1)),

  'max': def('max', extreme('max', 1)),

  'sum': def('sum', {
    params: [ 'list' ],
    variadic: true,
    impl: (args) => {
      const values = numeric(items(args));

      if (values === undefined) {
        return bad('sum');
      }

      return values.length === 0 ? null : num(values.reduce((a, b) => a.plus(b), new Decimal(0)));
    }
  }),

  'mean': def('mean', {
    params: [ 'list' ],
    variadic: true,
    impl: (args) => {
      const values = numeric(items(args));

      if (values === undefined) {
        return bad('mean');
      }

      return values.length === 0 ? null : num(values.reduce((a, b) => a.plus(b), new Decimal(0)).div(values.length));
    }
  }),

  'all': def('all', {
    params: [ 'list' ],
    variadic: true,
    impl: (args) => {
      const values = items(args);

      if (values === undefined) {
        return bad('all');
      }

      let unknown = false;
      let result = true;

      for (const v of values) {
        if (v !== null && typeof v !== 'boolean') {
          return bad('all');
        }

        if (v === false) {
          result = false;
        }

        if (v === null) {
          unknown = true;
        }
      }

      return result === false ? false : (unknown ? null : true);
    }
  }),

  'any': def('any', {
    params: [ 'list' ],
    variadic: true,
    impl: (args) => {
      const values = items(args);

      if (values === undefined) {
        return bad('any');
      }

      let unknown = false;
      let result = false;

      for (const v of values) {
        if (v !== null && typeof v !== 'boolean') {
          return bad('any');
        }

        if (v === true) {
          result = true;
        }

        if (v === null) {
          unknown = true;
        }
      }

      return result === true ? true : (unknown ? null : false);
    }
  }),

  'sublist': def('sublist', {
    params: [ 'list', 'start position', 'length?' ],
    impl: ([ list, start, length ]) => {

      if (!isArray(list) || !isNumber(start) || (!isNil(length) && !isNumber(length))) {
        return bad('sublist');
      }

      const from = position(list, start);

      if (from === undefined) {
        return bad('sublist');
      }

      if (isNil(length)) {
        return list.slice(from);
      }

      const len = whole(length);

      return len < 0 || from + len > list.length ? bad('sublist') : list.slice(from, from + len);
    }
  }),

  'append': def('append', {
    params: [ 'list', 'item' ],
    variadic: true,
    impl: ([ list, ...rest ]) => isArray(list) ? [ ...list, ...rest ] : bad('append')
  }),

  'concatenate': def('concatenate', {
    params: [ 'list' ],
    variadic: true,
    impl: (args) => {
      const out = [];

      for (const a of args) {
        if (!isArray(a)) {
          return bad('concatenate');
        }

        out.push(...a);
      }

      return out;
    }
  }),

  'insert before': def('insert before', {
    params: [ 'list', 'position', 'newItem' ],
    impl: ([ list, p, item ]) => {
      const at = isArray(list) && isNumber(p) ? position(list, p) : undefined;

      return at === undefined ? bad('insert before') : [ ...list.slice(0, at), item, ...list.slice(at) ];
    }
  }),

  'remove': def('remove', {
    params: [ 'list', 'position' ],
    impl: ([ list, p ]) => {
      const at = isArray(list) && isNumber(p) ? position(list, p) : undefined;

      return at === undefined ? bad('remove') : [ ...list.slice(0, at), ...list.slice(at + 1) ];
    }
  }),

  'reverse': def('reverse', {
    params: [ 'list' ],
    impl: ([ list ]) => isArray(list) ? list.slice().reverse() : bad('reverse')
  }),

  'index of': def('index of', {
    params: [ 'list', 'match' ],
    impl: ([ list, match ]) => {

      if (!isArray(list)) {
        return bad('index of');
      }

      const out = [];

      list.forEach((element, index) => {
        if (equals(element, match) === true) {
          out.push(int(index + 1));
        }
      });

      return out;
    }
  }),

  'union': def('union', {
    params: [ 'list' ],
    variadic: true,
    impl: (args) => args.every(isArray) ? distinct(args.flat(1)) : bad('union')
  }),

  'distinct values': def('distinct values', {
    params: [ 'list' ],
    impl: ([ list ]) => isArray(list) ? distinct(list) : bad('distinct values')
  }),

  'flatten': def('flatten', {
    params: [ 'list' ],
    impl: ([ list ]) => isArray(list) ? flatten(list) : bad('flatten')
  }),

  'product': def('product', {
    params: [ 'list' ],
    variadic: true,
    impl: (args) => {
      const values = numeric(items(args));

      return values === undefined || values.length === 0 ? bad('product') : num(values.reduce((a, b) => a.times(b), new Decimal(1)));
    }
  }),

  'median': def('median', {
    params: [ 'list' ],
    variadic: true,
    impl: (args) => {
      const values = numeric(items(args));

      if (values === undefined) {
        return bad('median');
      }

      if (values.length === 0) {
        return null;
      }

      const sorted = [ ...values ].sort((a, b) => a.cmp(b));
      const mid = Math.floor(sorted.length / 2);

      return num(sorted.length % 2 === 1 ? sorted[mid] : sorted[mid - 1].plus(sorted[mid]).div(2));
    }
  }),

  'stddev': def('stddev', {
    params: [ 'list' ],
    variadic: true,
    impl: (args) => {
      const values = numeric(items(args));

      if (values === undefined || values.length < 2) {
        return bad('stddev');
      }

      const mean = values.reduce((a, b) => a.plus(b), new Decimal(0)).div(values.length);
      const variance = values.reduce((a, b) => a.plus(b.minus(mean).pow(2)), new Decimal(0)).div(values.length - 1);

      return num(variance.sqrt());
    }
  }),

  'mode': def('mode', {
    params: [ 'list' ],
    variadic: true,
    impl: (args) => {
      const values = items(args);

      if (values === undefined) {
        return bad('mode');
      }

      const groups: { v: unknown, c: number }[] = [];

      for (const v of values) {
        if (!isNumber(v)) {
          return bad('mode');
        }

        const g = groups.find(x => equals(x.v, v) === true);

        if (g) {
          g.c++;
        } else {
          groups.push({ v, c: 1 });
        }
      }

      const max = Math.max(0, ...groups.map(g => g.c));

      return sortValues(groups.filter(g => g.c === max).map(g => g.v)) ?? [];
    }
  }),


  // 10.3.4.5 Numeric functions
  'decimal': def('decimal', scaled('decimal', Decimal.ROUND_HALF_EVEN, false)),

  'floor': def('floor', scaled('floor', Decimal.ROUND_FLOOR, true)),

  'ceiling': def('ceiling', scaled('ceiling', Decimal.ROUND_CEIL, true)),

  'abs': def('abs', {
    params: [ 'n' ],
    impl: ([ v ]) => isNumber(v) ? num(n(v).abs()) : isDuration(v) ? absDuration(v) : bad('abs')
  }),

  'round up': def('round up', scaled('round up', Decimal.ROUND_UP, false)),

  'round down': def('round down', scaled('round down', Decimal.ROUND_DOWN, false)),

  'round half up': def('round half up', scaled('round half up', Decimal.ROUND_HALF_UP, false)),

  'round half down': def('round half down', scaled('round half down', Decimal.ROUND_HALF_DOWN, false)),

  'modulo': def('modulo', {
    params: [ 'dividend', 'divisor' ],
    impl: ([ a, b ]) => {

      if (!isNumber(a) || !isNumber(b) || n(b).isZero()) {
        return invalidArguments('modulo(dividend, divisor) does not accept {divisor} as a divisor', { divisor: b });
      }

      const x = n(a);
      const y = n(b);

      return num(x.minus(y.times(x.div(y).floor())));
    }
  }),

  'sqrt': def('sqrt', {
    params: [ 'number' ],
    impl: ([ v ]) => isNumber(v) && !n(v).isNeg() ? num(n(v).sqrt()) : bad('sqrt')
  }),

  'log': def('log', {
    params: [ 'number' ],
    impl: ([ v ]) => isNumber(v) && n(v).gt(0) ? num(n(v).ln()) : bad('log')
  }),

  'exp': def('exp', {
    params: [ 'number' ],
    impl: ([ v ]) => isNumber(v) ? num(n(v).exp()) : bad('exp')
  }),

  'odd': def('odd', {
    params: [ 'number' ],
    impl: ([ v ]) => isInteger(v) ? n(v).mod(2).abs().eq(1) : bad('odd')
  }),

  'even': def('even', {
    params: [ 'number' ],
    impl: ([ v ]) => isInteger(v) ? n(v).mod(2).isZero() : bad('even')
  }),


  // 10.3.4.6 Date and time functions

  'is': def('is', {
    params: [ 'value1', 'value2' ],
    impl: ([ a, b ]) => equals(a, b, true) === true
  }),

  // 10.3.4.7 Range Functions

  'before': def('before', ...rangeRelation('before', [
    { params: [ 'range1', 'range2' ], kinds: [ 'range', 'range' ], test: relations.before },
    { params: [ 'range', 'point' ], kinds: [ 'range', 'point' ], test: relations.before },
    { params: [ 'point', 'range' ], kinds: [ 'point', 'range' ], test: relations.before },
    { params: [ 'point1', 'point2' ], kinds: [ 'point', 'point' ], test: relations.before }
  ])),

  'after': def('after', ...rangeRelation('after', [
    { params: [ 'range1', 'range2' ], kinds: [ 'range', 'range' ], test: relations.after },
    { params: [ 'range', 'point' ], kinds: [ 'range', 'point' ], test: relations.after },
    { params: [ 'point', 'range' ], kinds: [ 'point', 'range' ], test: relations.after },
    { params: [ 'point1', 'point2' ], kinds: [ 'point', 'point' ], test: relations.after }
  ])),

  'meets': def('meets', ...rangeRelation('meets', [
    { params: [ 'range1', 'range2' ], kinds: [ 'range', 'range' ], test: relations.meets }
  ])),

  'met by': def('met by', ...rangeRelation('met by', [
    { params: [ 'range1', 'range2' ], kinds: [ 'range', 'range' ], test: relations.metBy }
  ])),

  'overlaps': def('overlaps', ...rangeRelation('overlaps', [
    { params: [ 'range1', 'range2' ], kinds: [ 'range', 'range' ], test: relations.overlaps }
  ])),

  'overlaps before': def('overlaps before', ...rangeRelation('overlaps before', [
    { params: [ 'range1', 'range2' ], kinds: [ 'range', 'range' ], test: relations.overlapsBefore }
  ])),

  'overlaps after': def('overlaps after', ...rangeRelation('overlaps after', [
    { params: [ 'range1', 'range2' ], kinds: [ 'range', 'range' ], test: relations.overlapsAfter }
  ])),

  'finishes': def('finishes', ...rangeRelation('finishes', [
    { params: [ 'range1', 'range2' ], kinds: [ 'range', 'range' ], test: relations.finishes },
    { params: [ 'point', 'range' ], kinds: [ 'point', 'range' ], test: relations.finishes }
  ])),

  'finished by': def('finished by', ...rangeRelation('finished by', [
    { params: [ 'range1', 'range2' ], kinds: [ 'range', 'range' ], test: relations.finishedBy },
    { params: [ 'range', 'point' ], kinds: [ 'range', 'point' ], test: relations.finishedBy }
  ])),

  'includes': def('includes', ...rangeRelation('includes', [
    { params: [ 'range1', 'range2' ], kinds: [ 'range', 'range' ], test: relations.includes },
    { params: [ 'range', 'point' ], kinds: [ 'range', 'point' ], test: relations.includes }
  ])),

  'during': def('during', ...rangeRelation('during', [
    { params: [ 'range1', 'range2' ], kinds: [ 'range', 'range' ], test: relations.during },
    { params: [ 'point', 'range' ], kinds: [ 'point', 'range' ], test: relations.during }
  ])),

  'starts': def('starts', ...rangeRelation('starts', [
    { params: [ 'range1', 'range2' ], kinds: [ 'range', 'range' ], test: relations.starts },
    { params: [ 'point', 'range' ], kinds: [ 'point', 'range' ], test: relations.starts }
  ])),

  'started by': def('started by', ...rangeRelation('started by', [
    { params: [ 'range1', 'range2' ], kinds: [ 'range', 'range' ], test: relations.startedBy },
    { params: [ 'range', 'point' ], kinds: [ 'range', 'point' ], test: relations.startedBy }
  ])),

  'coincides': def('coincides', ...rangeRelation('coincides', [
    { params: [ 'range1', 'range2' ], kinds: [ 'range', 'range' ], test: relations.coincides },
    { params: [ 'point1', 'point2' ], kinds: [ 'point', 'point' ], test: relations.coincides }
  ])),

  'range': def('range', {
    params: [ 'from' ],
    impl: ([ from ]) => str(from) ? parseRangeString(from) ?? bad('range') : bad('range')
  }),


  // 10.3.4.8 Temporal built-in functions

  'day of year': def('day of year', {
    params: [ 'date' ],
    impl: ([ d ]) => dateLike(d) ? int(C.dayOfYear(d.data)) : bad('day of year')
  }),

  'day of week': def('day of week', {
    params: [ 'date' ],
    impl: ([ d ]) => dateLike(d) ? WEEKDAY_NAMES[C.weekday(C.dateDays(d.data)) - 1] : bad('day of week')
  }),

  'month of year': def('month of year', {
    params: [ 'date' ],
    impl: ([ d ]) => dateLike(d) ? MONTH_NAMES[d.data.month - 1] : bad('month of year')
  }),

  'week of year': def('week of year', {
    params: [ 'date' ],
    impl: ([ d ]) => dateLike(d) ? int(C.isoWeek(d.data)) : bad('week of year')
  }),


  // 10.3.4.9 Sort

  'sort': def('sort', {
    params: [ 'list', 'precedes?' ],
    impl: ([ list, precedes ], types) => {

      if (!isArray(list)) {
        return bad('sort');
      }

      if (isNil(precedes)) {
        return sortValues(list) ?? bad('sort');
      }

      if (!isFunction(precedes)) {
        return bad('sort');
      }

      let failed = false;

      const out = mergeSort([ ...list ], (a, b) => {
        const r = precedes.invoke([ a, b ], types);

        if (typeof r !== 'boolean') {
          failed = true;
        }

        return r === true;
      });

      return failed ? bad('sort') : out;
    }
  }),


  // 10.3.4.10 Context function

  'get value': def('get value', {
    params: [ 'm', 'key' ],
    impl: ([ m, key ]) => {
      if (!isContext(m) || !str(key)) {
        return bad('get value');
      }

      return has(m, key) ? m[key] : null;
    }
  }),

  'get entries': def('get entries', {
    params: [ 'm' ],
    impl: ([ m ]) => isContext(m) ? Object.entries(m).map(([ key, value ]) => ({ key, value })) : bad('get entries')
  }),

  'context': def('context', {
    params: [ 'entries' ],
    impl: ([ entries ]) => {

      if (!isArray(entries)) {
        return bad('context');
      }

      const context = {};

      for (const entry of entries) {

        if (!isContext(entry) || !has(entry, 'key') || !has(entry, 'value')) {
          return invalidArguments('context(entries) expects each entry to have a key and value, got {entry}', { entry });
        }

        const key = entry.key;

        if (!str(key) || has(context, key)) {
          return invalidArguments('context(entries) expects unique string keys, got {key}', { key });
        }

        context[key] = entry.value;
      }

      return context;
    }
  }),

  'context merge': def('context merge', {
    params: [ 'contexts' ],
    impl: ([ contexts ]) => isArray(contexts) && contexts.every(isContext) ? Object.assign({}, ...contexts) : bad('context merge')
  }),

  'context put': def('context put', {
    params: [ 'context', 'key', 'value' ],
    types: { context: CONTEXT, key: { kind: 'string' } },
    impl: ([ context, key, value ]) => isContext(context) && str(key) ? contextPut(context, [ key ], value) ?? bad('context put') : bad('context put')
  }, {
    params: [ 'context', 'keys', 'value' ],
    types: { context: CONTEXT, keys: { kind: 'list', item: { kind: 'string' } } },
    impl: ([ context, keys, value ]) => isContext(context) && isArray(keys) && keys.length > 0 && keys.every(str)
      ? contextPut(context, keys, value) ?? bad('context put')
      : bad('context put')
  })

};

export {
  names,
  builtins
};

/**
 * @param {Object} context
 * @param {string[]} keys
 * @param {any} value
 */
function contextPut(context, keys, value) {
  const [ key, ...remainingKeys ] = keys;

  if (remainingKeys.length) {
    const inner = context[key];

    if (!isContext(inner)) {
      return null;
    }

    value = contextPut(inner, remainingKeys, value);

    if (value === null) {
      return null;
    }
  }

  return {
    ...context,
    [key]: value
  };
}

function flatten<T>(list: (T | T[])[]): T[] {

  const result: T[] = [];

  // explicit stack of [array, index] frames, deepest list on top
  const stack: [ (T | T[])[], number ][] = [ [ list, 0 ] ];

  while (stack.length) {
    const frame = stack[stack.length - 1];
    const [ items, index ] = frame;

    if (index >= items.length) {
      stack.pop();
      continue;
    }

    frame[1]++;

    const item = items[index];

    if (Array.isArray(item)) {
      stack.push([ item, 0 ]);
    } else if (item !== undefined) {
      result.push(item);
    }
  }

  return result;
}

/** A stable merge sort driven by a `precedes` predicate. */
function mergeSort<T>(xs: T[], precedes: (a: T, b: T) => boolean) : T[] {

  if (xs.length < 2) {
    return xs;
  }

  const mid = Math.floor(xs.length / 2);
  const a = mergeSort(xs.slice(0, mid), precedes);
  const b = mergeSort(xs.slice(mid), precedes);
  const out: T[] = [];

  let i = 0;
  let j = 0;

  while (i < a.length && j < b.length) {
    out.push(precedes(b[j], a[i]) ? b[j++] : a[i++]);
  }

  return out.concat(a.slice(i), b.slice(j));
}


// string conversion /////////////////////////////////////////////////

const NAME_PATTERN = /^[\p{L}_?][\p{L}\p{N}_?]*$/u;

function escapeStr(str) {
  return str.replace(/("|\\)/g, '\\$1');
}

/**
 * rice-flow: plain decimal notation for numbers within 34 digits of the
 * decimal point, scientific notation beyond.
 */
function numberText(value) : string {
  const d = dec(value);

  if (d.isZero()) {
    return '0';
  }

  return d.e >= -34 && d.e < 34 ? d.toFixed() : d.toString().replace('e', 'E');
}

export function toString(obj, wrap = false) {

  const type = getType(obj);

  if (type === 'nil') {
    return 'null';
  }

  if (type === 'string') {
    return wrap ? `"${ escapeStr(obj) }"` : obj;
  }

  if (type === 'boolean') {
    return String(obj);
  }

  if (type === 'number') {
    return numberText(obj);
  }

  if (type === 'list') {
    return '[' + obj.map(o => toString(o, true)).join(', ') + ']';
  }

  if (type === 'context') {
    return '{' + Object.entries(obj).map(([ key, value ]) => {
      return (NAME_PATTERN.test(key) ? key : toString(key, true)) + ': ' + toString(value, true);
    }).join(', ') + '}';
  }

  if (type === 'range') {
    const r = obj as FeelRange;

    if (r.operator) {
      return `${r.operator} ${toString(r.start, true)}`;
    }

    const bound = (v) => v === undefined ? '' : toString(v, true);

    return `${r['start included'] ? '[' : '('}${bound(r.start)}..${bound(r.end)}${r['end included'] ? ']' : ')'}`;
  }

  if (type === 'function') {
    return `function(${ obj.parameterNames.join(', ') })`;
  }

  return obj.toString();
}


// regular expressions ///////////////////////////////////////////////

/**
 * rice-flow: translates an XPath regular expression and its flags
 * (`s m i x q`) to a JavaScript RegExp; null when invalid. Handles
 * `\p{IsBlock}` and character class subtraction `[a-z-[aeiou]]`.
 */
function createRegexp(pattern: string, flags: string | null, allMatches: boolean) : RegExp | null {

  if (flags !== null && !/^[smixq]*$/.test(flags)) {
    return null;
  }

  const f = flags ?? '';

  let source = pattern;

  if (f.includes('q')) {
    source = source.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
  } else {
    if (f.includes('x')) {
      source = stripRegexWhitespace(source);
    }

    if (/\(\?[^:]|\\0/.test(source)) {
      return null;
    }

    source = translateBlocks(source);

    if (source === null) {
      return null;
    }
  }

  const subtraction = !f.includes('q') && /\[[^\]]*-\[/.test(source);

  if (subtraction) {
    source = source.replace(/\[([^\][]*)-\[([^\]]*)\]\]/g, (_m, base: string, minus: string) => `[[${base}]--[${minus}]]`);
  }

  let js = subtraction ? 'v' : 'u';

  for (const flag of [ 's', 'm', 'i' ]) {
    if (f.includes(flag)) {
      js += flag;
    }
  }

  if (allMatches) {
    js += 'g';
  }

  try {
    return new RegExp(source, js);
  } catch {
    return null;
  }
}

/** Unicode blocks XPath names with \p{IsBlock}; JavaScript has no block escapes, so they become ranges. */
const BLOCKS: Record<string, string> = {
  'BasicLatin': '\\u0000-\\u007F',
  'Latin-1Supplement': '\\u0080-\\u00FF',
  'LatinExtended-A': '\\u0100-\\u017F',
  'LatinExtended-B': '\\u0180-\\u024F',
  'Greek': '\\u0370-\\u03FF',
  'GreekandCoptic': '\\u0370-\\u03FF',
  'Cyrillic': '\\u0400-\\u04FF',
  'Hebrew': '\\u0590-\\u05FF',
  'Arabic': '\\u0600-\\u06FF',
  'CJKUnifiedIdeographs': '\\u4E00-\\u9FFF'
};

function translateBlocks(source: string) : string | null {
  let failed = false;

  const out = source.replace(/\\([pP])\{Is([A-Za-z0-9-]+)\}/g, (_m, p: string, name: string) => {
    const range = BLOCKS[name];

    if (range === undefined) {
      failed = true;

      return '';
    }

    return p === 'p' ? `[${range}]` : `[^${range}]`;
  });

  return failed ? null : out;
}

function stripRegexWhitespace(source: string) : string {
  let out = '';
  let inClass = false;

  for (const c of source) {
    if (c === '[') {
      inClass = true;
    }

    if (c === ']') {
      inClass = false;
    }

    if (!inClass && /\s/.test(c)) {
      continue;
    }

    out += c;
  }

  return out;
}

/** An XPath replacement string (`$1`, `\$`, `\\`) as a JavaScript replacement; undefined when invalid. */
function xpathReplacement(r: string) : string | undefined {
  let out = '';

  for (let i = 0; i < r.length; i++) {
    const c = r[i];

    if (c === '\\') {
      const next = r[i + 1];

      if (next !== '\\' && next !== '$') {
        return undefined;
      }

      out += next === '$' ? '$$' : '\\';
      i++;
    } else if (c === '$') {
      if (!/[0-9]/.test(r[i + 1] ?? '')) {
        return undefined;
      }

      if (r[i + 1] === '0') {
        out += '$&';
        i++;
      } else {
        out += '$';
      }
    } else {
      out += c;
    }
  }

  return out;
}


// range() ///////////////////////////////////////////////////////////

/**
 * rice-flow: parses the `range()` built-in's string, an interval whose
 * end points are literals (numbers, strings, temporal literals or null).
 */
function parseRangeString(text: string) : FeelRange | null {

  const literal = (t: string) => {
    const x = t.trim();

    if (x === '') {
      return undefined;
    }

    if (x === 'null') {
      return null;
    }

    if (/^-?(\d+(\.\d+)?|\.\d+)$/.test(x)) {
      return num(new Decimal(x));
    }

    const string = /^"((?:[^"\\]|\\.)*)"$/.exec(x);

    if (string) {
      return string[1].replace(/\\(.)/g, '$1');
    }

    const at = /^@"(.*)"$/.exec(x);
    const fn = /^(date and time|date|time|duration)\("(.*)"\)$/.exec(x);

    const body = at ? at[1] : fn ? fn[2] : undefined;

    if (body === undefined) {
      return undefined;
    }

    if (fn) {
      switch (fn[1]) {
      case 'date': return parseDate(body) ?? undefined;
      case 'time': return parseTime(body) ?? undefined;
      case 'date and time': return parseDateTime(body) ?? undefined;
      default: return duration(body) ?? undefined;
      }
    }

    const value = builtins['@'].invoke([ body ]);

    return value instanceof InvocationFailure ? undefined : value;
  };

  const m = /^([[(\]])(.*)\.\.(.*)([\])[])$/s.exec(text.trim());

  if (!m) {
    return null;
  }

  const a = literal(m[2]);
  const b = literal(m[3]);

  if (a === undefined || b === undefined || (a === null && b === null)) {
    return null;
  }

  try {
    if (a !== null && b !== null && compare(a, b) > 0) {
      return null;
    }

    return createRange(a, b, m[1] === '[', m[4] === ']');
  } catch {
    return null;
  }
}

export { getFromContext, FeelDate, durationNs };
