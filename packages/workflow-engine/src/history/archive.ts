import { canonicalJson, MODEL_BOUNDS, sha256Hex } from '@moabualruz/rice-flow-model';
import type { ExecutionIdentity } from '../interpreter/contracts.js';
import { InterpreterFault } from '../interpreter/contracts.js';
import { utf8Bytes } from '../model/values.js';

export type ArchiveKind = 'workflow-model' | 'execution-bundle' | 'checkpoint';
export interface ArchiveChunk {
  readonly archiveId: string;
  readonly index: number;
  readonly text: string;
  readonly sha256: string;
}
export interface ArchiveDescriptor {
  readonly version: 'rice-flow-workflow-archive-v1';
  readonly id: string;
  readonly kind: ArchiveKind;
  readonly identity: ExecutionIdentity;
  readonly payloadSha256: string;
  readonly bytes: number;
  readonly chunkSha256: readonly string[];
  readonly evidenceRef: string;
}
export interface ArchiveRead {
  readonly descriptor: ArchiveDescriptor;
  readonly read: (descriptor: ArchiveDescriptor, index: number) => Promise<ArchiveChunk>;
}
export interface ArchiveWriter {
  begin(input: {
    readonly identity: ExecutionIdentity;
    readonly kind: ArchiveKind;
    readonly payloadSha256: string;
    readonly bytes: number;
    readonly chunkSha256: readonly string[];
  }): Promise<{ readonly uploadRef: string; readonly evidenceRef: string }>;
  stage(input: { readonly uploadRef: string; readonly index: number; readonly text: string; readonly sha256: string }): Promise<{ readonly evidenceRef: string }>;
  seal(input: { readonly uploadRef: string }): Promise<ArchiveDescriptor>;
}
export const ARCHIVE_CHUNK_BYTES = 16384;
export const archiveLimit = (kind: ArchiveKind) =>
  kind === 'workflow-model'
    ? MODEL_BOUNDS['workflow.model.maxSemanticJsonBytes']
    : kind === 'checkpoint'
      ? MODEL_BOUNDS['workflow.execution.continueAsNewAtHistoryBytes']
      : MODEL_BOUNDS['workflow.model.maxSemanticJsonBytes'] * MODEL_BOUNDS['workflow.model.maxNodes'];
function invalid(): never {
  throw new InterpreterFault('validation', 'workflow.archive-integrity-or-scope');
}
export function splitArchive(
  value: unknown,
  kind: ArchiveKind,
): { readonly text: string; readonly chunks: readonly string[]; readonly bytes: number; readonly payloadSha256: string; readonly chunkSha256: readonly string[] } {
  const text = canonicalJson(value),
    bytes = utf8Bytes(text);
  if (bytes > archiveLimit(kind)) invalid();
  const chunks: string[] = [];
  let current = '',
    size = 0;
  for (const char of text) {
    const n = utf8Bytes(char);
    if (size + n > ARCHIVE_CHUNK_BYTES) {
      chunks.push(current);
      current = '';
      size = 0;
    }
    current += char;
    size += n;
  }
  if (current) chunks.push(current);
  return { text, chunks, bytes, payloadSha256: sha256Hex(text), chunkSha256: chunks.map(sha256Hex) };
}
export function requireArchive(descriptor: ArchiveDescriptor, identity: ExecutionIdentity, kind: ArchiveKind): void {
  if (
    descriptor.version !== 'rice-flow-workflow-archive-v1' ||
    descriptor.kind !== kind ||
    canonicalJson(descriptor.identity) !== canonicalJson(identity) ||
    !descriptor.id ||
    !descriptor.evidenceRef ||
    !/^[a-f0-9]{64}$/.test(descriptor.payloadSha256) ||
    !Number.isSafeInteger(descriptor.bytes) ||
    descriptor.bytes < 1 ||
    descriptor.bytes > archiveLimit(kind) ||
    descriptor.chunkSha256.length < 1 ||
    descriptor.chunkSha256.length > Math.ceil(archiveLimit(kind) / ARCHIVE_CHUNK_BYTES) + 1 ||
    descriptor.chunkSha256.some((s) => !/^[a-f0-9]{64}$/.test(s))
  )
    invalid();
}
export async function readArchivedJson<A>(descriptor: ArchiveDescriptor, identity: ExecutionIdentity, kind: ArchiveKind, read: ArchiveRead['read']): Promise<A> {
  requireArchive(descriptor, identity, kind);
  const pieces: string[] = [];
  let bytes = 0;
  for (let index = 0; index < descriptor.chunkSha256.length; index++) {
    const chunk = await read(descriptor, index);
    if (
      chunk.archiveId !== descriptor.id ||
      chunk.index !== index ||
      chunk.sha256 !== descriptor.chunkSha256[index] ||
      sha256Hex(chunk.text) !== chunk.sha256 ||
      utf8Bytes(chunk.text) > ARCHIVE_CHUNK_BYTES
    )
      invalid();
    bytes += utf8Bytes(chunk.text);
    if (bytes > descriptor.bytes) invalid();
    pieces.push(chunk.text);
  }
  const text = pieces.join('');
  if (bytes !== descriptor.bytes || sha256Hex(text) !== descriptor.payloadSha256) invalid();
  try {
    const value: unknown = JSON.parse(text);
    if (canonicalJson(value) !== text) invalid();
    return value as A;
  } catch {
    invalid();
  }
}
export async function writeArchivedJson(identity: ExecutionIdentity, kind: ArchiveKind, value: unknown, writer: ArchiveWriter): Promise<ArchiveDescriptor> {
  const packed = splitArchive(value, kind),
    begun = await writer.begin({ identity, kind, payloadSha256: packed.payloadSha256, bytes: packed.bytes, chunkSha256: packed.chunkSha256 });
  if (!begun.uploadRef || !begun.evidenceRef) invalid();
  for (let index = 0; index < packed.chunks.length; index++) {
    const staged = await writer.stage({ uploadRef: begun.uploadRef, index, text: packed.chunks[index]!, sha256: packed.chunkSha256[index]! });
    if (!staged.evidenceRef) invalid();
  }
  const descriptor = await writer.seal({ uploadRef: begun.uploadRef });
  requireArchive(descriptor, identity, kind);
  if (descriptor.payloadSha256 !== packed.payloadSha256 || descriptor.bytes !== packed.bytes || canonicalJson(descriptor.chunkSha256) !== canonicalJson(packed.chunkSha256))
    invalid();
  return descriptor;
}
