// The one auth layer for every surface: an `Authorization: Bearer <credential>` header (HTTP) or `authorization` metadata
// (gRPC) carrying either an OIDC access token (a JWS, verified against the issuer's key set) or an API key (compared by
// sha256 digest; the gateway never stores key values). Both resolve to a Principal. Missing or unknown credentials fail
// closed; anonymous access exists only when the configuration names an explicit anonymous principal.
import { createHash, timingSafeEqual } from 'node:crypto';
import { createLocalJWKSet, createRemoteJWKSet, errors, type JSONWebKeySet, type JWTPayload, type JWTVerifyGetKey, jwtVerify } from 'jose';
import { unauthenticated, unavailable } from './errors.js';
import { isRole, type Principal, type Role } from './principal.js';

export interface ApiKeyEntry {
  /** Lowercase hex sha256 of the key value. */
  readonly sha256: string;
  readonly principal: Principal;
}

export interface OidcClaimNames {
  readonly subject?: string;
  readonly roles?: string;
  readonly namespaces?: string;
  readonly tenants?: string;
}

export interface OidcConfig {
  readonly issuer: string;
  readonly audience: string | readonly string[];
  /** The issuer's JWKS endpoint, or an inline key set (tests, air-gapped deployments). */
  readonly jwksUrl?: string;
  readonly jwks?: JSONWebKeySet;
  readonly claims?: OidcClaimNames;
  /** Maps identity-provider role names to gateway roles; names already equal to a gateway role map to themselves. */
  readonly roleMap?: Readonly<Record<string, Role>>;
  readonly algorithms?: readonly string[];
  readonly clockToleranceSeconds?: number;
}

export interface AuthConfig {
  readonly apiKeys?: readonly ApiKeyEntry[];
  readonly oidc?: OidcConfig;
  /** Development only: the principal used when a request has no credential. Absent means a credential is required. */
  readonly anonymous?: Principal;
}

export interface Authenticator {
  /** Resolves the Authorization header (or gRPC `authorization` metadata) value to a principal; throws a GatewayError. */
  authenticate(authorization: string | undefined): Promise<Principal>;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

const DEFAULT_CLAIMS: Required<OidcClaimNames> = { subject: 'sub', roles: 'roles', namespaces: 'namespaces', tenants: 'tenants' };

function claimList(payload: JWTPayload, name: string): string[] {
  const value = name.split('.').reduce<unknown>((node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined), payload);
  if (typeof value === 'string') return value.split(/[\s,]+/).filter(Boolean);
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  return [];
}

export function principalFromClaims(payload: JWTPayload, oidc: Pick<OidcConfig, 'claims' | 'roleMap'>): Principal {
  const names = { ...DEFAULT_CLAIMS, ...oidc.claims };
  const subjectValue = (payload as Record<string, unknown>)[names.subject];
  if (typeof subjectValue !== 'string' || subjectValue === '') throw unauthenticated('token has no subject');
  const roles = new Set<Role>();
  for (const raw of claimList(payload, names.roles)) {
    const mapped = oidc.roleMap?.[raw] ?? (isRole(raw) ? raw : undefined);
    if (mapped) roles.add(mapped);
  }
  return {
    subject: subjectValue,
    roles: [...roles],
    namespaces: claimList(payload, names.namespaces),
    tenants: claimList(payload, names.tenants),
  };
}

/** The key set could not be read: no answer, not 200, or no key set. It says nothing about the token. */
const KEY_SET_FAILURES = new Set([errors.JOSEError.code, errors.JWKSTimeout.code, errors.JWKSInvalid.code]);
const keySetFailed = (error: unknown): boolean => !(error instanceof errors.JOSEError) || KEY_SET_FAILURES.has(error.code);

const JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export function createAuthenticator(config: AuthConfig): Authenticator {
  const keys = (config.apiKeys ?? []).map((entry) => {
    if (!/^[0-9a-f]{64}$/.test(entry.sha256)) throw new Error('api key entries need a lowercase hex sha256 digest');
    return { digest: Buffer.from(entry.sha256, 'hex'), principal: entry.principal };
  });
  let keySet: JWTVerifyGetKey | undefined;
  const oidc = config.oidc;
  if (oidc) {
    if (oidc.jwks) keySet = createLocalJWKSet(oidc.jwks);
    else if (oidc.jwksUrl) keySet = createRemoteJWKSet(new URL(oidc.jwksUrl));
    else throw new Error('oidc needs jwksUrl or jwks');
  }

  return {
    async authenticate(authorization) {
      if (authorization === undefined || authorization === '') {
        if (config.anonymous) return config.anonymous;
        throw unauthenticated();
      }
      const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization);
      if (!match) throw unauthenticated('authorization must be a Bearer credential');
      const credential = match[1] as string;
      if (oidc && keySet && JWS.test(credential)) {
        let payload: JWTPayload;
        try {
          ({ payload } = await jwtVerify(credential, keySet, {
            issuer: oidc.issuer,
            audience: typeof oidc.audience === 'string' ? oidc.audience : [...oidc.audience],
            algorithms: oidc.algorithms ? [...oidc.algorithms] : undefined,
            clockTolerance: oidc.clockToleranceSeconds ?? 0,
          }));
        } catch (error) {
          if (keySetFailed(error)) throw unavailable('the keys of the token issuer cannot be read');
          throw unauthenticated('invalid token');
        }
        return principalFromClaims(payload, oidc);
      }
      const digest = createHash('sha256').update(credential, 'utf8').digest();
      for (const key of keys) if (timingSafeEqual(key.digest, digest)) return key.principal;
      throw unauthenticated();
    },
  };
}
