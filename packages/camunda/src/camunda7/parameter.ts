// The one translation of a Camunda 7 `camunda:list`, `camunda:map` or `camunda:value` parameter definition to FEEL, shared
// by ingest (which compiles it) and export (which writes the original definition back only when it still translates to
// the same FEEL). An entry text goes through `text`, which answers FEEL source or undefined when the entry has no exact
// FEEL form; the whole definition then has none.

import type { JuelCollectionShape } from '@moabualruz/rice-flow-juel';
import type { ModdleElement } from '../moddle.js';
import { child, localType, many, str } from '../moddle-util.js';
import { isJuelExpression, juelConstant, translateJuel } from './juel.js';

export type ParameterText = (text: string | undefined) => string | undefined;

/** The exact FEEL of an entry text: null when absent, a string for plain text, the literal of a JUEL constant. */
export const exactText: ParameterText = (text) => {
  if (text === undefined) return 'null';
  if (!isJuelExpression(text)) {
    const t = translateJuel(text);
    return t.ok && t.kind === 'literal' ? JSON.stringify(t.value) : undefined;
  }
  return juelConstant(text);
};

/** FEEL source for a list, map or value definition; undefined for scripts, unknown types and entries `text` refuses. */
export function definitionFeel(definition: ModdleElement, text: ParameterText): string | undefined {
  switch (localType(definition)) {
    case 'List': {
      const items = many(definition, 'items').map((item) => definitionFeel(item, text));
      return items.every((i) => i !== undefined) ? `[${items.join(', ')}]` : undefined;
    }
    case 'Map': {
      const entries = many(definition, 'entries').map((entry) => {
        const inner = child(entry, 'definition');
        const value = inner ? definitionFeel(inner, text) : text(str(entry, 'value'));
        return value === undefined ? undefined : `${JSON.stringify(str(entry, 'key') ?? '')}: ${value}`;
      });
      return entries.every((e) => e !== undefined) ? `{${entries.join(', ')}}` : undefined;
    }
    case 'Value':
      return text(str(definition, 'value'));
    default:
      return undefined;
  }
}

/** Every entry text of a definition, depth first (map keys excluded). */
export function definitionTexts(definition: ModdleElement): (string | undefined)[] {
  switch (localType(definition)) {
    case 'List':
      return many(definition, 'items').flatMap(definitionTexts);
    case 'Map':
      return many(definition, 'entries').flatMap((entry) => {
        const inner = child(entry, 'definition');
        return inner ? definitionTexts(inner) : [str(entry, 'value')];
      });
    case 'Value':
      return [str(definition, 'value')];
    default:
      return [];
  }
}

/** FEEL reading the variable a `camunda:in` or `camunda:out` `source` names; a name FEEL cannot write is looked up by key. */
export function variableFeel(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `get value({}, ${JSON.stringify(name)})`;
}

/** The variable name a `variableFeel` source reads, or undefined for any other FEEL. */
export function variableName(feel: string): string | undefined {
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(feel)) return feel;
  const m = /^get value\(\{\}, ("(?:[^"\\]|\\.)*")\)$/.exec(feel);
  return m ? (JSON.parse(m[1]) as string) : undefined;
}

/** A list or map definition as a rice-flow-juel collection shape: each value entry is a JUEL template, absent is null. */
export function collectionShape(definition: ModdleElement): JuelCollectionShape {
  const entry = (inner: ModdleElement | undefined, text: string | undefined): string | null | JuelCollectionShape => {
    if (!inner) return text ?? null;
    const type = localType(inner);
    return type === 'List' || type === 'Map' ? collectionShape(inner) : (str(inner, 'value') ?? null);
  };
  if (localType(definition) === 'Map') {
    return { kind: 'map', entries: many(definition, 'entries').map((e) => [str(e, 'key') ?? '', entry(child(e, 'definition'), str(e, 'value'))] as const) };
  }
  return { kind: 'list', items: many(definition, 'items').map((item) => entry(item, undefined)) };
}
