// Starts the unified server: the HTTP port (every module, including the Temporal /api/v1 proxy) and the Temporal gRPC
// port, sharing one authenticator and namespace mapper.
import type { AddressInfo } from 'node:net';
import { type AuthConfig, type Authenticator, createAuthenticator } from './auth.js';
import { createGateway, type Gateway, type GatewayModule } from './gateway.js';
import type { NamespaceMapper, NamespaceMappingConfig } from './namespaces.js';
import { type RiceFlowModuleOptions, riceFlowModule } from './rice-flow.js';
import { createTemporalGrpcProxy, type TemporalGrpcProxyConfig } from './temporal/grpc-proxy.js';
import { type TemporalHttpConfig, temporalHttpModule } from './temporal/http-proxy.js';

export interface UnifiedServerConfig {
  readonly auth: AuthConfig | Authenticator;
  readonly namespaces?: NamespaceMappingConfig | NamespaceMapper;
  readonly temporal: {
    readonly http: TemporalHttpConfig;
    readonly grpc: Omit<TemporalGrpcProxyConfig, 'authenticator'>;
  };
  /** Ports of the rice-flow native endpoints. */
  readonly riceFlow?: RiceFlowModuleOptions;
  /** Further surfaces (the Camunda-compatible `/v2`, rice-flow native endpoints). */
  readonly modules?: readonly GatewayModule[];
  readonly listen?: {
    readonly host?: string;
    readonly httpPort?: number;
    readonly grpcPort?: number;
  };
}

export interface UnifiedServer {
  readonly gateway: Gateway;
  readonly http: AddressInfo;
  readonly grpcPort: number;
  close(): Promise<void>;
}

export async function startUnifiedServer(config: UnifiedServerConfig): Promise<UnifiedServer> {
  const authenticator = typeof (config.auth as Authenticator).authenticate === 'function' ? (config.auth as Authenticator) : createAuthenticator(config.auth as AuthConfig);
  const gateway = createGateway({
    auth: authenticator,
    ...(config.namespaces ? { namespaces: config.namespaces } : {}),
    modules: [temporalHttpModule(config.temporal.http), riceFlowModule(config.riceFlow), ...(config.modules ?? [])],
  });
  const proxy = createTemporalGrpcProxy({ ...config.temporal.grpc, authenticator });
  const host = config.listen?.host ?? '127.0.0.1';
  const http = await gateway.listen({ host, port: config.listen?.httpPort ?? 0 });
  let grpcPort: number;
  try {
    grpcPort = await proxy.listen({ host, port: config.listen?.grpcPort ?? 0 });
  } catch (error) {
    await gateway.close();
    throw error;
  }
  return {
    gateway,
    http,
    grpcPort,
    async close() {
      await Promise.all([gateway.close(), proxy.close()]);
    },
  };
}
