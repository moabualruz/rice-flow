# @moabualruz/rice-flow-api

The rice-flow unified API gateway (ADR 0001 section 10, plan contract C9). One HTTP port serves:

| Surface | Prefix | Error shape |
| --- | --- | --- |
| Camunda-compatible orchestration | `/v2` | RFC 9457 problem detail |
| Temporal HTTP API | `/api/v1` | `google.rpc.Status` JSON |
| rice-flow native | `/rice-flow/v1` | RFC 9457 problem detail |
| Composed OpenAPI 3.1 document | `/openapi.json` (public) | |

The Temporal gRPC services are served on a separate port with the same authenticator.

## Gateway core

- `createGateway({ auth, namespaces, modules })` builds the server. Each surface is a `GatewayModule` that contributes
  routes and an OpenAPI fragment; composition refuses duplicate paths, operation ids and component names.
- Auth: one `Authorization: Bearer <credential>` layer. A JWS is verified as an OIDC access token against the configured
  issuer, audience and key set, and its claims (`sub`, `roles`, `namespaces`, `tenants`, names configurable) map to a
  `Principal { subject, roles, namespaces, tenants }`. Any other credential is an API key, matched by sha256 digest. A
  request without a credential is refused unless the configuration names an explicit anonymous principal (development only).
- Roles are ordered `reader` < `writer` < `admin`. A route declares its minimum role and may add resource checks.
- Tenants map to Temporal namespaces (ADR 0001 owner default): `<default>` maps to the default namespace, others to an
  explicit entry or `<prefix><tenantId>`.
- Every response carries `x-rice-flow-gateway-version`.

## Sources

Accessed 2026-11-30.

- RFC 9457 problem details: https://www.rfc-editor.org/rfc/rfc9457
- grpc-gateway HTTP status mapping (`HTTPStatusFromCode`): https://github.com/grpc-ecosystem/grpc-gateway/blob/main/runtime/errors.go
- google.rpc.Status and codes: https://github.com/googleapis/googleapis/blob/master/google/rpc/code.proto
- jose (JWS verification and JWKS): https://github.com/panva/jose
- Camunda tenant ids: https://docs.camunda.io/docs/components/concepts/multi-tenancy/
