// Small HTTP helpers shared by route handlers: bounded body reading and result writing.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { parseNumber } from '@moabualruz/rice-flow-feel';
import { badRequest, GatewayError, GrpcCode } from './errors.js';
import type { HandlerResult } from './router.js';

export const DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024;

export async function readBody(req: IncomingMessage, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    size += buffer.length;
    if (size > maxBytes) throw new GatewayError({ grpcCode: GrpcCode.RESOURCE_EXHAUSTED, title: 'Payload Too Large', detail: 'request body is too large', status: 413 });
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

export async function readJson(req: IncomingMessage, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<unknown> {
  return parseRequestJson(await readBody(req, maxBytes), 'request body is not valid JSON');
}

// The evaluator reads numbers back from String(value). Compare that decimal to the
// original token, including underflow beyond the evaluator's own decimal range.
function preservesNumber(value: number, source: string): boolean {
  if (!Number.isFinite(value)) return false;
  if (source === String(value)) return true;
  if (value === 0) return /^-?0(?:\.0+)?(?:e|$)/i.test(source);
  // Whole numbers must match the exact integer or the double's shortest or 17-digit decimal spelling, while fractions may use up to 17 significant digits.
  const token = parseNumber(source)?.d;
  if (!token) return false;
  if (token.eq(String(value))) return true;
  if (token.isInteger()) return token.eq(BigInt(value).toString()) || token.eq(value.toPrecision(17));
  return source.replace(/e.*|[-.]/gi, '').replace(/^0+/, '').length <= 17;
}

// Keep a leading BOM in the text, as Buffer.toString did. JSON.parse rejects it.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function decodeRequestText(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes);
  } catch {
    throw badRequest('Failed to read request');
  }
}

export function parseRequestJson(body: Buffer, malformed: string): unknown {
  if (body.length === 0) return undefined;
  let parent: object | undefined;
  const path: string[] = [];
  let parsed: unknown;
  try {
    // Revivers visit children first. Follow the first lossy value up to the root.
    parsed = JSON.parse(decodeRequestText(body), function (this: object, key, value: unknown, context?: { source?: string }) {
      if (parent ? value === parent : typeof value === 'number' && !preservesNumber(value, context?.source ?? '')) {
        path.push(Array.isArray(this) ? `[${key}]` : `.${key}`);
        parent = this;
      }
      return value;
    });
  } catch {
    throw badRequest(malformed);
  }
  if (parent) throw badRequest(`Request property [$${path.slice(0, -1).reverse().join('')}] would lose numeric precision`);
  return parsed;
}

export function writeResult(res: ServerResponse, result: HandlerResult): void {
  let payload: Buffer | undefined;
  let contentType = result.contentType;
  if (result.body === undefined) payload = undefined;
  else if (Buffer.isBuffer(result.body)) payload = result.body;
  else if (typeof result.body === 'string') payload = Buffer.from(result.body, 'utf8');
  else {
    payload = Buffer.from(JSON.stringify(result.body), 'utf8');
    contentType ??= 'application/json';
  }
  for (const [name, value] of Object.entries(result.headers ?? {})) res.setHeader(name, value);
  if (contentType) res.setHeader('content-type', contentType);
  if (payload) res.setHeader('content-length', payload.length);
  res.statusCode = result.status;
  res.end(payload);
}
