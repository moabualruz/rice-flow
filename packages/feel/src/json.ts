// JSON mapping for process variables (Camunda-style plain JSON). Numbers become JSON numbers when the decimal reads
// back exactly, otherwise the canonical decimal string; temporal values become their ISO 8601 FEEL string; ranges become
// `{ start, end, startIncluded, endIncluded }`; functions become null. JSON numbers read back as exact decimals.
import { Decimal, isNumber, num } from './number.js';
import type { FeelContext, FeelList, FeelRange, FeelValue, Json } from './types.js';
import { kindOf, toFeelString } from './values.js';

export function toJson(value: FeelValue): Json {
  switch (kindOf(value)) {
    case 'null':
      return null;
    case 'boolean':
    case 'string':
      return value as boolean | string;
    case 'number': {
      const text = (value as { decimal: string }).decimal;
      const n = Number(text);
      return Number.isFinite(n) && new Decimal(String(n)).eq(new Decimal(text)) ? n : text;
    }
    case 'list':
      return (value as FeelList).items.map(toJson);
    case 'context': {
      const out: Record<string, Json> = {};
      for (const [k, v] of (value as FeelContext).entries) out[k] = toJson(v);
      return out;
    }
    case 'range': {
      const r = value as FeelRange;
      return { start: r.start === undefined ? null : toJson(r.start), end: r.end === undefined ? null : toJson(r.end), startIncluded: r.startIncluded, endIncluded: r.endIncluded };
    }
    case 'function':
      return null;
    default:
      return toFeelString(value);
  }
}

export function fromJson(json: Json): FeelValue {
  if (json === null || typeof json === 'boolean' || typeof json === 'string') return json as null | boolean | string;
  if (typeof json === 'number') return Number.isFinite(json) ? num(new Decimal(String(json))) : null;
  if (Array.isArray(json)) return { kind: 'list', items: json.map(fromJson) };
  const entries = new Map<string, FeelValue>();
  for (const [k, v] of Object.entries(json as Record<string, Json>)) entries.set(k, fromJson(v));
  return { kind: 'context', entries };
}

export { isNumber };
