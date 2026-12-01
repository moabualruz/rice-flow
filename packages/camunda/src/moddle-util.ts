// Small readers over moddle elements shared by both dialects.
import type { Json } from '@moabualruz/rice-flow-feel';
import type { ModdleElement } from './moddle.js';

export function str(element: ModdleElement | undefined, name: string): string | undefined {
  const value = element?.get(name);
  return typeof value === 'string' ? value : undefined;
}

export function bool(element: ModdleElement | undefined, name: string): boolean | undefined {
  const value = element?.get(name);
  return typeof value === 'boolean' ? value : undefined;
}

export function child(element: ModdleElement | undefined, name: string): ModdleElement | undefined {
  const value = element?.get(name);
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as ModdleElement) : undefined;
}

export function many(element: ModdleElement | undefined, name: string): ModdleElement[] {
  const value = element?.get(name);
  return Array.isArray(value) ? (value as ModdleElement[]) : [];
}

export function extensionValues(element: ModdleElement): ModdleElement[] {
  return many(child(element, 'extensionElements'), 'values');
}

export function body(expression: ModdleElement | undefined): string | undefined {
  return str(expression, 'body');
}

/** The local type name: `zeebe:TaskDefinition` gives `TaskDefinition`. */
export function localType(element: ModdleElement): string {
  const at = element.$type.indexOf(':');
  return at < 0 ? element.$type : element.$type.slice(at + 1);
}

export function prefixOf(element: ModdleElement): string {
  const at = element.$type.indexOf(':');
  return at < 0 ? '' : element.$type.slice(0, at);
}

/** A moddle element as inert JSON (descriptor properties and unknown attributes), for extension bags. */
export function toJson(element: ModdleElement): Json {
  const out: Record<string, Json> = { $type: element.$type };
  for (const [key, value] of Object.entries(element)) {
    if (key.startsWith('$')) continue;
    out[key] = plain(value);
  }
  // `xsi:type` repeats `$type`; moddle writes it on export for some element types, so it is not data.
  for (const [key, value] of Object.entries(element.$attrs ?? {})) if (!key.startsWith('xmlns') && key !== 'xsi:type') out[`@${key}`] = value;
  return out;
}

function plain(value: unknown): Json {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map(plain);
  if (typeof value === 'object' && '$type' in value) return toJson(value as ModdleElement);
  return String(value);
}
