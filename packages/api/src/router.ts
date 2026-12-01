// Route registration and matching for the HTTP port. Every route belongs to one surface, which decides its error shape.
// Templates use OpenAPI path syntax (`/v2/process-instances/{processInstanceKey}`); a parameter matches exactly one
// non-empty path segment, and at each position a literal segment outranks a parameter, so registration order never
// decides a match. The router authenticates, checks the route's minimum role, runs the route's authorize hook and then
// the handler.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Authenticator } from './auth.js';
import { forbidden, methodNotAllowed, notFound } from './errors.js';
import { hasRole, type Principal, type Role } from './principal.js';

export type Surface = 'camunda' | 'temporal-http' | 'rice-flow' | 'gateway';

export const SURFACE_PREFIXES: readonly (readonly [string, Surface])[] = [
  ['/v2', 'camunda'],
  ['/api/v1', 'temporal-http'],
  ['/rice-flow/v1', 'rice-flow'],
];

export function surfaceOf(pathname: string): Surface {
  for (const [prefix, surface] of SURFACE_PREFIXES) if (pathname === prefix || pathname.startsWith(`${prefix}/`)) return surface;
  return 'gateway';
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface RouteContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  /** Decoded path parameters. */
  readonly params: Readonly<Record<string, string>>;
  /** The undecoded path exactly as the client sent it. */
  readonly rawPath: string;
  readonly principal: Principal | undefined;
  readonly route: RouteDefinition;
}

/** A JSON (or raw) response. A handler that writes to `res` itself (a streaming proxy) returns nothing. */
export interface HandlerResult {
  readonly status: number;
  readonly body?: unknown;
  readonly contentType?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export type RouteHandler = (context: RouteContext) => Promise<HandlerResult | undefined> | HandlerResult | undefined;

export interface RouteDefinition {
  readonly surface: Surface;
  readonly method: HttpMethod;
  readonly path: string;
  readonly operationId: string;
  /** `none` only for public documents such as `/openapi.json`. */
  readonly auth: 'required' | 'none';
  /** Minimum role; omitted means any authenticated principal. */
  readonly role?: Role;
  /** Resource checks beyond the role (namespace or tenant access); throws a GatewayError. */
  readonly authorize?: (context: RouteContext) => void | Promise<void>;
  readonly handler: RouteHandler;
  /** OpenAPI 3.1 operation object for the composed document. */
  readonly openapi?: Readonly<Record<string, unknown>>;
}

interface CompiledRoute {
  readonly definition: RouteDefinition;
  readonly segments: readonly ({ literal: string } | { param: string })[];
}

export interface RouteMatch {
  readonly route: RouteDefinition;
  readonly params: Record<string, string>;
}

function splitPath(path: string): string[] {
  return path.split('/').slice(1);
}

function compile(definition: RouteDefinition): CompiledRoute {
  if (!definition.path.startsWith('/')) throw new Error(`route path must start with /: ${definition.path}`);
  const segments = splitPath(definition.path).map((segment) => {
    const param = /^\{([A-Za-z0-9_.]+)\}$/.exec(segment);
    if (param) return { param: param[1] as string };
    if (segment.includes('{') || segment.includes('}')) throw new Error(`unsupported path template segment: ${segment}`);
    return { literal: segment };
  });
  return { definition, segments };
}

/** Negative when a is more specific than b: compares segment by segment, a literal outranks a parameter. */
function specificity(a: CompiledRoute, b: CompiledRoute): number {
  for (let i = 0; i < Math.min(a.segments.length, b.segments.length); i += 1) {
    const aLiteral = 'literal' in (a.segments[i] as object);
    const bLiteral = 'literal' in (b.segments[i] as object);
    if (aLiteral !== bLiteral) return aLiteral ? -1 : 1;
  }
  return 0;
}

export class Router {
  readonly #routes: CompiledRoute[] = [];
  readonly #keys = new Set<string>();
  readonly #operationIds = new Set<string>();

  add(definition: RouteDefinition): this {
    const compiled = compile(definition);
    const shape = `${definition.method} /${compiled.segments.map((s) => ('literal' in s ? s.literal : '{}')).join('/')}`;
    if (this.#keys.has(shape)) throw new Error(`duplicate route: ${definition.method} ${definition.path}`);
    if (this.#operationIds.has(definition.operationId)) throw new Error(`duplicate operationId: ${definition.operationId}`);
    if (surfaceOf(definition.path) !== definition.surface) throw new Error(`route ${definition.path} is outside the ${definition.surface} surface prefix`);
    this.#keys.add(shape);
    this.#operationIds.add(definition.operationId);
    this.#routes.push(compiled);
    this.#routes.sort(specificity);
    return this;
  }

  addAll(definitions: Iterable<RouteDefinition>): this {
    for (const definition of definitions) this.add(definition);
    return this;
  }

  routes(): readonly RouteDefinition[] {
    return this.#routes.map((route) => route.definition);
  }

  /** The matching route, or a GatewayError: 404 when no template matches the path, 405 when only other methods do. */
  match(method: string, rawPath: string): RouteMatch {
    const segments = splitPath(rawPath);
    let pathMatched = false;
    for (const route of this.#routes) {
      if (route.segments.length !== segments.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < segments.length && ok; i += 1) {
        const want = route.segments[i] as { literal: string } | { param: string };
        const got = segments[i] as string;
        if ('literal' in want) ok = want.literal === got;
        else if (got === '') ok = false;
        else {
          try {
            params[want.param] = decodeURIComponent(got);
          } catch {
            ok = false;
          }
        }
      }
      if (!ok) continue;
      pathMatched = true;
      if (route.definition.method === method) return { route: route.definition, params };
    }
    if (pathMatched) throw methodNotAllowed(`method ${method} is not allowed on this path`);
    throw notFound(`no route for ${method} ${rawPath}`, 'route-not-found');
  }
}

/** Authenticates and authorizes a matched request; returns the principal (undefined for public routes). */
export async function admit(route: RouteDefinition, authenticator: Authenticator, authorization: string | undefined): Promise<Principal | undefined> {
  if (route.auth === 'none') return undefined;
  const principal = await authenticator.authenticate(authorization);
  if (route.role && !hasRole(principal, route.role)) throw forbidden(`operation ${route.operationId} requires the ${route.role} role`);
  return principal;
}
