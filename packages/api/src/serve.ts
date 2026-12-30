// Starts the unified server: the HTTP port (every module, including the Temporal /api/v1 proxy) and the Temporal gRPC
// port, sharing one authenticator and namespace mapper.
import { existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { bpmnCompilerLanguages, SEARCH_ATTRIBUTES } from '@moabualruz/rice-flow-bpmn-temporal';
import { createBpmnCompiler, createDmnDecisionEvaluator, createDmnReader, createRuntimeServices } from '@moabualruz/rice-flow-runtime-services';
import { createRuntimeActivities, createTemporalCompletion, createTemporalGateway, createTemporalSchedules } from '@moabualruz/rice-flow-runtime-services/temporal';
import { createOpenSearchBackend } from '@moabualruz/rice-flow-store/opensearch';
import { createPostgresStore } from '@moabualruz/rice-flow-store/postgres';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { type AuthConfig, type Authenticator, createAuthenticator } from './auth.js';
import { temporalClusterInfo } from './camunda/cluster.js';
import { camundaModule } from './camunda/module.js';
import { createCamundaRuntimeAdapter, type RuntimeServicesHandle } from './camunda/runtime-adapter.js';
import { every } from './every.js';
import { createGateway, type Gateway, type GatewayModule } from './gateway.js';
import type { NamespaceMapper, NamespaceMappingConfig } from './namespaces.js';
import { type RiceFlowModuleOptions, riceFlowModule } from './rice-flow.js';
import { createRiceFlowPorts, extractProjectionStore, type StoreLike } from './rice-flow-ports.js';
import { createTemporalGrpcProxy, type TemporalGrpcProxyConfig } from './temporal/grpc-proxy.js';
import { type TemporalHttpConfig, temporalHttpModule } from './temporal/http-proxy.js';

export interface UnifiedServerConfig {
  readonly auth: AuthConfig | Authenticator;
  readonly namespaces?: NamespaceMappingConfig | NamespaceMapper;
  readonly temporal: {
    readonly http: TemporalHttpConfig;
    readonly grpc: Omit<TemporalGrpcProxyConfig, 'authenticator'>;
    readonly namespace?: string;
  };
  /** Ports of the rice-flow native endpoints (defaults to `createRiceFlowPorts` built from `store`/`temporalClient` when omitted). */
  readonly riceFlow?: RiceFlowModuleOptions;
  /** Optional Temporal client used by default `/rice-flow/v1` migration validation when `riceFlow` is omitted. */
  readonly temporalClient?: Client;
  /** Further surfaces (the Camunda-compatible `/v2`, rice-flow native endpoints). */
  readonly modules?: readonly GatewayModule[];
  readonly listen?: {
    readonly host?: string;
    readonly httpPort?: number;
    readonly grpcPort?: number;
  };
  /** Either a Postgres config (for a full unified server with workers and `/v2`) or an existing `RiceFlowStore`/`ProjectionStore`. */
  readonly store?:
    | StoreLike
    | {
        readonly postgres: { readonly url: string; readonly schema?: string };
      };
  readonly search?: { readonly backend: 'postgres' } | { readonly backend: 'opensearch'; readonly url: string; readonly indexPrefix?: string; readonly requestTimeoutMs?: number };
  readonly workers?: boolean;
  readonly taskQueue?: string;
  /** What fails behind the requests: an unexpected error, a delivery, the search index, a lost database connection or the
   * Temporal worker. Each is tried again except the worker, which stays stopped. Defaults to `console.error`. */
  readonly onError?: (error: unknown) => void;
}

export interface UnifiedServer {
  readonly gateway: Gateway;
  readonly http: AddressInfo;
  readonly grpcPort: number;
  close(): Promise<void>;
}

const DEFAULT_TASK_QUEUE = 'rice-flow-bpmn';
const PUMP_PAUSE_MS = 500;

function resolveWorkflowsPath(): string {
  const jsPath = fileURLToPath(new URL('./temporal/workflows.js', import.meta.url));
  if (existsSync(jsPath)) return jsPath;
  return fileURLToPath(new URL('./temporal/workflows.ts', import.meta.url));
}

async function ensureSearchAttributes(connection: Connection, namespace: string): Promise<void> {
  const existing = await connection.operatorService.listSearchAttributes({ namespace });
  const custom = existing.customAttributes ?? {};
  const missing: Record<string, number> = {};
  for (const name of SEARCH_ATTRIBUTES) {
    if (!(name in custom)) missing[name] = 2; // INDEXED_VALUE_TYPE_KEYWORD
  }
  if (Object.keys(missing).length === 0) return;
  try {
    await connection.operatorService.addSearchAttributes({ namespace, searchAttributes: missing });
  } catch (error) {
    const code = (error as { code?: number })?.code;
    if (code !== 6) throw error;
  }
}

export async function startUnifiedServer(config: UnifiedServerConfig): Promise<UnifiedServer> {
  const authenticator = typeof (config.auth as Authenticator).authenticate === 'function' ? (config.auth as Authenticator) : createAuthenticator(config.auth as AuthConfig);
  const onError = config.onError ?? ((error: unknown) => console.error('rice-flow:', error));
  const cleanups: (() => Promise<void>)[] = [];
  const runCleanups = async () => {
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      await cleanups[i]().catch(() => undefined);
    }
  };
  try {
    const directStore = extractProjectionStore(config.store);
    const modules: GatewayModule[] = [temporalHttpModule(config.temporal.http)];
    let resolvedStore: StoreLike | undefined = directStore;
    let resolvedClient: Client | undefined = config.temporalClient;

    if (config.store && !directStore && 'postgres' in config.store) {
      const searchBackend =
        config.search?.backend === 'opensearch'
          ? createOpenSearchBackend({
              node: config.search.url,
              requestTimeoutMs: config.search.requestTimeoutMs,
              ...(config.search.indexPrefix ? { indexPrefix: config.search.indexPrefix } : {}),
            })
          : undefined;
      const store = await createPostgresStore({
        connectionString: config.store.postgres.url,
        ...(config.store.postgres.schema ? { schema: config.store.postgres.schema } : {}),
        ...(searchBackend ? { search: searchBackend } : {}),
        onSearchError: onError,
        onConnectionError: onError,
      });
      cleanups.push(() => store.close());
      // What a write could not index waits in the outbox; without another write nobody else would fetch it.
      if (searchBackend) cleanups.push(every(PUMP_PAUSE_MS, (signal) => store.syncSearch(signal), onError));
      resolvedStore = store;

      const namespace = config.temporal.namespace ?? 'default';
      const taskQueue = config.taskQueue ?? DEFAULT_TASK_QUEUE;
      const connection = await Connection.connect({ address: config.temporal.grpc.upstream });
      cleanups.push(() => connection.close());
      await ensureSearchAttributes(connection, namespace);
      const client = new Client({ connection, namespace });
      resolvedClient ??= client;
      const ports = { client, taskQueue };
      const gatewayPort = createTemporalGateway(ports);
      const services = createRuntimeServices({
        store,
        gateway: gatewayPort,
        completion: createTemporalCompletion(client),
        schedules: createTemporalSchedules(ports),
        bpmn: createBpmnCompiler(bpmnCompilerLanguages()),
        dmn: createDmnReader(),
        evaluator: createDmnDecisionEvaluator(),
        onError,
      });
      if (!(config.modules ?? []).some((m) => m.name === 'camunda')) {
        const runtime = createCamundaRuntimeAdapter({ store, services: services as unknown as RuntimeServicesHandle, gateway: gatewayPort, client });
        modules.push(
          camundaModule({
            store: store.projections,
            runtime,
            services: { resources: services.resources, history: services.history, statistics: services.statistics, derived: services.derived },
            cluster: temporalClusterInfo(connection, config.temporal.grpc.upstream),
          }),
        );
      }
      cleanups.push(every(5_000, () => services.deployments.retryPendingStarts(), onError));
      if (config.workers) {
        const nativeConnection = await NativeConnection.connect({ address: config.temporal.grpc.upstream });
        cleanups.push(() => nativeConnection.close());
        const worker = await Worker.create({
          connection: nativeConnection,
          namespace,
          taskQueue,
          workflowsPath: resolveWorkflowsPath(),
          activities: createRuntimeActivities(services),
        });
        const running = worker.run().catch((error) => onError(new Error('the Temporal worker stopped; no process instance goes on in this server', { cause: error })));
        cleanups.push(async () => {
          if (worker.getState() === 'RUNNING') worker.shutdown();
          await running;
        });
        cleanups.push(every(PUMP_PAUSE_MS, () => services.jobs.retryOutcomes(), onError));
        cleanups.push(every(PUMP_PAUSE_MS, () => services.router.sweep(), onError));
      }
    }
    const riceFlow =
      config.riceFlow ??
      createRiceFlowPorts({
        ...(resolvedStore ? { store: resolvedStore } : {}),
        ...(resolvedClient ? { temporal: resolvedClient } : {}),
      });
    modules.push(riceFlowModule(riceFlow));
    for (const mod of config.modules ?? []) modules.push(mod);

    const gateway = createGateway({
      auth: authenticator,
      ...(config.namespaces ? { namespaces: config.namespaces } : {}),
      modules,
      onError,
    });
    const proxy = createTemporalGrpcProxy({ ...config.temporal.grpc, authenticator });
    const host = config.listen?.host ?? '127.0.0.1';
    const http = await gateway.listen({ host, port: config.listen?.httpPort ?? 0 });
    cleanups.push(() => gateway.close());
    const grpcPort = await proxy.listen({ host, port: config.listen?.grpcPort ?? 0 });
    cleanups.push(() => proxy.close());
    return {
      gateway,
      http,
      grpcPort,
      close: runCleanups,
    };
  } catch (error) {
    await runCleanups();
    throw error;
  }
}
