// Public helpers over C1 values: constructors, kind tests and the FEEL semantics (equality, ordering, `is`, type
// conformance, string forms). The semantics delegate to the forked interpreter through the boundary, so there is one
// implementation of each rule.
import { toInternal, toPublic } from './boundary.js';
import { toString as feelString } from './feelin/builtins.js';
import { conformsTo, conformsWithConversion as internalConformsWithConversion, type TypeEnvironment } from './feelin/conformance.js';
import { compare as internalCompare, equals as internalEquals } from './feelin/types.js';
import type { FeelContext, FeelList, FeelRange, FeelType, FeelTypeRegistry, FeelValue } from './types.js';

export type Kind = 'null' | 'boolean' | 'string' | 'number' | 'date' | 'time' | 'dateTime' | 'daysTimeDuration' | 'yearsMonthsDuration' | 'range' | 'list' | 'context' | 'function';

export function kindOf(value: FeelValue | undefined): Kind {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'string') return 'string';
  return value.kind;
}

export function list(items: readonly FeelValue[]): FeelList {
  return { kind: 'list', items };
}

export function context(entries: Iterable<readonly [string, FeelValue]>): FeelContext {
  return { kind: 'context', entries: new Map(entries) };
}

/** A range; `undefined` marks an unbounded side. */
export function range(start: FeelValue | undefined, end: FeelValue | undefined, startIncluded: boolean, endIncluded: boolean): FeelRange {
  return { kind: 'range', start, end, startIncluded: start === undefined ? false : startIncluded, endIncluded: end === undefined ? false : endIncluded };
}

/** Converts a C1 type registry to the interpreter's type environment. */
export function typeEnvironment(registry: FeelTypeRegistry | undefined): TypeEnvironment | undefined {
  if (registry === undefined) return undefined;
  const isInstance = registry.isInstance;
  return {
    resolve: (name) => registry.resolve(name),
    ...(isInstance ? { isInstance: (name: string, value: unknown) => isInstance.call(registry, name, toPublic(value)) } : {}),
  };
}

/** FEEL `=`: true, false, or null when the operands are of different types (null equals only null). */
export function equals(a: FeelValue, b: FeelValue): boolean | null {
  return internalEquals(toInternal(a), toInternal(b));
}

/** FEEL ordering: -1, 0, 1, or undefined when the values are not comparable. */
export function compare(a: FeelValue, b: FeelValue): number | undefined {
  if (a === null || b === null) return undefined;
  return internalCompare(toInternal(a), toInternal(b));
}

/** The `is` built-in: the same type and value, including zones and offsets. */
export function same(a: FeelValue, b: FeelValue): boolean {
  return internalEquals(toInternal(a), toInternal(b), true) === true;
}

/** Whether a value conforms to a type (null conforms to every type). */
export function conforms(value: FeelValue, type: FeelType, registry?: FeelTypeRegistry): boolean {
  return conformsTo(toInternal(value), type, typeEnvironment(registry));
}

/** `{ value }` converted by the DMN 1.5 implicit conversions when the value conforms to the type; undefined otherwise. */
export function conformsWithConversion(value: FeelValue, type: FeelType, registry?: FeelTypeRegistry): { value: FeelValue } | undefined {
  const r = internalConformsWithConversion(toInternal(value), type, typeEnvironment(registry));
  return r === undefined ? undefined : { value: toPublic(r.value) };
}

export function convertTo(value: FeelValue, type: FeelType, registry?: FeelTypeRegistry): FeelValue | undefined {
  return conformsWithConversion(value, type, registry)?.value;
}

/** The `string()` form of a value; null for null. */
export function toFeelString(value: FeelValue): string | null {
  return value === null ? null : feelString(toInternal(value));
}

/** A FEEL literal rendering: strings quoted, null as `null`, nested values rendered as literals. */
export function literal(value: FeelValue): string {
  return feelString(toInternal(value), true);
}

/** The most specific type of a value. */
export function typeOf(value: FeelValue): FeelType {
  switch (kindOf(value)) {
    case 'null':
      return { kind: 'null' };
    case 'list': {
      const types = (value as FeelList).items.map(typeOf).filter((t) => t.kind !== 'null');
      const first = types[0];
      const same = first !== undefined && types.every((t) => JSON.stringify(t) === JSON.stringify(first));
      return { kind: 'list', item: same ? first : { kind: 'any' } };
    }
    case 'range': {
      const r = value as FeelRange;
      const bound = r.start ?? r.end ?? null;
      return { kind: 'range', item: bound === null ? { kind: 'any' } : typeOf(bound) };
    }
    case 'context':
      return { kind: 'context', fields: [...(value as FeelContext).entries].map(([name, v]) => ({ name, type: typeOf(v) })) };
    case 'function':
      return { kind: 'function', result: { kind: 'any' } };
    default:
      return { kind: kindOf(value) } as FeelType;
  }
}

export function typeName(type: FeelType): string {
  switch (type.kind) {
    case 'any':
      return 'Any';
    case 'null':
      return 'Null';
    case 'dateTime':
      return 'date and time';
    case 'daysTimeDuration':
      return 'days and time duration';
    case 'yearsMonthsDuration':
      return 'years and months duration';
    case 'list':
      return `list<${typeName(type.item)}>`;
    case 'range':
      return `range<${typeName(type.item)}>`;
    case 'context':
      return `context<${type.fields.map((f) => `${f.name}: ${typeName(f.type)}`).join(', ')}>`;
    case 'function':
      return type.parameters === undefined ? 'function' : `function<${type.parameters.map(typeName).join(', ')}> -> ${typeName(type.result)}`;
    case 'named':
      return type.name;
    default:
      return type.kind;
  }
}
