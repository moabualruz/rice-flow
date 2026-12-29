// Tenant and namespace mapping (ADR 0001 owner default: one Temporal namespace per Camunda tenant). The Camunda default
// tenant id is `<default>`; it maps to the configured default namespace. Every other tenant maps to an explicit entry, or
// to `<prefix><tenantId>` when no entry exists.
import { badRequest, forbidden } from './errors.js';
import { canAccessTenant, type Principal } from './principal.js';

export const DEFAULT_TENANT = '<default>';

export interface NamespaceMappingConfig {
  /** Namespace of the `<default>` tenant. Defaults to `default`. */
  readonly defaultNamespace?: string;
  /** Explicit tenant to namespace entries. */
  readonly tenants?: Readonly<Record<string, string>>;
  /** Prefix for tenants without an entry. Defaults to the empty string (the namespace equals the tenant id). */
  readonly prefix?: string;
}

export interface NamespaceMapper {
  namespaceForTenant(tenantId: string | undefined): string;
  tenantForNamespace(namespace: string): string | undefined;
  /** Checks the principal may use the tenant and returns its namespace; throws a GatewayError otherwise. */
  authorizeTenant(principal: Principal, tenantId: string | undefined): string;
}

const TENANT_ID = /^(<default>|[A-Za-z0-9_.-]{1,31})$/;
const NAMESPACE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;

export function createNamespaceMapper(config: NamespaceMappingConfig = {}): NamespaceMapper {
  const defaultNamespace = config.defaultNamespace ?? 'default';
  const prefix = config.prefix ?? '';
  const explicit = new Map(Object.entries(config.tenants ?? {}));
  const reverse = new Map<string, string>([[defaultNamespace, DEFAULT_TENANT]]);
  for (const [tenant, namespace] of explicit) {
    if (!NAMESPACE.test(namespace)) throw new Error(`invalid namespace for tenant ${tenant}`);
    if (reverse.has(namespace)) throw new Error(`namespace ${namespace} is mapped to more than one tenant`);
    reverse.set(namespace, tenant);
  }

  const namespaceForTenant = (tenantId: string | undefined): string => {
    const tenant = tenantId ?? DEFAULT_TENANT;
    if (!TENANT_ID.test(tenant)) throw badRequest(`invalid tenant id`);
    if (tenant === DEFAULT_TENANT) return defaultNamespace;
    const namespace = explicit.get(tenant) ?? `${prefix}${tenant}`;
    const owner = reverse.get(namespace);
    if (owner !== undefined && owner !== tenant) throw badRequest(`namespace ${namespace} is already mapped to tenant ${owner}, cannot map tenant ${tenant}`);
    return namespace;
  };

  return {
    namespaceForTenant,
    tenantForNamespace(namespace) {
      const known = reverse.get(namespace);
      if (known) return known;
      if (prefix && namespace.startsWith(prefix)) {
        const tenant = namespace.slice(prefix.length);
        return TENANT_ID.test(tenant) && !explicit.has(tenant) ? tenant : undefined;
      }
      return prefix === '' && TENANT_ID.test(namespace) && !explicit.has(namespace) ? namespace : undefined;
    },
    authorizeTenant(principal, tenantId) {
      const tenant = tenantId ?? DEFAULT_TENANT;
      const namespace = namespaceForTenant(tenant);
      if (!canAccessTenant(principal, tenant)) throw forbidden(`no access to tenant ${tenant}`);
      return namespace;
    },
  };
}
