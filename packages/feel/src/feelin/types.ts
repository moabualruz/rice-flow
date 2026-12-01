import {
  isDate,
  isTime,
  isDateTime,
  isDuration,
  isTemporal,
  isZoned,
  compareTemporals,
  dateToDateTime,
  dateOf,
  timeOf
} from './temporal.js';

import { FeelRange, isRange } from './range.js';

import { isFunction } from './function.js';

import { has } from './utils.js';

// rice-flow: FEEL numbers are decimal128 values (../number.ts) instead of JavaScript numbers
import { Num, dec } from '../number.js';

export {
  isDate,
  isTime,
  isDateTime,
  isDuration,
  isTemporal,
  isZoned,
  FeelRange
};

export function isNil(e) {
  return e === null || e === undefined;
}

export function isContext(e) {
  return !isNil(e) && Object.getPrototypeOf(e) === Object.prototype;
}

export function isArray(e) {
  return Array.isArray(e);
}

export function isBoolean(e) {
  return typeof e === 'boolean';
}

export function getType(e) {

  if (isNil(e)) {
    return 'nil';
  }

  if (isBoolean(e)) {
    return 'boolean';
  }

  if (isNumber(e)) {
    return 'number';
  }

  if (isString(e)) {
    return 'string';
  }

  if (isArray(e)) {
    return 'list';
  }

  if (isContext(e)) {
    return 'context';
  }

  if (isDate(e)) {
    return 'date';
  }

  if (isTime(e)) {
    return 'time';
  }

  if (isDateTime(e)) {
    return 'date time';
  }

  if (isDuration(e)) {
    return 'duration';
  }

  if (isRange(e)) {
    return 'range';
  }

  if (isFunction(e)) {
    return 'function';
  }

  return 'literal';
}

export function isType(el: string, type: string): boolean {
  return getType(el) === type;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function typeCast(obj: any, type: string) {

  if (isDate(obj)) {

    // rice-flow: DMN 1.5 implicit conversion, a date becomes midnight UTC
    if (type === 'date time') {
      return dateToDateTime(obj);
    }

    return null;
  }

  if (isTime(obj)) {
    return null;
  }

  if (isDateTime(obj)) {

    if (type === 'time') {
      return timeOf(obj);
    }

    if (type === 'date') {
      return dateOf(obj);
    }

    if (type === 'date time') {
      return obj;
    }
  }

  return null;
}

export function isNumber(obj) : obj is Num {
  return obj instanceof Num;
}

export function isString(obj) : obj is string {
  return typeof obj === 'string';
}

/**
 * Order two values of the same comparable type (numbers, strings, the
 * temporal types and durations): -1, 0 or 1, or undefined when they are
 * not comparable.
 *
 * rice-flow: added so numbers compare as decimals and temporal values at
 * their FEEL resolution.
 */
export function compare(a, b) : number | undefined {

  if (isNumber(a) && isNumber(b)) {
    return dec(a).cmp(dec(b));
  }

  if (isString(a) && isString(b)) {
    return a < b ? -1 : a > b ? 1 : 0;
  }

  return compareTemporals(a, b);
}

/**
 * FEEL equality: true, false, or null when the operands are of different
 * types; null equals only null. With `strict` (the `is` function) temporal
 * values must also carry the same zone or offset and different types are
 * false.
 *
 * rice-flow: decimal numbers, no singleton list unwrapping, and temporal
 * values compared through compareTemporals.
 */
export function equals(a, b, strict = false) {

  if (isNil(a) || isNil(b)) {
    return isNil(a) && isNil(b);
  }

  const aType = getType(a);
  const bType = getType(b);

  if (aType !== bType) {
    return strict ? false : null;
  }

  if (aType === 'date time' || aType === 'time') {
    if (strict && (a.data.zone !== b.data.zone || a.data.offsetSeconds !== b.data.offsetSeconds)) {
      return false;
    }

    const c = compareTemporals(a, b);

    return c === undefined ? (strict ? false : null) : c === 0;
  }

  if (aType === 'list') {
    if (a.length !== b.length) {
      return false;
    }

    for (let i = 0; i < a.length; i++) {
      const e = equals(a[i], b[i], strict);

      if (e !== true) {
        return e;
      }
    }

    return true;
  }

  if (aType === 'context') {

    const aEntries = Object.entries(a);
    const bEntries = Object.entries(b);

    if (aEntries.length !== bEntries.length) {
      return false;
    }

    for (const [ key, value ] of aEntries) {
      if (!has(b, key)) {
        return false;
      }

      const e = equals(value, b[key], strict);

      if (e !== true) {
        return e;
      }
    }

    return true;
  }

  if (aType === 'range') {
    return (
      a.operator === b.operator &&
      a['start included'] === b['start included'] &&
      a['end included'] === b['end included'] &&
      boundEquals(a.start, b.start) &&
      boundEquals(a.end, b.end)
    );
  }

  if (aType === 'function') {
    return a === b;
  }

  if (aType === 'boolean') {
    return a === b;
  }

  const c = compare(a, b);

  return c === undefined ? (strict ? false : null) : c === 0;
}

// an undefined bound is unbounded; a null bound is a bound whose value is null
function boundEquals(a, b) {
  if (a === undefined || b === undefined) {
    return a === b;
  }

  return equals(a, b) === true;
}
