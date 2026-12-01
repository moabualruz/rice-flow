// BPMN 2.0 XML read and write over bpmn-moddle (ADR 0001 section 2: adopted, pinned, deploy time only). The reader yields
// the bpmn-moddle tree that `compileBpmn` in rice-flow-bpmn and the Camunda converters consume; the writer serializes a
// tree back to XML. Not portable: XML never reaches a Temporal workflow.

import { sha256BytesHex, sha256Hex } from '@moabualruz/rice-flow-model';
import { BpmnModdle } from 'bpmn-moddle';
import bpmndiDescriptor from 'bpmn-moddle/resources/bpmn/json/bpmndi.json' with { type: 'json' };

// bpmn-moddle 10.3.1 gives bpmndi:BPMNEdge messageVisibleKind a default of initiating that the BPMN 2.0.2 BPMNDI schema
// does not have, so the writer drops an explicit initiating value. The adapted descriptor removes that default (to be
// offered upstream); everything else is the pinned bpmn-moddle descriptor.
const withoutDefault = <T extends object>(property: T): Omit<T, 'default'> => {
  const { default: _dropped, ...rest } = property as T & { default?: unknown };
  return rest;
};
const BPMNDI = {
  ...bpmndiDescriptor,
  types: bpmndiDescriptor.types.map((type) =>
    type.name === 'BPMNEdge' ? { ...type, properties: type.properties.map((property) => (property.name === 'messageVisibleKind' ? withoutDefault(property) : property)) } : type,
  ),
};
const moddle = (packages: Readonly<Record<string, object>> = {}) => new BpmnModdle({ bpmndi: BPMNDI, ...packages });

/** A finding of the BPMN reader or writer. `code` is stable; message text is not. */
export interface BpmnInterchangeDiagnostic {
  readonly code: string;
  readonly message: string;
  /** The id of the element the finding is about, when known. */
  readonly element?: string;
}

export const BPMN_INTERCHANGE_CODES = {
  /** The document is not well-formed XML or does not match the metamodel (fatal). */
  parse: 'bpmn.interchange.parse',
  /** The root element is not `bpmn:Definitions` (fatal). */
  notDefinitions: 'bpmn.interchange.not-definitions',
  /** The declared encoding is not one the platform decoder supports, or the bytes do not decode (fatal). */
  encoding: 'bpmn.interchange.encoding',
  /** A tree could not be serialized (fatal). */
  write: 'bpmn.interchange.write',
  /** A non-fatal reader finding (an unresolved reference, an unknown attribute or element). */
  warning: 'bpmn.interchange.warning',
} as const;

/** Raised for a fatal problem; `diagnostics` holds every finding, the first one fatal. */
export class BpmnInterchangeError extends Error {
  readonly diagnostics: readonly BpmnInterchangeDiagnostic[];
  constructor(diagnostics: readonly BpmnInterchangeDiagnostic[]) {
    super(diagnostics.map((d) => `${d.code}: ${d.message}`).join('; ') || BPMN_INTERCHANGE_CODES.parse);
    this.name = 'BpmnInterchangeError';
    this.diagnostics = diagnostics;
  }
}

/** The parsed `bpmn:Definitions` root, read structurally (the compiler's `ModdleNode`). */
export interface BpmnDefinitionsNode {
  readonly $type: 'bpmn:Definitions';
  readonly id?: string;
  readonly [key: string]: unknown;
}

export interface ParsedBpmn {
  readonly definitions: BpmnDefinitionsNode;
  readonly warnings: readonly BpmnInterchangeDiagnostic[];
  /** SHA-256 of the input: the bytes as given, or the UTF-8 encoding of a string. */
  readonly resourceSha256: string;
  /** The encoding the bytes were decoded from (`UTF-8` for string input). */
  readonly encoding: string;
}

export interface BpmnReadOptions {
  /** Additional moddle packages (for example the zeebe or camunda descriptors), keyed by prefix. */
  readonly packages?: Readonly<Record<string, object>>;
}

// The platform decoder (WHATWG Encoding, global in Node and browsers); declared here because the package compiles without
// DOM or Node type libraries.
declare const TextDecoder: new (label: string, options?: { fatal?: boolean }) => { decode(input: Uint8Array): string };

const DECLARATION = /^(\s*<\?xml\b[^>]*?\bencoding\s*=\s*)(["'])([^"']+)\2/;

/** Decodes XML bytes by BOM or declared encoding (default UTF-8). */
export function decodeXml(bytes: Uint8Array): { text: string; encoding: string } {
  let label = 'UTF-8';
  let offset = 0;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) offset = 3;
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) label = 'UTF-16BE';
  else if (bytes[0] === 0xff && bytes[1] === 0xfe) label = 'UTF-16LE';
  else {
    let head = '';
    for (let index = 0; index < Math.min(bytes.length, 256); index++) head += String.fromCharCode(bytes[index]);
    label = DECLARATION.exec(head)?.[3] ?? 'UTF-8';
  }
  try {
    return { text: new TextDecoder(label, { fatal: true }).decode(bytes.subarray(offset)), encoding: label.toUpperCase() };
  } catch (cause) {
    throw new BpmnInterchangeError([{ code: BPMN_INTERCHANGE_CODES.encoding, message: `cannot decode as ${label}: ${(cause as Error).message}` }]);
  }
}

/**
 * Reads a BPMN 2.0 document. Bytes are decoded by BOM or declared encoding; the decoded text is Unicode, so its declared
 * encoding is normalized to UTF-8 before parsing. Rejects with `BpmnInterchangeError` on a fatal problem.
 */
export async function parseBpmn(input: string | Uint8Array, options: BpmnReadOptions = {}): Promise<ParsedBpmn> {
  const decoded = typeof input === 'string' ? { text: input, encoding: 'UTF-8' } : decodeXml(input);
  const resourceSha256 = typeof input === 'string' ? sha256Hex(input) : sha256BytesHex(input);
  const text = decoded.text.replace(DECLARATION, (_match, start: string, quote: string) => `${start}${quote}UTF-8${quote}`);
  let result: Awaited<ReturnType<BpmnModdle['fromXML']>>;
  try {
    result = await moddle(options.packages).fromXML(text);
  } catch (cause) {
    throw new BpmnInterchangeError([{ code: BPMN_INTERCHANGE_CODES.parse, message: (cause as Error).message }]);
  }
  if (result.rootElement?.$type !== 'bpmn:Definitions') {
    throw new BpmnInterchangeError([{ code: BPMN_INTERCHANGE_CODES.notDefinitions, message: `root element is ${result.rootElement?.$type ?? 'missing'}` }]);
  }
  const warnings = result.warnings.map((warning) => {
    const element = warning.element?.id;
    return { code: BPMN_INTERCHANGE_CODES.warning, message: warning.message, ...(element === undefined ? {} : { element }) };
  });
  return { definitions: result.rootElement as BpmnDefinitionsNode, warnings, resourceSha256, encoding: decoded.encoding };
}

export interface BpmnWriteOptions extends BpmnReadOptions {
  /** Indent the output (default true). */
  readonly format?: boolean;
}

/** Writes a bpmn-moddle tree back to BPMN 2.0 XML (UTF-8). Rejects with `BpmnInterchangeError` on a fatal problem. */
export async function writeBpmn(definitions: BpmnDefinitionsNode, options: BpmnWriteOptions = {}): Promise<string> {
  try {
    const { xml } = await moddle(options.packages).toXML(definitions, { format: options.format ?? true });
    // moddle-xml 12.3.2 writes carriage returns and tabs in values literally; an XML parser normalizes them away (line
    // ends to a line feed, and to a space inside attributes). Both only occur inside values here (the formatter indents
    // with spaces and breaks lines with line feeds), so writing them as character references keeps the value exact.
    return xml.replace(/\r/g, '&#13;').replace(/\t/g, '&#9;');
  } catch (cause) {
    throw new BpmnInterchangeError([{ code: BPMN_INTERCHANGE_CODES.write, message: (cause as Error).message }]);
  }
}
