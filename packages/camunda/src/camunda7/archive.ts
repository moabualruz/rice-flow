// Camunda 7 deployment formats: multipart deployments (`/engine-rest/deployment/create` resources) and process
// application archives (`.jar`, `.war`, `.zip`) declared by `META-INF/processes.xml`. Resources go through the same
// bundle checks as a Camunda 8 deployment (`readBundle`), with Camunda 7 ingest for BPMN.
import { crc32, inflateRawSync } from 'node:zlib';
import { type Camunda8Bundle, type DeploymentResource, readBundle, resourceKind } from '../camunda8/bundle.js';
import { type ConversionDiagnostic, Diagnostics } from '../diagnostics.js';
import type { FeelCompiler } from '../feel.js';
import { ingestCamunda7 } from './ingest.js';

export interface ZipEntry {
  readonly name: string;
  readonly content: Uint8Array;
}

/** Reads a zip archive (stored and deflated entries, no zip64 or encryption). Throws on a malformed archive. */
export function readZip(bytes: Uint8Array): ZipEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('zip: no end of central directory record');
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  if (count === 0xffff || offset === 0xffffffff) throw new Error('zip: zip64 archives are not supported');
  const entries: ZipEntry[] = [];
  const names = new Set<string>();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  for (let n = 0; n < count; n++) {
    if (view.getUint32(offset, true) !== 0x02014b50) throw new Error('zip: bad central directory entry');
    const flags = view.getUint16(offset + 8, true);
    const method = view.getUint16(offset + 10, true);
    const crc = view.getUint32(offset + 16, true);
    const compressed = view.getUint32(offset + 20, true);
    const size = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const local = view.getUint32(offset + 42, true);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    if (names.has(name)) throw new Error(`zip: duplicate entry ${name}`);
    names.add(name);
    offset += 46 + nameLength + extraLength + commentLength;
    if (flags & 1) throw new Error(`zip: ${name} is encrypted`);
    if (view.getUint32(local, true) !== 0x04034b50) throw new Error(`zip: bad local header for ${name}`);
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const data = bytes.subarray(start, start + compressed);
    let content: Uint8Array;
    if (method === 0) content = data;
    else if (method === 8) content = new Uint8Array(inflateRawSync(data));
    else throw new Error(`zip: ${name} uses compression method ${method}`);
    if (content.length !== size) throw new Error(`zip: ${name} size mismatch`);
    if (crc32(content) !== crc) throw new Error(`zip: ${name} CRC-32 mismatch`);
    if (!name.endsWith('/')) entries.push({ name, content });
  }
  return entries;
}

export interface ProcessArchiveDeclaration {
  readonly name?: string;
  readonly tenantId?: string;
  readonly processEngine?: string;
  readonly resources: readonly string[];
  readonly properties: Readonly<Record<string, string>>;
}

const entities: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
const decodeXml = (s: string) => s.replace(/&(lt|gt|quot|apos|amp);/g, (_, ref: string) => entities[ref]);
const escapeXml = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');

// Keep literal text out of the tag and attribute matches. Decode it once when reading the value.
const descriptorText = (xml: string) =>
  xml.replace(/<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|&(#(?:x[\da-fA-F]+|\d+));|&#/g, (match, data?: string, ref?: string) => {
    if (match === '&#') throw new Error('processes.xml: malformed character reference');
    if (!ref) return data === undefined ? '' : escapeXml(data);
    const code = ref.startsWith('#x') ? Number.parseInt(ref.slice(2), 16) : Number(ref.slice(1));
    // XML 1.0 Char, including the three permitted control characters.
    if (code === 9 || code === 10 || code === 13 || (code >= 0x20 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd) || (code >= 0x10000 && code <= 0x10ffff)) {
      return escapeXml(String.fromCodePoint(code));
    }
    throw new Error('processes.xml: invalid character reference');
  });
const attrOf = (tag: string, name: string) => {
  const m = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`).exec(tag);
  return m ? decodeXml(m[2] ?? m[3]) : undefined;
};

/**
 * Parses `META-INF/processes.xml`. An empty file declares one archive with default settings, as Camunda 7 does: scan the
 * archive for process definitions.
 */
export function parseProcessesXml(xml: string): ProcessArchiveDeclaration[] {
  const text = descriptorText(xml).trim();
  if (text === '') return [{ resources: [], properties: {} }];
  const archives: ProcessArchiveDeclaration[] = [];
  for (const m of text.matchAll(/<(?:[\w-]+:)?process-archive\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[\w-]+:)?process-archive>)/g)) {
    const inner = m[2] ?? '';
    const element = (tag: string) => [...inner.matchAll(new RegExp(`<(?:[\\w-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${tag}>`, 'g'))].map((x) => decodeXml(x[1]).trim());
    const properties: Record<string, string> = {};
    for (const p of inner.matchAll(/<(?:[\w-]+:)?property\b([^>]*)>([\s\S]*?)<\/(?:[\w-]+:)?property>/g)) {
      const name = attrOf(p[1], 'name');
      if (name) properties[name] = decodeXml(p[2]).trim();
    }
    const engine = element('process-engine')[0];
    archives.push({
      ...(attrOf(m[1], 'name') !== undefined ? { name: attrOf(m[1], 'name') } : {}),
      ...(attrOf(m[1], 'tenantId') !== undefined ? { tenantId: attrOf(m[1], 'tenantId') } : {}),
      ...(engine !== undefined ? { processEngine: engine } : {}),
      resources: element('resource'),
      properties,
    });
  }
  if (!archives.length && !/<(?:[\w-]+:)?process-application\b/.test(text)) throw new Error('processes.xml: not a process application descriptor');
  return archives;
}

export interface ProcessArchive {
  readonly declaration: ProcessArchiveDeclaration;
  readonly resources: readonly string[];
  readonly bundle: Camunda8Bundle;
}

export interface Camunda7ArchiveResult {
  readonly archives: readonly ProcessArchive[];
  readonly diagnostics: readonly ConversionDiagnostic[];
}

const DEPLOYABLE = (name: string) => resourceKind(name) !== 'other';

/** Reads a process application archive: its processes.xml, the declared or scanned resources, and their bundle checks. */
export async function readCamunda7Archive(bytes: Uint8Array, options: { readonly feel: FeelCompiler }): Promise<Camunda7ArchiveResult> {
  const diagnostics = new Diagnostics();
  let entries: ZipEntry[];
  try {
    entries = readZip(bytes);
  } catch (error) {
    diagnostics.error('camunda7.archive-invalid', error instanceof Error ? error.message : String(error));
    return { archives: [], diagnostics: diagnostics.list };
  }
  // A war keeps its classpath under WEB-INF/classes; a jar at its root.
  const descriptor = entries.find((e) => e.name === 'META-INF/processes.xml') ?? entries.find((e) => e.name === 'WEB-INF/classes/META-INF/processes.xml');
  if (!descriptor) {
    diagnostics.error('camunda7.processes-xml-missing', 'the archive has no META-INF/processes.xml');
    return { archives: [], diagnostics: diagnostics.list };
  }
  const root = descriptor.name.slice(0, descriptor.name.length - 'META-INF/processes.xml'.length);
  let declarations: ProcessArchiveDeclaration[];
  try {
    declarations = parseProcessesXml(new TextDecoder('utf-8').decode(descriptor.content));
  } catch (error) {
    diagnostics.error('camunda7.processes-xml-invalid', error instanceof Error ? error.message : String(error));
    return { archives: [], diagnostics: diagnostics.list };
  }
  const classpath = new Map(entries.filter((e) => e.name.startsWith(root)).map((e) => [e.name.slice(root.length), e.content]));
  const archives: ProcessArchive[] = [];
  for (const declaration of declarations) {
    const scan = (declaration.properties.isScanForProcessDefinitions ?? 'true') !== 'false';
    const scanRoot = (declaration.properties.resourceRootPath ?? '').replace(/^(classpath:|pa:)/, '').replace(/^\/+/, '');
    const names = new Set<string>();
    for (const resource of declaration.resources) {
      if (classpath.has(resource)) names.add(resource);
      else diagnostics.error('camunda7.archive-resource-missing', `archive ${declaration.name ?? '(default)'} declares ${resource}, which is not in the archive`);
    }
    if (scan) for (const name of classpath.keys()) if (name.startsWith(scanRoot) && DEPLOYABLE(name)) names.add(name);
    const resources = [...names].sort();
    const bundle = await readCamunda7Deployment(
      resources.map((name) => ({ name, content: classpath.get(name) as Uint8Array })),
      options,
    );
    for (const key of Object.keys(declaration.properties)) {
      if (
        ![
          'isScanForProcessDefinitions',
          'isDeleteUponUndeploy',
          'resourceRootPath',
          'additionalResourceSuffixes',
          'isResumePreviousVersions',
          'resumePreviousBy',
          'isDeployChangedOnly',
        ].includes(key)
      ) {
        diagnostics.info('camunda7.archive-property', `archive property ${key} is kept and has no effect on conversion`);
      }
    }
    archives.push({ declaration, resources, bundle });
  }
  return { archives, diagnostics: diagnostics.list };
}

/** A Camunda 7 multipart deployment: its resources read with Camunda 7 ingest and the shared bundle checks. */
export function readCamunda7Deployment(resources: readonly DeploymentResource[], options: { readonly feel: FeelCompiler }): Promise<Camunda8Bundle> {
  return readBundle(resources, (xml) => ingestCamunda7(xml, options));
}
