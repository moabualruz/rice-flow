// Camunda 7 `camunda:list` and `camunda:map` parameters as one JUEL program. EL 2.2 has no collection literal, so the
// program's root is a rice-flow collection node (`list` or `map`, never produced by the parser); each string entry is a
// JUEL template evaluated with expected type `object`, null stays null, and nested shapes recurse.

import { juelIdentity } from './evaluator.js';
import { toIrJuelProgram } from './ir.js';
import { parseJuel } from './parser.js';
import type { IrJuelProgram, JuelCollectionShape, JuelDiagnostic, JuelDiagnostics, JuelNode } from './types.js';

type Entry = string | null | JuelCollectionShape;

/** The canonical, deterministic source of a shape: JSON with fixed key order (`kind`, then `items` or `entries`). */
export function juelCollectionSource(shape: JuelCollectionShape): string {
  return JSON.stringify(canonical(shape));
}

function canonical(shape: JuelCollectionShape): unknown {
  const entry = (value: Entry): unknown => (value === null || typeof value === 'string' ? value : canonical(value));
  return shape.kind === 'list' ? { kind: 'list', items: shape.items.map(entry) } : { kind: 'map', entries: shape.entries.map(([key, value]) => [key, entry(value)]) };
}

/**
 * Compiles a collection shape to one IR program whose value is a JSON array or object. A template that does not parse
 * answers diagnostics whose message names its path (for example `items[1]` or `entries["k"].items[0]`).
 */
export function compileJuelCollection(shape: JuelCollectionShape): IrJuelProgram | JuelDiagnostics {
  const diagnostics: JuelDiagnostic[] = [];
  const entry = (value: Entry, path: string): JuelNode => {
    if (value === null) return { k: 'literal', type: 'null', value: 'null' };
    if (typeof value !== 'string') return collection(value, path);
    const parsed = parseJuel(value);
    if ('diagnostics' in parsed) {
      for (const d of parsed.diagnostics) diagnostics.push({ code: d.code, message: `${path}: ${d.message}` });
      return { k: 'literal', type: 'null', value: 'null' };
    }
    return parsed.ast;
  };
  // `prefix` is the path of the enclosing entry (empty at the root); nested steps join with a dot.
  const collection = (value: JuelCollectionShape, prefix: string): JuelNode => {
    const at = (step: string): string => (prefix === '' ? step : `${prefix}.${step}`);
    return value.kind === 'list'
      ? { k: 'list', items: value.items.map((item, i) => entry(item, at(`items[${i}]`))) }
      : { k: 'map', entries: value.entries.map(([key, item]) => [key, entry(item, at(`entries[${JSON.stringify(key)}]`))] as const) };
  };
  const ast = collection(shape, '');
  if (diagnostics.length > 0) return { kind: 'diagnostics', diagnostics };
  return toIrJuelProgram({
    kind: 'juel',
    source: juelCollectionSource(shape),
    ast,
    expectedType: 'object',
    identifiers: [],
    functions: [],
    literal: false,
    evaluator: juelIdentity,
  });
}
