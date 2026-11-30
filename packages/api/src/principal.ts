// The authenticated caller every surface sees (plan contract C9). Roles are ordered: admin includes writer, writer
// includes reader. Namespaces govern the Temporal surfaces; tenants govern the Camunda-compatible surface. The single
// entry `*` grants every namespace or tenant.

export type Role = 'reader' | 'writer' | 'admin';

export const ROLES: readonly Role[] = ['reader', 'writer', 'admin'];

export const ALL = '*';

export interface Principal {
  readonly subject: string;
  readonly roles: readonly Role[];
  readonly namespaces: readonly string[];
  readonly tenants: readonly string[];
}

const RANK: Readonly<Record<Role, number>> = { reader: 1, writer: 2, admin: 3 };

export function isRole(value: unknown): value is Role {
  return value === 'reader' || value === 'writer' || value === 'admin';
}

/** The highest role the principal holds, or undefined when it holds none. */
export function highestRole(principal: Principal): Role | undefined {
  let best: Role | undefined;
  for (const role of principal.roles) if (!best || RANK[role] > RANK[best]) best = role;
  return best;
}

export function hasRole(principal: Principal, required: Role): boolean {
  const best = highestRole(principal);
  return best !== undefined && RANK[best] >= RANK[required];
}

export function canAccessNamespace(principal: Principal, namespace: string): boolean {
  return principal.namespaces.includes(ALL) || principal.namespaces.includes(namespace);
}

export function canAccessTenant(principal: Principal, tenant: string): boolean {
  return principal.tenants.includes(ALL) || principal.tenants.includes(tenant);
}
