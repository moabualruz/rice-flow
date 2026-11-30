// How the harness gets a running unified server. In order:
//   1. RICE_FLOW_E2E_HTTP_URL and RICE_FLOW_E2E_GRPC_ADDRESS name a server started elsewhere; it must accept the admin
//      and reader API keys given in RICE_FLOW_E2E_ADMIN_KEY and RICE_FLOW_E2E_READER_KEY.
//   2. `@moabualruz/rice-flow-api` exports startUnifiedServer (U16, packages/api/src/serve.ts). The harness maps its
//      UnifiedServerOptions onto that config (auth, Temporal HTTP and gRPC upstreams, listen) and passes the store, search
//      backend and workers fields alongside for the /v2 wiring (U15, U12); the result is normalized to httpUrl and
//      grpcAddress. It starts once per search backend.
// Otherwise every scenario reports blocked with the reason, which counts as not passing.
import { createHash, randomBytes } from 'node:crypto';
import type { SearchBackend } from './config.js';
import type { Environment } from './environment.js';

export interface HarnessPrincipal {
  readonly subject: string;
  readonly roles: readonly ('reader' | 'writer' | 'admin')[];
  readonly namespaces: readonly string[];
  readonly tenants: readonly string[];
}

/** What the harness asks of a server; toApiConfig maps it onto the rice-flow-api config. */
export interface UnifiedServerOptions {
  readonly temporal: Environment['temporal'];
  readonly store: { readonly postgres: { readonly url: string } };
  readonly search: { readonly backend: 'postgres' } | { readonly backend: 'opensearch'; readonly url: string };
  /** The gateway AuthConfig: API keys by sha256 digest with their principals. */
  readonly auth: { readonly apiKeys: readonly { readonly sha256: string; readonly principal: HarnessPrincipal }[] };
  /** Port 0 means an ephemeral port; the result reports the bound addresses. */
  readonly listen: { readonly host: string; readonly httpPort: number; readonly grpcPort: number };
  /** Run the BPMN workers, job broker, correlation router, signal broadcaster and projection writer in-process. */
  readonly workers: boolean;
}

export interface RunningUnifiedServer {
  /** Base URL without a trailing slash; surfaces live under /v2, /api/v1 and /rice-flow/v1. */
  readonly httpUrl: string;
  /** host:port of the Temporal gRPC proxy. */
  readonly grpcAddress: string;
  close(): Promise<void>;
}

export type StartUnifiedServer = (options: UnifiedServerOptions) => Promise<RunningUnifiedServer>;

export interface HarnessKeys {
  readonly admin: string;
  readonly reader: string;
}

export const newKeys = (): HarnessKeys => ({ admin: `rfe2e-admin-${randomBytes(18).toString('hex')}`, reader: `rfe2e-reader-${randomBytes(18).toString('hex')}` });

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

export function serverOptions(env: Environment, backend: SearchBackend, keys: HarnessKeys): UnifiedServerOptions {
  if (backend === 'opensearch' && !env.opensearch) throw new Error('opensearch backend requested without an OpenSearch container');
  return {
    temporal: env.temporal,
    store: { postgres: env.postgres },
    search: backend === 'opensearch' && env.opensearch ? { backend, url: env.opensearch.url } : { backend: 'postgres' },
    auth: {
      apiKeys: [
        { sha256: sha256(keys.admin), principal: { subject: 'e2e-admin', roles: ['admin'], namespaces: ['*'], tenants: ['*'] } },
        { sha256: sha256(keys.reader), principal: { subject: 'e2e-reader', roles: ['reader'], namespaces: ['*'], tenants: ['*'] } },
      ],
    },
    // 0.0.0.0 so the Temporal CLI and UI containers reach the gateway through host.docker.internal.
    listen: { host: '0.0.0.0', httpPort: 0, grpcPort: 0 },
    workers: true,
  };
}

export type ServerSource =
  | { readonly kind: 'external'; readonly httpUrl: string; readonly grpcAddress: string; readonly keys: HarnessKeys }
  | { readonly kind: 'in-process'; readonly start: StartUnifiedServer; readonly keys: HarnessKeys }
  | { readonly kind: 'unavailable'; readonly reason: string; readonly keys: HarnessKeys };

/** Picks the server source; `load` imports the API package (injectable for tests). */
export async function resolveServerSource(
  env: NodeJS.ProcessEnv = process.env,
  load: () => Promise<Record<string, unknown>> = () => import('@moabualruz/rice-flow-api' as string),
): Promise<ServerSource> {
  const httpUrl = env.RICE_FLOW_E2E_HTTP_URL;
  const grpcAddress = env.RICE_FLOW_E2E_GRPC_ADDRESS;
  if (httpUrl || grpcAddress) {
    const admin = env.RICE_FLOW_E2E_ADMIN_KEY;
    const reader = env.RICE_FLOW_E2E_READER_KEY;
    if (!httpUrl || !grpcAddress || !admin || !reader) {
      return {
        kind: 'unavailable',
        reason: 'an external server needs RICE_FLOW_E2E_HTTP_URL, RICE_FLOW_E2E_GRPC_ADDRESS, RICE_FLOW_E2E_ADMIN_KEY and RICE_FLOW_E2E_READER_KEY',
        keys: newKeys(),
      };
    }
    return { kind: 'external', httpUrl: httpUrl.replace(/\/+$/, ''), grpcAddress, keys: { admin, reader } };
  }
  const keys = newKeys();
  let api: Record<string, unknown>;
  try {
    api = await load();
  } catch (error) {
    return { kind: 'unavailable', reason: `@moabualruz/rice-flow-api could not be loaded: ${error instanceof Error ? error.message : String(error)}`, keys };
  }
  if (typeof api.startUnifiedServer !== 'function') {
    return { kind: 'unavailable', reason: '@moabualruz/rice-flow-api does not export startUnifiedServer yet (U16)', keys };
  }
  const startApi = api.startUnifiedServer as (config: Record<string, unknown>) => Promise<unknown>;
  return { kind: 'in-process', start: async (options) => normalizeServer(await startApi(toApiConfig(options)), options.listen.host), keys };
}

/** The rice-flow-api UnifiedServerConfig for the harness options; extra fields carry what the /v2 wiring needs. */
export function toApiConfig(options: UnifiedServerOptions): Record<string, unknown> {
  return {
    auth: options.auth,
    temporal: { http: { upstream: options.temporal.httpAddress }, grpc: { upstream: options.temporal.grpcAddress } },
    listen: options.listen,
    store: options.store,
    search: options.search,
    workers: options.workers,
  };
}

/** Accepts the harness shape ({ httpUrl, grpcAddress }) or the rice-flow-api shape ({ http: AddressInfo, grpcPort }). */
export function normalizeServer(server: unknown, listenHost: string): RunningUnifiedServer {
  const value = server as { httpUrl?: string; grpcAddress?: string; http?: { port: number }; grpcPort?: number; close(): Promise<void> };
  const host = listenHost === '0.0.0.0' || listenHost === '::' ? '127.0.0.1' : listenHost;
  const httpUrl = value.httpUrl ?? (value.http ? `http://${host}:${value.http.port}` : undefined);
  const grpcAddress = value.grpcAddress ?? (value.grpcPort ? `${host}:${value.grpcPort}` : undefined);
  if (!httpUrl || !grpcAddress || typeof value.close !== 'function')
    throw new Error('startUnifiedServer returned neither { httpUrl, grpcAddress } nor { http, grpcPort } with close()');
  return { httpUrl: httpUrl.replace(/\/+$/, ''), grpcAddress, close: () => value.close() };
}
