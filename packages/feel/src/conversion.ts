// Type conformance with the DMN 1.5 implicit conversions (10.3.2.9.4): to a singleton list, from a singleton list, and
// from a date to a date and time at midnight UTC. Used for typed function parameters and by DMN for typed values.
import { dateToDateTime } from './temporal.js';
import type { FeelDate, FeelType, FeelTypeRegistry, FeelValue } from './types.js';
import { conforms, isList, kindOf, list } from './values.js';

function resolve(type: FeelType, registry?: FeelTypeRegistry): FeelType {
  if (type.kind === 'named' && registry && !registry.isInstance) return registry.resolve(type.name) ?? type;
  return type;
}

/**
 * Returns `{ value }` (converted when a conversion applies) when `value` conforms to `type`, or undefined. With
 * `allowConversion` false only exact conformance counts (`instance of`).
 */
export function conformsWithConversion(value: FeelValue, type: FeelType, registry?: FeelTypeRegistry, allowConversion = true): { value: FeelValue } | undefined {
  if (conforms(value, type, registry)) return { value };
  if (!allowConversion || value === null) return undefined;
  const t = resolve(type, registry);
  if (t.kind === 'list' && !isList(value) && conforms(value, t.item, registry)) return { value: list([value]) };
  if (t.kind !== 'list' && t.kind !== 'any' && isList(value) && value.items.length === 1) {
    const inner = conformsWithConversion(value.items[0], t, registry, true);
    if (inner) return inner;
  }
  if (t.kind === 'dateTime' && kindOf(value) === 'date') return { value: dateToDateTime(value as FeelDate) };
  return undefined;
}

/** Converts a value to a type, or returns undefined when it does not conform after conversions. */
export function convertTo(value: FeelValue, type: FeelType, registry?: FeelTypeRegistry): FeelValue | undefined {
  return conformsWithConversion(value, type, registry)?.value;
}
