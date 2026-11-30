// Small HTTP helpers shared by route handlers: bounded body reading and result writing.
import type { IncomingMessage, ServerResponse } from 'node:http';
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
  const body = await readBody(req, maxBytes);
  if (body.length === 0) return undefined;
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw badRequest('request body is not valid JSON');
  }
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
