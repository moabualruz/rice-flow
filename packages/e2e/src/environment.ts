// Disposable backing services for one run: a Temporal dev server (gRPC and HTTP API), PostgreSQL, and OpenSearch when an
// OpenSearch search scenario runs. All bind to 127.0.0.1 with ephemeral host ports and are removed by Docker.cleanup().
import { connect } from 'node:net';
import { IMAGES, NAMESPACE, type SearchBackend } from './config.js';
import type { Docker } from './docker.js';

export interface Environment {
  readonly temporal: { readonly grpcAddress: string; readonly httpAddress: string; readonly namespace: string };
  readonly postgres: { readonly url: string };
  readonly opensearch?: { readonly url: string };
}

export const TEMPORAL_GRPC_PORT = 7233;
export const TEMPORAL_HTTP_PORT = 7243;

export const temporalSpec = {
  role: 'temporal',
  image: IMAGES.temporal,
  ports: [TEMPORAL_GRPC_PORT, TEMPORAL_HTTP_PORT],
  command: [
    'server',
    'start-dev',
    '--ip',
    '0.0.0.0',
    '--port',
    String(TEMPORAL_GRPC_PORT),
    '--http-port',
    String(TEMPORAL_HTTP_PORT),
    '--headless',
    '--namespace',
    NAMESPACE,
    '--search-attribute',
    'RfProcessDefinitionKey=Keyword',
    '--search-attribute',
    'RfBpmnProcessId=Keyword',
    '--search-attribute',
    'RfTenantId=Keyword',
    '--search-attribute',
    'RfParentProcessInstanceKey=Keyword',
  ],
} as const;

// Trust auth on a loopback-only disposable container: no credential exists to leak.
export const postgresSpec = {
  role: 'postgres',
  image: IMAGES.postgres,
  ports: [5432],
  env: { POSTGRES_HOST_AUTH_METHOD: 'trust', POSTGRES_DB: 'riceflow' },
} as const;

export const opensearchSpec = {
  role: 'opensearch',
  image: IMAGES.opensearch,
  ports: [9200],
  env: {
    'discovery.type': 'single-node',
    DISABLE_SECURITY_PLUGIN: 'true',
    DISABLE_INSTALL_DEMO_CONFIG: 'true',
    OPENSEARCH_JAVA_OPTS: '-Xms512m -Xmx512m',
  },
} as const;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor(what: string, probe: () => Promise<boolean>, timeoutMs: number, intervalMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      if (await probe()) return;
    } catch (error) {
      lastError = error;
    }
    await delay(intervalMs);
  }
  throw new Error(`${what} not ready after ${timeoutMs} ms${lastError instanceof Error ? `: ${lastError.message}` : ''}`);
}

export const tcpOpen = (port: number, host = '127.0.0.1') =>
  new Promise<boolean>((resolve) => {
    const socket = connect({ port, host }, () => {
      socket.end();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });

const httpOk = async (url: string) => (await fetch(url, { signal: AbortSignal.timeout(3000) })).ok;

export async function startEnvironment(docker: Docker, backends: readonly SearchBackend[], log: (line: string) => void = () => {}): Promise<Environment> {
  await docker.createNetwork();
  log(`starting ${temporalSpec.image}, ${postgresSpec.image}${backends.includes('opensearch') ? `, ${opensearchSpec.image}` : ''} on ${docker.context}`);
  await docker.start(temporalSpec);
  await docker.start(postgresSpec);
  if (backends.includes('opensearch')) await docker.start(opensearchSpec);

  const grpc = await docker.hostPort('temporal', TEMPORAL_GRPC_PORT);
  const http = await docker.hostPort('temporal', TEMPORAL_HTTP_PORT);
  const pg = await docker.hostPort('postgres', 5432);
  await waitFor('temporal gRPC', () => tcpOpen(grpc), 90_000);
  await waitFor('temporal HTTP API', () => httpOk(`http://127.0.0.1:${http}/api/v1/namespaces/${NAMESPACE}`), 90_000);
  await waitFor('postgres', async () => (await docker.execIn('postgres', ['pg_isready', '-U', 'postgres', '-d', 'riceflow'])).code === 0, 60_000);

  let opensearch: Environment['opensearch'];
  if (backends.includes('opensearch')) {
    const port = await docker.hostPort('opensearch', 9200);
    const url = `http://127.0.0.1:${port}`;
    await waitFor(
      'opensearch',
      async () => {
        const response = await fetch(`${url}/_cluster/health`, { signal: AbortSignal.timeout(3000) });
        return response.ok && /"status":"(green|yellow)"/.test(await response.text());
      },
      180_000,
      1000,
    );
    opensearch = { url };
  }
  return {
    temporal: { grpcAddress: `127.0.0.1:${grpc}`, httpAddress: `http://127.0.0.1:${http}`, namespace: NAMESPACE },
    postgres: { url: `postgres://postgres@127.0.0.1:${pg}/riceflow` },
    ...(opensearch ? { opensearch } : {}),
  };
}
