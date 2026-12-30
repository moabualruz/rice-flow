// Authorization for the Temporal surfaces (gRPC and /api/v1). The base level of each RPC is the Temporal server's own
// classification (common/api/metadata.go, generated into src/generated/temporal-server-access.ts). ADR 0001 section 10
// then raises destructive and cluster operations to admin; an elevation never lowers a level. An RPC missing from the
// pinned inventory is refused.
import { forbidden, notFound } from '../errors.js';
import { TEMPORAL_RPCS } from '../generated/temporal-rpcs.js';
import { TEMPORAL_SERVER_ACCESS } from '../generated/temporal-server-access.js';
import { decodeRequestText } from '../http.js';
import { ALL, canAccessNamespace, hasRole, type Principal, type Role } from '../principal.js';
import type { TemporalRpc } from './types.js';

export type TemporalScope = 'namespace' | 'cluster';

export interface TemporalAccess {
  readonly scope: TemporalScope;
  /** Null for cluster reads every authenticated principal may call (SDK and CLI connect calls them). */
  readonly role: Role | null;
  /** True when the gateway raised the server's level. */
  readonly elevated: boolean;
}

/** ADR 0001: terminate, reset, batch, deletion of executions and namespaces, search attribute removal, remote clusters. */
export const ADMIN_ELEVATIONS: readonly string[] = [
  'TerminateWorkflowExecution',
  'TerminateActivityExecution',
  'TerminateNexusOperationExecution',
  'ResetWorkflowExecution',
  'StartBatchOperation',
  'StopBatchOperation',
  'DeleteWorkflowExecution',
  'DeleteActivityExecution',
  'DeleteNexusOperationExecution',
  'DeleteNamespace',
  'SoftDeleteNamespace',
  'RemoveSearchAttributes',
  'AddOrUpdateRemoteCluster',
  'RemoveRemoteCluster',
];

const LEVEL_ROLE: Readonly<Record<string, Role>> = { readonly: 'reader', write: 'writer', admin: 'admin' };

function accessFor(rpc: string): TemporalAccess {
  const base = TEMPORAL_SERVER_ACCESS[rpc];
  if (!base) throw new Error(`no access level for ${rpc}`);
  const baseRole = LEVEL_ROLE[base.access] as Role;
  const elevated = ADMIN_ELEVATIONS.includes(rpc) && baseRole !== 'admin';
  const role = elevated ? 'admin' : baseRole;
  return { scope: base.scope, role: base.scope === 'cluster' && role === 'reader' ? null : role, elevated };
}

export interface TemporalRpcPolicy extends TemporalRpc, TemporalAccess {}

/** Every pinned RPC with its access policy, keyed by gRPC method path. */
export const TEMPORAL_POLICY: ReadonlyMap<string, TemporalRpcPolicy> = new Map(TEMPORAL_RPCS.map((rpc) => [rpc.grpcPath, { ...rpc, ...accessFor(rpc.rpc) }]));

export function policyFor(grpcPath: string): TemporalRpcPolicy {
  const policy = TEMPORAL_POLICY.get(grpcPath);
  if (!policy) throw notFound(`unknown method ${grpcPath}`);
  return policy;
}

/** Throws a GatewayError unless the principal may call the RPC on the namespace. */
export function authorizeTemporal(policy: TemporalRpcPolicy, principal: Principal, namespace: string | undefined): void {
  if (policy.role && !hasRole(principal, policy.role)) throw forbidden(`${policy.rpc} requires the ${policy.role} role`);
  if (policy.scope === 'namespace') {
    // A request without a namespace is invalid upstream ("Namespace not set on request."). A principal with access to every
    // namespace gets upstream's own answer; anyone else is refused here.
    if (!namespace) {
      if (!canAccessNamespace(principal, ALL)) throw forbidden(`${policy.rpc} requires a namespace`);
      return;
    }
    if (!canAccessNamespace(principal, namespace)) throw forbidden(`no access to namespace ${namespace}`);
  }
}

/**
 * Reads a top-level length-delimited field from protobuf wire bytes without a schema: the namespace of a request.
 * Returns undefined when the field is absent; throws on malformed bytes. The last occurrence wins, as in protobuf.
 */
export function readStringField(bytes: Uint8Array, field: number): string | undefined {
  let offset = 0;
  let found: string | undefined;
  const varint = (): number => {
    let result = 0;
    let shift = 0;
    for (;;) {
      if (offset >= bytes.length) throw new Error('truncated varint');
      const byte = bytes[offset++] as number;
      if (shift < 49) result += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7;
      if (shift > 63) throw new Error('varint too long');
    }
  };
  while (offset < bytes.length) {
    const key = varint();
    const number = Math.floor(key / 8);
    const wire = key % 8;
    if (wire === 0) varint();
    else if (wire === 1) offset += 8;
    else if (wire === 5) offset += 4;
    else if (wire === 2) {
      const length = varint();
      if (offset + length > bytes.length) throw new Error('truncated field');
      if (number === field) found = decodeRequestText(bytes.subarray(offset, offset + length));
      offset += length;
    } else throw new Error(`unsupported wire type ${wire}`);
    if (offset > bytes.length) throw new Error('truncated field');
  }
  return found;
}
