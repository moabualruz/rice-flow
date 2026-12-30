// The gateway core: one HTTP server for `/v2`, `/api/v1`, `/rice-flow/v1` and `/openapi.json`, one authenticator, one
// namespace mapper and one composed OpenAPI document. Surfaces plug in as modules that contribute routes and OpenAPI
// fragments; the gRPC port is a separate listener that shares the same authenticator.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type AuthConfig, type Authenticator, createAuthenticator } from './auth.js';
import { type ErrorRenderer, renderProblemDetail, renderRpcStatus, toGatewayError } from './errors.js';
import { writeResult } from './http.js';
import { createNamespaceMapper, type NamespaceMapper, type NamespaceMappingConfig } from './namespaces.js';
import { composeOpenApi, type JsonObject, type OpenApiFragment } from './openapi.js';
import { admit, type RouteDefinition, type RouteHandler, Router, type Surface, surfaceOf } from './router.js';

/** The gateway release version, sent on every response in the version header. Equal to the package version (tested). */
export const GATEWAY_VERSION = '0.1.12';
export const VERSION_HEADER = 'x-rice-flow-gateway-version';

export interface ModuleContext {
  readonly authenticator: Authenticator;
  readonly namespaces: NamespaceMapper;
  readonly version: string;
}

export interface GatewayModule {
  readonly name: string;
  routes(context: ModuleContext): Iterable<RouteDefinition>;
  openapi?(context: ModuleContext): OpenApiFragment;
  /** Error renderer for the module's surface, replacing the default. */
  readonly errorRenderer?: { readonly surface: Surface; readonly render: ErrorRenderer };
}

export interface GatewayConfig {
  /** An auth configuration, or a ready authenticator (shared with the gRPC listener). */
  readonly auth: AuthConfig | Authenticator;
  readonly namespaces?: NamespaceMappingConfig | NamespaceMapper;
  readonly modules?: readonly GatewayModule[];
  readonly version?: string;
  /** An error no module turned into an answer; the caller only learns "internal gateway error". */
  readonly onError?: (error: unknown) => void;
}

export interface ListenOptions {
  readonly port?: number;
  readonly host?: string;
}

export interface Gateway {
  readonly router: Router;
  readonly authenticator: Authenticator;
  readonly namespaces: NamespaceMapper;
  readonly version: string;
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
  openapi(): JsonObject;
  listen(options?: ListenOptions): Promise<AddressInfo>;
  close(): Promise<void>;
}

const isAuthenticator = (value: AuthConfig | Authenticator): value is Authenticator => typeof (value as Authenticator).authenticate === 'function';
const isMapper = (value: NamespaceMappingConfig | NamespaceMapper): value is NamespaceMapper => typeof (value as NamespaceMapper).namespaceForTenant === 'function';

export function createGateway(config: GatewayConfig): Gateway {
  const version = config.version ?? GATEWAY_VERSION;
  const authenticator = isAuthenticator(config.auth) ? config.auth : createAuthenticator(config.auth);
  const namespaces = config.namespaces && isMapper(config.namespaces) ? config.namespaces : createNamespaceMapper(config.namespaces ?? {});
  const context: ModuleContext = { authenticator, namespaces, version };
  const router = new Router();
  const renderers: Record<Surface, ErrorRenderer> = {
    camunda: renderProblemDetail,
    'temporal-http': renderRpcStatus,
    'rice-flow': renderProblemDetail,
    gateway: renderProblemDetail,
  };
  const fragments: OpenApiFragment[] = [];
  const modules = config.modules ?? [];

  for (const module of modules) {
    router.addAll(module.routes(context));
    if (module.openapi) fragments.push(module.openapi(context));
    if (module.errorRenderer) renderers[module.errorRenderer.surface] = module.errorRenderer.render;
  }

  let document: JsonObject | undefined;
  const openapi = (): JsonObject => {
    document ??= composeOpenApi({
      title: 'rice-flow unified API',
      version,
      description:
        'Camunda-compatible orchestration (/v2), the Temporal HTTP API (/api/v1), rice-flow native endpoints (/rice-flow/v1); the Temporal gRPC services are served on a separate port.',
      routes: router.routes(),
      fragments,
    });
    return document;
  };

  const serveOpenApi: RouteHandler = () => ({ status: 200, body: openapi() });
  router.add({ surface: 'gateway', method: 'GET', path: '/openapi.json', operationId: 'getOpenApiDocument', auth: 'none', handler: serveOpenApi });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const target = req.url ?? '/';
    const queryAt = target.indexOf('?');
    const rawPath = queryAt === -1 ? target : target.slice(0, queryAt);
    const surface = surfaceOf(rawPath);
    res.setHeader(VERSION_HEADER, version);
    try {
      const url = new URL(target, 'http://gateway.invalid');
      const { route, params } = router.match(req.method ?? 'GET', rawPath);
      const authorization = req.headers.authorization;
      const principal = await admit(route, authenticator, authorization);
      const routeContext = { req, res, url, params, rawPath, principal, route };
      if (route.authorize) await route.authorize(routeContext);
      const result = await route.handler(routeContext);
      if (result) writeResult(res, result);
    } catch (error) {
      const gatewayError = toGatewayError(error);
      if (gatewayError !== error) config.onError?.(error);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const rendered = renderers[surface](gatewayError, rawPath, req.method ?? 'GET');
      writeResult(res, { status: rendered.status, body: rendered.body, contentType: rendered.contentType, headers: rendered.headers });
    }
  }

  let server: Server | undefined;
  return {
    router,
    authenticator,
    namespaces,
    version,
    handle,
    openapi,
    async listen(options = {}) {
      if (server) throw new Error('gateway is already listening');
      const created = createServer((req, res) => {
        void handle(req, res);
      });
      server = created;
      await new Promise<void>((resolve, reject) => {
        created.once('error', reject);
        created.listen(options.port ?? 0, options.host ?? '127.0.0.1', () => {
          created.off('error', reject);
          resolve();
        });
      });
      return created.address() as AddressInfo;
    },
    async close() {
      const current = server;
      server = undefined;
      if (!current) return;
      current.closeAllConnections();
      await new Promise<void>((resolve, reject) => current.close((error) => (error ? reject(error) : resolve())));
    },
  };
}
