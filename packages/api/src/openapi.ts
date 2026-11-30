// The one composed OpenAPI 3.1 document served at /openapi.json. Each surface contributes a fragment: route operations
// registered on the router, plus whole documents (the Temporal part is generated from the pinned temporalio/api
// openapiv3.yaml). Composition refuses a path, operation id or component name defined twice, so two surfaces can never
// silently shadow each other.
import type { RouteDefinition } from './router.js';

export type JsonObject = { [key: string]: unknown };

export interface OpenApiFragment {
  readonly paths?: Readonly<Record<string, JsonObject>>;
  readonly components?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly tags?: readonly JsonObject[];
}

export interface ComposeOptions {
  readonly title: string;
  readonly version: string;
  readonly description?: string;
  readonly routes: readonly RouteDefinition[];
  readonly fragments?: readonly OpenApiFragment[];
}

const SECURITY_SCHEMES = {
  bearer: { type: 'http', scheme: 'bearer', description: 'An OIDC access token or an API key, sent as a Bearer credential on every surface.' },
};

export function composeOpenApi(options: ComposeOptions): JsonObject {
  const paths: Record<string, JsonObject> = {};
  const components: Record<string, Record<string, unknown>> = { securitySchemes: { ...SECURITY_SCHEMES } };
  const operationIds = new Set<string>();
  const tags = new Map<string, JsonObject>();

  const addOperation = (path: string, method: string, operation: JsonObject) => {
    const item = paths[path] ?? {};
    if (method in item) throw new Error(`openapi: ${method.toUpperCase()} ${path} is defined twice`);
    const id = operation.operationId;
    if (typeof id === 'string') {
      if (operationIds.has(id)) throw new Error(`openapi: operationId ${id} is defined twice`);
      operationIds.add(id);
    }
    item[method] = operation;
    paths[path] = item;
  };

  for (const route of options.routes) {
    if (!route.openapi) continue;
    const operation: JsonObject = { operationId: route.operationId, ...route.openapi };
    if (route.auth === 'none') operation.security = [];
    addOperation(route.path, route.method.toLowerCase(), operation);
  }

  for (const fragment of options.fragments ?? []) {
    for (const [path, item] of Object.entries(fragment.paths ?? {})) {
      for (const [method, operation] of Object.entries(item)) {
        if (method === 'parameters' || method === 'summary' || method === 'description') {
          const existing = paths[path] ?? {};
          existing[method] = operation;
          paths[path] = existing;
        } else addOperation(path, method, operation as JsonObject);
      }
    }
    for (const [section, entries] of Object.entries(fragment.components ?? {})) {
      const target = components[section] ?? {};
      for (const [name, value] of Object.entries(entries)) {
        if (name in target) throw new Error(`openapi: component ${section}.${name} is defined twice`);
        target[name] = value;
      }
      components[section] = target;
    }
    for (const tag of fragment.tags ?? []) {
      const name = String(tag.name);
      if (!tags.has(name)) tags.set(name, tag);
    }
  }

  const sortedPaths = Object.fromEntries(
    Object.keys(paths)
      .sort()
      .map((path) => [path, paths[path]]),
  );
  return {
    openapi: '3.1.0',
    info: { title: options.title, version: options.version, ...(options.description ? { description: options.description } : {}) },
    ...(tags.size ? { tags: [...tags.values()] } : {}),
    security: [{ bearer: [] }],
    paths: sortedPaths,
    components,
  };
}
