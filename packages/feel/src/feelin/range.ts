import { compare, getType } from './types.js';

import { Num, num, dec } from '../number.js';

/**
 * This module is the single place in the code base that deals with FEEL
 * <range> values.
 *
 * A {@link FeelRange} is pure data (its bounds and their inclusion) plus a
 * non-enumerable {@link FeelRange#valueType} that records the FEEL type of
 * its elements (e.g. `number`, `date`). All behavior - membership
 * ({@link FeelRange#includes}), iteration ({@link FeelRange#map}) and the
 * range relation functions ({@link before}, {@link meets},
 * {@link includes}) - is derived from that data through a single
 * comparator ({@link cmp}).
 *
 * rice-flow: an unbounded side is `undefined` and a `null` bound is a bound
 * whose value is null (`5 in (null..10]` is null, `5 in < 10` is true);
 * ranges built from the unary comparisons `= e` and `!= e` carry an
 * `operator`; the comparator is the decimal and temporal aware
 * {@link compare}; and the relation functions cover the whole of DMN 1.5
 * 10.3.4.9 including unbounded ranges.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type RangeValue = any;

export type FeelRangeProps = {
  'start included': boolean;
  'end included': boolean;
  start: RangeValue | null | undefined;
  end: RangeValue | null | undefined;
  valueType: string | null;
  operator?: '=' | '!=';
};

/**
 * A FEEL <range> (e.g. `[1..10]`, `(date("2020-01-01")..date("2020-12-31")]`).
 */
export class FeelRange {

  'start included': boolean;
  'end included': boolean;
  start: RangeValue | null | undefined;
  end: RangeValue | null | undefined;

  /**
   * @internal FEEL type of the range elements, `null` when unknown
   */
  valueType: string | null;

  /**
   * @internal set for the unary comparison values `= e` and `!= e`
   */
  operator?: '=' | '!=';

  constructor(props: FeelRangeProps) {
    Object.assign(this, props);

    Object.defineProperty(this, 'valueType', { enumerable: false });
    Object.defineProperty(this, 'operator', { enumerable: false });
  }

  /**
   * Whether the range includes the given point or range; null when not
   * comparable.
   */
  includes(value: RangeValue | null) : boolean | null {
    return rangeIncludes(this, value);
  }

  map<T>(fn: (val: RangeValue) => T) : T[] {
    return rangeMap(this, fn);
  }

  toString() : string {
    if (this.operator) {
      return `${this.operator} ${this.start}`;
    }

    const startBracket = this['start included'] ? '[' : '(';
    const endBracket = this['end included'] ? ']' : ')';

    return `${startBracket}${this.start ?? ''}..${this.end ?? ''}${endBracket}`;
  }
}

/**
 * Whether the value is a FEEL <range>.
 */
export function isRange(obj) : obj is FeelRange {
  return obj instanceof FeelRange;
}


// comparator ////////////////////////////////////////////////////////

class Incomparable extends Error {}

/**
 * Compare two same-typed, non-null range values. Returns `-1`, `0` or
 * `1`; throws {@link Incomparable} when they cannot be ordered.
 */
function cmp(a: RangeValue, b: RangeValue) : number {
  const c = a === null || b === null ? undefined : compare(a, b);

  if (c === undefined) {
    throw new Incomparable();
  }

  return c;
}

/** An end point with an infinity marker for an unbounded side. */
type End = { v: RangeValue, inf: number };

const lo = (r: FeelRange): End => ({ v: r.start, inf: r.start === undefined ? -1 : 0 });
const hi = (r: FeelRange): End => ({ v: r.end, inf: r.end === undefined ? 1 : 0 });
const pt = (v: RangeValue): End => ({ v, inf: 0 });

function cmpEnd(a: End, b: End) : number {
  if (a.inf !== 0 || b.inf !== 0) {
    return a.inf === b.inf ? 0 : (a.inf < b.inf ? -1 : 1);
  }

  return cmp(a.v, b.v);
}

const lt = (a: End, b: End) => cmpEnd(a, b) < 0;
const gt = (a: End, b: End) => cmpEnd(a, b) > 0;
const eq = (a: End, b: End) => cmpEnd(a, b) === 0;

/**
 * Evaluate a relation, mapping an incomparable operand to null.
 */
function guarded(test: () => boolean) : boolean | null {
  try {
    return test();
  } catch (error) {
    if (error instanceof Incomparable) {
      return null;
    }

    throw error;
  }
}


// membership ////////////////////////////////////////////////////////

function rangeIncludes(range: FeelRange, value: RangeValue | null) : boolean | null {

  if (range.operator) {
    const e = equalsValue(value, range.start);

    return range.operator === '=' ? e : (e === null ? null : !e);
  }

  if (value === null || value === undefined) {
    return null;
  }

  if (value instanceof FeelRange) {
    return guarded(() => includesRange(range, value));
  }

  return guarded(() => includesPoint(range, value));
}

let equalsValue: (a, b) => boolean | null = () => null;

/** @internal wired by the interpreter to FEEL equality (avoids an import cycle) */
export function setEquals(fn: (a, b) => boolean | null) {
  equalsValue = fn;
}

const includesPoint = (r: FeelRange, p: RangeValue) =>
  (lt(lo(r), pt(p)) && gt(hi(r), pt(p))) ||
  (eq(lo(r), pt(p)) && r['start included']) ||
  (eq(hi(r), pt(p)) && r['end included']);

const includesRange = (a: FeelRange, b: FeelRange) =>
  (lt(lo(a), lo(b)) || (eq(lo(a), lo(b)) && (a['start included'] || !b['start included']))) &&
  (gt(hi(a), hi(b)) || (eq(hi(a), hi(b)) && (a['end included'] || !b['end included'])));


// relations (used by built-in range functions) //////////////////////

const R = (v) => v as FeelRange;

/**
 * The DMN 1.5 range relations. Each takes points or ranges as the
 * built-in's signature allows and returns null when operands are not
 * comparable.
 */
export const relations = {
  before(a: RangeValue, b: RangeValue) : boolean | null {
    return guarded(() => {
      if (isRange(a) && isRange(b)) {
        return lt(hi(a), lo(b)) || ((!a['end included'] || !b['start included']) && eq(hi(a), lo(b)));
      }

      if (isRange(a)) {
        return lt(hi(a), pt(b)) || (eq(hi(a), pt(b)) && !a['end included']);
      }

      if (isRange(b)) {
        return lt(pt(a), lo(b)) || (eq(pt(a), lo(b)) && !b['start included']);
      }

      return lt(pt(a), pt(b));
    });
  },

  after(a: RangeValue, b: RangeValue) : boolean | null {
    return guarded(() => {
      if (isRange(a) && isRange(b)) {
        return gt(lo(a), hi(b)) || ((!a['start included'] || !b['end included']) && eq(lo(a), hi(b)));
      }

      if (isRange(a)) {
        return gt(lo(a), pt(b)) || (eq(lo(a), pt(b)) && !a['start included']);
      }

      if (isRange(b)) {
        return gt(pt(a), hi(b)) || (eq(pt(a), hi(b)) && !b['end included']);
      }

      return gt(pt(a), pt(b));
    });
  },

  meets: (a: FeelRange, b: FeelRange) => guarded(() => a['end included'] && b['start included'] && eq(hi(a), lo(b))),

  metBy: (a: FeelRange, b: FeelRange) => guarded(() => a['start included'] && b['end included'] && eq(lo(a), hi(b))),

  overlaps: (a: FeelRange, b: FeelRange) => guarded(() =>
    (gt(hi(a), lo(b)) || (eq(hi(a), lo(b)) && a['end included'] && b['start included'])) &&
    (lt(lo(a), hi(b)) || (eq(lo(a), hi(b)) && a['start included'] && b['end included']))),

  overlapsBefore: (a: FeelRange, b: FeelRange) => guarded(() => overlapsBefore(a, b)),

  overlapsAfter: (a: FeelRange, b: FeelRange) => guarded(() => overlapsBefore(b, a)),

  finishes(a: RangeValue, b: FeelRange) : boolean | null {
    return guarded(() => isRange(a)
      ? a['end included'] === b['end included'] && eq(hi(a), hi(b)) &&
        (gt(lo(a), lo(b)) || (eq(lo(a), lo(b)) && (!a['start included'] || b['start included'])))
      : b['end included'] && eq(hi(b), pt(a)));
  },

  finishedBy(a: FeelRange, b: RangeValue) : boolean | null {
    return guarded(() => isRange(b)
      ? a['end included'] === b['end included'] && eq(hi(a), hi(b)) &&
        (lt(lo(a), lo(b)) || (eq(lo(a), lo(b)) && (a['start included'] || !b['start included'])))
      : a['end included'] && eq(hi(a), pt(b)));
  },

  includes(a: FeelRange, b: RangeValue) : boolean | null {
    return guarded(() => isRange(b) ? includesRange(a, b) : includesPoint(a, b));
  },

  during(a: RangeValue, b: FeelRange) : boolean | null {
    return guarded(() => isRange(a) ? includesRange(b, a) : includesPoint(b, a));
  },

  starts(a: RangeValue, b: FeelRange) : boolean | null {
    return guarded(() => isRange(a)
      ? a['start included'] === b['start included'] && eq(lo(a), lo(b)) &&
        (lt(hi(a), hi(b)) || (eq(hi(a), hi(b)) && (!a['end included'] || b['end included'])))
      : b['start included'] && eq(lo(b), pt(a)));
  },

  startedBy(a: FeelRange, b: RangeValue) : boolean | null {
    return guarded(() => isRange(b)
      ? a['start included'] === b['start included'] && eq(lo(a), lo(b)) &&
        (lt(hi(b), hi(a)) || (eq(hi(b), hi(a)) && (!b['end included'] || a['end included'])))
      : a['start included'] && eq(lo(a), pt(b)));
  },

  coincides(a: RangeValue, b: RangeValue) : boolean | null {
    return guarded(() => isRange(a)
      ? eq(lo(a), lo(R(b))) && eq(hi(a), hi(R(b))) && a['start included'] === R(b)['start included'] && a['end included'] === R(b)['end included']
      : eq(pt(a), pt(b)));
  }
};

function overlapsBefore(a: FeelRange, b: FeelRange) : boolean {
  return (lt(lo(a), lo(b)) || (eq(lo(a), lo(b)) && a['start included'] && !b['start included'])) &&
    (gt(hi(a), lo(b)) || (eq(hi(a), lo(b)) && a['end included'] && b['start included'])) &&
    (lt(hi(a), hi(b)) || (eq(hi(a), hi(b)) && (!a['end included'] || b['end included'])));
}

/**
 * Whether range `a` is (entirely) before `b` (kept for callers of the
 * upstream API).
 */
export function before(a: RangeValue, b: RangeValue) : boolean | null {
  return relations.before(a, b);
}

export function meets(a: FeelRange, b: FeelRange) : boolean | null {
  return relations.meets(a, b);
}

export function includes(range: FeelRange, value: RangeValue) : boolean | null {

  if (!(range instanceof FeelRange)) {
    return false;
  }

  return rangeIncludes(range, value);
}


// iteration /////////////////////////////////////////////////////////

function rangeMap<T>(range: FeelRange, fn: (val: RangeValue) => T) : T[] {

  const { start, end, valueType } = range;

  if (valueType === 'number' && start instanceof Num && end instanceof Num) {
    return numberRangeMap(start, end, range['start included'], range['end included'], fn);
  }

  throw new Error('unsupported range operation: map');
}

function numberRangeMap<T>(start: Num, end: Num, startIncluded, endIncluded, fn: (val) => T) : T[] {

  const a = dec(start);
  const b = dec(end);

  if (!a.isInteger() || !b.isInteger()) {
    throw new Error('unsupported range operation: map');
  }

  const direction = a.gt(b) ? -1 : 1;
  const count = a.minus(b).abs().toNumber() + 1;
  const result: T[] = [];

  for (let i = 0, x = a; i < count; i++, x = x.plus(direction)) {
    if ((i === 0 && !startIncluded) || (i === count - 1 && !endIncluded)) {
      continue;
    }

    result.push(fn(num(x)));
  }

  return result;
}


// construction //////////////////////////////////////////////////////

const RANGE_TYPES = new Set([ 'string', 'number', 'duration', 'time', 'date time', 'date' ]);

/**
 * Create a {@link FeelRange} from its bounds, inferring the element type.
 * `undefined` is an unbounded side, `null` a null-valued bound. Throws for
 * bounds that are not comparable values of one type.
 */
export function createRange(
    start: RangeValue | null | undefined,
    end: RangeValue | null | undefined,
    startIncluded = true,
    endIncluded = true,
    operator?: '=' | '!='
) : FeelRange {

  // an `= e` or `!= e` value compares by equality, so any type goes
  if (operator) {
    return new FeelRange({ start, end, 'start included': true, 'end included': true, valueType: null, operator });
  }

  const bound = (v) => v !== null && v !== undefined;
  const startType = bound(start) ? getType(start) : null;
  const endType = bound(end) ? getType(end) : null;

  const type = startType ?? endType;

  const valueType = (
    type !== null &&
    RANGE_TYPES.has(type) &&
    (startType === null || startType === type) &&
    (endType === null || endType === type)
  ) ? type : null;

  if (valueType === null && (bound(start) || bound(end))) {
    throw new Error(`unsupported range: ${start}..${end}`);
  }

  if (bound(start) && bound(end) && compare(start, end) === undefined) {
    throw new Error(`unsupported range: ${start}..${end}`);
  }

  return new FeelRange({
    start,
    end,
    'start included': start === undefined ? false : startIncluded,
    'end included': end === undefined ? false : endIncluded,
    valueType,
    ...(operator ? { operator } : {})
  });
}
