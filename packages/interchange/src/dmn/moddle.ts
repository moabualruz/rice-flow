// The moddle instance and the minimal element shape the reader and writer use.
import { Moddle } from 'moddle';
import { Reader, Writer } from 'moddle-xml';
import { dmnPackages } from './descriptors.js';

/** A moddle element: typed properties, plus `$attrs` (foreign and namespace attributes) and generic `$children`/`$body`. */
export interface El {
  $type: string;
  $attrs?: Record<string, string>;
  $children?: El[];
  $childOffsets?: number[];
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

interface Handler {
  element?: El;
  body?: string;
  handleNode(node: unknown): Handler;
}

// Generic handlers concatenate character data into one body. Record where
// each child starts while that body is still being assembled.
function trackChildren(handler: Handler): Handler {
  const open = handler.handleNode.bind(handler);
  handler.handleNode = (node) => {
    const child = open(node);
    if (child === handler) return handler;
    const element = handler.element;
    if (element?.$children) {
      element.$childOffsets ??= [];
      element.$childOffsets.push(handler.body?.length ?? 0);
    }
    return trackChildren(child);
  };
  return handler;
}

export async function readXml(xml: string): Promise<ReadResult> {
  const reader = new Reader({ model: moddle(), lax: true });
  return (await reader.fromXML(xml, trackChildren(reader.handler('dmn:Definitions') as Handler))) as ReadResult;
}

export function writeXml(root: El, format: boolean): string {
  return new Writer({ format, preamble: true }).toXML(root);
}
