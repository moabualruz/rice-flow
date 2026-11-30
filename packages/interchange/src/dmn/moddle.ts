// The moddle instance and the minimal element shape the reader and writer use.
import { Moddle } from 'moddle';
import { Reader, Writer } from 'moddle-xml';
import { dmnPackages } from './descriptors.js';

/** A moddle element: typed properties, plus `$attrs` (foreign and namespace attributes) and generic `$children`/`$body`. */
export interface El {
  $type: string;
  $attrs?: Record<string, string>;
  $children?: El[];
  $body?: string;
  [property: string]: unknown;
}

export interface ModdleLike {
  create(type: string, properties?: Record<string, unknown>): El;
  createAny(name: string, nsUri: string, properties?: Record<string, unknown>): El;
}

let shared: (Moddle & ModdleLike) | undefined;

export function moddle(): Moddle & ModdleLike {
  shared ??= new Moddle(Object.values(dmnPackages()) as never) as Moddle & ModdleLike;
  return shared;
}

export interface ReadResult {
  readonly rootElement: El;
  readonly warnings: readonly { readonly message: string }[];
}

export async function readXml(xml: string): Promise<ReadResult> {
  const reader = new Reader({ model: moddle(), lax: true });
  return (await reader.fromXML(xml, reader.handler('dmn:Definitions'))) as ReadResult;
}

export function writeXml(root: El, format: boolean): string {
  return new Writer({ format, preamble: true }).toXML(root);
}
