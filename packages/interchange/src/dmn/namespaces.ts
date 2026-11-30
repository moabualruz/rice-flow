// Namespace versioning. The moddle packages carry the DMN 1.5 URIs; documents in DMN 1.3 or 1.4, or with DMNDI 1.2 or 1.3,
// are read by rewriting those namespace URIs in their `xmlns` declarations to the 1.5 ones, and written by rewriting
// them back. Only `xmlns` attribute values change, never content.
import type { DmnVersion } from './types.js';
import { DMN_NAMESPACES, DMN_VERSIONS } from './versions.js';

/** DMNDI namespaces accepted on read. DMNDI 1.2 and 1.3 are subsets of DMNDI 1.5 (DMNDI15.xsd adds one attribute). */
export const DMNDI_URIS: readonly string[] = Object.freeze(['http://www.omg.org/spec/DMN/20180521/DMNDI/', DMN_NAMESPACES['1.3'].dmndi, DMN_NAMESPACES['1.5'].dmndi]);

/** MODEL namespaces of DMN versions this reader does not accept. */
export const UNSUPPORTED_MODEL_URIS: Readonly<Record<string, string>> = Object.freeze({
  'http://www.omg.org/spec/DMN/20151101/dmn.xsd': '1.1',
  'http://www.omg.org/spec/DMN/20180521/MODEL/': '1.2',
});

const MODEL_15 = DMN_NAMESPACES['1.5'].model;
const DMNDI_15 = DMN_NAMESPACES['1.5'].dmndi;
const XMLNS = /(\sxmlns(?::[A-Za-z_][\w.-]*)?\s*=\s*)(["'])(.*?)\2/g;

export interface NormalizedDocument {
  readonly xml: string;
  /** Model versions whose namespace the document declares. */
  readonly modelVersions: readonly DmnVersion[];
  /** Unsupported DMN versions whose namespace the document declares. */
  readonly unsupported: readonly string[];
  /** The DMNDI namespace URIs the document declares, as written. */
  readonly dmndiUris: readonly string[];
}

/** Rewrites every supported DMN MODEL and DMNDI namespace declaration to its DMN 1.5 URI. */
export function normalizeNamespaces(xml: string): NormalizedDocument {
  const modelVersions = new Set<DmnVersion>();
  const unsupported = new Set<string>();
  const dmndiUris = new Set<string>();
  const out = xml.replace(XMLNS, (match, head: string, quote: string, uri: string) => {
    const version = DMN_VERSIONS.find((v) => DMN_NAMESPACES[v].model === uri);
    if (version !== undefined) {
      modelVersions.add(version);
      return `${head}${quote}${MODEL_15}${quote}`;
    }
    if (UNSUPPORTED_MODEL_URIS[uri] !== undefined) unsupported.add(UNSUPPORTED_MODEL_URIS[uri] as string);
    if (DMNDI_URIS.includes(uri)) {
      dmndiUris.add(uri);
      return `${head}${quote}${DMNDI_15}${quote}`;
    }
    return match;
  });
  return { xml: out, modelVersions: [...modelVersions], unsupported: [...unsupported], dmndiUris: [...dmndiUris] };
}

/** Maps the DMN 1.5 MODEL and DMNDI URIs in written `xmlns` declarations to the target version and DMNDI URI. */
export function denormalizeNamespaces(xml: string, version: DmnVersion, dmndiUri: string): string {
  const model = DMN_NAMESPACES[version].model;
  return xml.replace(XMLNS, (match, head: string, quote: string, uri: string) => {
    if (uri === MODEL_15) return `${head}${quote}${model}${quote}`;
    if (uri === DMNDI_15) return `${head}${quote}${dmndiUri}${quote}`;
    return match;
  });
}

/** The URI the reader works with for a declared URI (MODEL and DMNDI URIs map to 1.5). */
export function workingUri(uri: string): string {
  if (DMN_VERSIONS.some((v) => DMN_NAMESPACES[v].model === uri)) return MODEL_15;
  if (DMNDI_URIS.includes(uri)) return DMNDI_15;
  return uri;
}
