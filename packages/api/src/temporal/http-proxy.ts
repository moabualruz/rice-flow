// The Temporal HTTP surface: an authenticated reverse proxy to the Temporal frontend's own HTTP API (grpc-gateway), so
// payload JSON shorthand and error shapes are upstream's exactly. Only the `/api/v1` bindings of the pinned protos are
// routed; every other path is refused with a google.rpc.Status 404. The raw path and query are forwarded byte for byte and
// bodies are streamed, except for the one namespace-scoped binding whose namespace travels in the body (RegisterNamespace),
// which is buffered and inspected before forwarding.

import { readFileSync } from 'node:fs';
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { badRequest, GatewayError, GrpcCode, unavailable } from '../errors.js';
import type { GatewayModule } from '../gateway.js';
import { decodeRequestText, readBody } from '../http.js';
import type { OpenApiFragment } from '../openapi.js';
import type { RouteContext, RouteDefinition } from '../router.js';
import { authorizeTemporal, TEMPORAL_POLICY, type TemporalRpcPolicy } from './access.js';

export interface TemporalHttpConfig {
  /** Base URL of the Temporal frontend HTTP API, for example `http://127.0.0.1:7243`. */
  readonly upstream: string;
  /** Headers added to every upstream request (an upstream credential, for example). The client's Authorization is never forwarded. */
  readonly upstreamHeaders?: Readonly<Record<string, string>>;
  /** Upstream response timeout in milliseconds; long polls run about 70 seconds. Defaults to 120000. */
  readonly timeoutMs?: number;
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'authorization',
  'cookie',
]);

function forwardHeaders(headers: IncomingHttpHeaders, extra: Readonly<Record<string, string>>, dropLength: boolean): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name)) continue;
    if (dropLength && name === 'content-length') continue;
    out[name] = value;
  }
  for (const [name, value] of Object.entries(extra)) out[name.toLowerCase()] = value;
  return out;
}

let fragment: OpenApiFragment | undefined;
export function temporalOpenApiFragment(): OpenApiFragment {
  fragment ??= JSON.parse(readFileSync(new URL('../../generated/temporal-openapi.json', import.meta.url), 'utf8')) as OpenApiFragment;
  return fragment;
}

export function temporalHttpModule(config: TemporalHttpConfig): GatewayModule {
  const base = new URL(config.upstream);
  if (base.protocol !== 'http:' && base.protocol !== 'https:') throw new Error('temporal http upstream must be http or https');
  const basePath = base.pathname.replace(/\/$/, '');
  const send = base.protocol === 'https:' ? httpsRequest : httpRequest;
  const extra = config.upstreamHeaders ?? {};
  const timeoutMs = config.timeoutMs ?? 120_000;

  const proxy = (context: RouteContext, body: Buffer | undefined) =>
    new Promise<undefined>((resolve, reject) => {
      const { req, res } = context;
      const query = context.url.search;
      const headers = forwardHeaders(req.headers, extra, body !== undefined);
      if (body !== undefined) headers['content-length'] = String(body.length);
      const upstream = send(
        { protocol: base.protocol, hostname: base.hostname, port: base.port, method: req.method, path: `${basePath}${context.rawPath}${query}`, headers, timeout: timeoutMs },
        (response: IncomingMessage) => {
          for (const [name, value] of Object.entries(response.headers)) if (value !== undefined && !HOP_BY_HOP.has(name)) res.setHeader(name, value);
          res.statusCode = response.statusCode ?? 502;
          response.pipe(res);
          response.on('end', () => resolve(undefined));
          response.on('error', reject);
        },
      );
      upstream.on('timeout', () => upstream.destroy(new GatewayError({ grpcCode: GrpcCode.DEADLINE_EXCEEDED, title: 'Gateway Timeout', detail: 'upstream timed out' })));
      upstream.on('error', (error) => reject(error instanceof GatewayError ? error : unavailable('temporal frontend is unavailable')));
      res.on('close', () => {
        if (!res.writableFinished) upstream.destroy();
      });
      if (body !== undefined) upstream.end(body);
      else req.pipe(upstream);
    });

  const routeFor = (policy: TemporalRpcPolicy, index: number): RouteDefinition => {
    const binding = policy.http[index] as TemporalRpcPolicy['http'][number];
    const pathNamespace = binding.path.includes('{namespace}');
    const bodyNamespace = policy.scope === 'namespace' && !pathNamespace;
    return {
      surface: 'temporal-http',
      method: binding.method,
      path: binding.path,
      operationId: index === 0 ? `Temporal_${policy.rpc}` : `Temporal_${policy.rpc}_${index + 1}`,
      auth: 'required',
      ...(policy.role ? { role: policy.role } : {}),
      authorize: (context) => {
        if (!bodyNamespace) authorizeTemporal(policy, context.principal as NonNullable<RouteContext['principal']>, context.params.namespace);
      },
      handler: async (context) => {
        if (!bodyNamespace) return proxy(context, undefined);
        const body = await readBody(context.req);
        let namespace: unknown;
        try {
          namespace = (JSON.parse(decodeRequestText(body) || '{}') as { namespace?: unknown }).namespace;
        } catch {
          throw badRequest('request body is not valid JSON');
        }
        authorizeTemporal(policy, context.principal as NonNullable<RouteContext['principal']>, typeof namespace === 'string' ? namespace : undefined);
        return proxy(context, body);
      },
    };
  };

  return {
    name: 'temporal-http',
    routes: () => [...TEMPORAL_POLICY.values()].flatMap((policy) => policy.http.map((_, index) => routeFor(policy, index))),
    openapi: () => temporalOpenApiFragment(),
  };
}
