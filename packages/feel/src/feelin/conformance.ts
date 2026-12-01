// rice-flow: DMN 1.5 type conformance (10.3.2.9.1) and the implicit conversions (10.3.2.9.4: to and from a singleton
// list, a date to a date and time at midnight UTC) over the interpreter's internal values. Named types (DMN item
// definitions) resolve through the host's TypeEnvironment.
import type { FeelType } from '../types.js';

import { isDuration, isDate, dateToDateTime } from './temporal.js';

import { getType, isArray, isNil } from './types.js';

import { isFunction } from './function.js';

import { has } from './utils.js';

export interface TypeEnvironment {
  resolve(name: string): FeelType | undefined;

  /** True when `value` (an internal value) conforms to the named type, including its constraints. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  isInstance?(name: string, value: any): boolean;
}

const KIND_TYPES: Record<string, string> = {
  number: 'number',
  string: 'string',
  boolean: 'boolean',
  date: 'date',
  time: 'time',
  dateTime: 'date time'
};

/**
 * Whether a value conforms to a type. A null value conforms to every type
 * (an item or entry that is null); top-level null checks are the caller's.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function conformsTo(value: any, type: FeelType, types?: TypeEnvironment) : boolean {

  if (type.kind === 'named') {
    if (types?.isInstance) {
      return types.isInstance(type.name, value);
    }

    const resolved = types?.resolve(type.name);

    return resolved ? conformsTo(value, resolved, types) : false;
  }

  if (type.kind === 'any' || isNil(value)) {
    return true;
  }

  switch (type.kind) {
  case 'null': return false;
  case 'daysTimeDuration': return isDuration(value) && !value.yearsMonths;
  case 'yearsMonthsDuration': return isDuration(value) && value.yearsMonths;
  case 'list': return isArray(value) && value.every(item => conformsTo(item, type.item, types));
  case 'range': return getType(value) === 'range' && conformsTo(value.start ?? null, type.item, types) && conformsTo(value.end ?? null, type.item, types);
  case 'context': return getType(value) === 'context' && type.fields.every(f => has(value, f.name) && conformsTo(value[f.name], f.type, types));
  case 'function': {
    if (!isFunction(value)) {
      return false;
    }

    if (type.parameters === undefined) {
      return true;
    }

    if (value.parameterNames.length !== type.parameters.length && !value.parameterNames.some(n => n.startsWith('...'))) {
      return false;
    }

    return type.parameters.every((p, i) => {
      const declared = value.parameterTypes?.[i];

      return declared === undefined || declared.kind === 'any' || isSubtype(p, declared);
    });
  }
  default: return getType(value) === KIND_TYPES[type.kind];
  }
}

/** Whether every value of `a` conforms to `b`. */
export function isSubtype(a: FeelType, b: FeelType) : boolean {

  if (b.kind === 'any' || a.kind === 'null') {
    return true;
  }

  if (a.kind !== b.kind) {
    return false;
  }

  if (a.kind === 'list' && b.kind === 'list') {
    return isSubtype(a.item, b.item);
  }

  if (a.kind === 'range' && b.kind === 'range') {
    return isSubtype(a.item, b.item);
  }

  if (a.kind === 'context' && b.kind === 'context') {
    return b.fields.every(f => a.fields.some(g => g.name === f.name && isSubtype(g.type, f.type)));
  }

  if (a.kind === 'function' && b.kind === 'function') {
    if (b.parameters === undefined) {
      return true;
    }

    if (a.parameters === undefined || a.parameters.length !== b.parameters.length) {
      return false;
    }

    return a.parameters.every((p, i) => isSubtype(b.parameters[i], p)) && isSubtype(a.result, b.result);
  }

  if (a.kind === 'named' && b.kind === 'named') {
    return a.name === b.name;
  }

  return true;
}

function resolve(type: FeelType, types?: TypeEnvironment) : FeelType {
  return type.kind === 'named' && types && !types.isInstance ? types.resolve(type.name) ?? type : type;
}

/**
 * `{ value }`, converted where a conversion applies, when the value
 * conforms to the type; undefined otherwise.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function conformsWithConversion(value: any, type: FeelType, types?: TypeEnvironment) : { value: any } | undefined {

  if (conformsTo(value, type, types)) {
    return { value };
  }

  if (isNil(value)) {
    return undefined;
  }

  const t = resolve(type, types);

  if (t.kind === 'list' && !isArray(value) && conformsTo(value, t.item, types)) {
    return { value: [ value ] };
  }

  if (t.kind !== 'list' && t.kind !== 'any' && isArray(value) && value.length === 1) {
    const inner = conformsWithConversion(value[0], t, types);

    if (inner) {
      return inner;
    }
  }

  if (t.kind === 'dateTime' && isDate(value)) {
    return { value: dateToDateTime(value) };
  }

  return undefined;
}
