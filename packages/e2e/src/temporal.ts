// Gate G6: the official Temporal TypeScript SDK (client and worker), the Temporal CLI and the Temporal UI work through
// the gateway's gRPC proxy, and every /api/v1 HTTP binding of the pinned temporalio/api protos answers.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Connection, Client as WorkflowClient } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { camundaClient, deploy, instanceState, start } from './camunda.js';
import { IMAGES, NAMESPACE } from './config.js';
import { waitFor } from './environment.js';
import { call, check, fixture, json, type Scenario, type ScenarioContext, unique } from './scenario.js';

export interface HttpRoute {
  readonly method: string;
  readonly path: string;
  readonly operationId: string;
}

export function loadRoutes(): readonly HttpRoute[] {
  const document = JSON.parse(readFileSync(fixture('temporal/http-routes.json'), 'utf8')) as { format: string; routes: HttpRoute[] };
  if (document.format !== 'rice-flow-temporal-http-routes/1') throw new Error('unexpected route inventory format');
  return document.routes;
}

/** The /api/v1 bindings. The unprefixed twins in the OpenAPI document reach the same RPCs and are outside the surface. */
export const apiV1Routes = (routes: readonly HttpRoute[]) => routes.filter((route) => route.path.startsWith('/api/v1/'));

/** Every path parameter becomes a value that names nothing, so a probe can never mutate real state. */
export const probePath = (path: string) =>
  path.replace(/\{([^}]+)\}/g, (_whole, name: string) => (name === 'namespace' ? 'e2e-probe-missing-namespace' : `e2e-probe-${name.replace(/[^a-zA-Z0-9]/g, '-')}`));

/** True when no route serves the path: the gateway router (404 "no route for", 405), grpc-gateway unmatched path (404 "Not Found") or an unimplemented RPC (501). */
export function isRouteMiss(status: number, body: string): boolean {
  if (status === 405 || status === 501) return true;
  if (status !== 404) return false;
  try {
    return /^(no route for |Not Found$)/.test(String((JSON.parse(body) as { message?: unknown }).message ?? ''));
  } catch {
    return true; // a 404 without a google.rpc.Status body is not an upstream answer
  }
}

const hostAddress = (address: string) => address.replace(/^(127\.0\.0\.1|localhost|0\.0\.0\.0)(?=:)/, 'host.docker.internal');

const G6 = (id: string, title: string, needs: Scenario['needs'], run: (ctx: ScenarioContext) => Promise<void>, extra: Partial<Scenario> = {}): Scenario => ({
  id: `temporal.${id}`,
  gate: 'G6',
  title,
  needs,
  run,
  ...extra,
});

export const temporalScenarios: readonly Scenario[] = [
  G6(
    'sdk-client-worker',
    'A Temporal SDK worker and client run a workflow with an activity through the gRPC proxy',
    ['U16'],
    async (ctx) => {
      const taskQueue = unique('e2e-sdk');
      const workerConnection = await NativeConnection.connect({ address: ctx.grpcAddress, apiKey: ctx.keys.admin, tls: false });
      const connection = await Connection.connect({ address: ctx.grpcAddress, apiKey: ctx.keys.admin, tls: false });
      try {
        const worker = await Worker.create({
          connection: workerConnection,
          namespace: NAMESPACE,
          taskQueue,
          workflowsPath: fileURLToPath(new URL('./temporal-workflow.js', import.meta.url)),
          activities: { e2eUpper: async (value: string) => value.toUpperCase() },
        });
        const client = new WorkflowClient({ connection, namespace: NAMESPACE });
        const result = await worker.runUntil(client.workflow.execute('e2eEcho', { taskQueue, workflowId: unique('e2e-sdk-wf'), args: ['hello'] }));
        check(result === 'echo:HELLO', `workflow result ${JSON.stringify(result)}`);
      } finally {
        await connection.close();
        await workerConnection.close();
      }
    },
    { timeoutMs: 120_000 },
  ),
  G6(
    'cli',
    'The Temporal CLI describes the namespace, starts, describes and lists a workflow through the gRPC proxy',
    ['U16'],
    async (ctx) => {
      check(ctx.docker, 'the CLI scenario needs the harness Docker environment');
      const address = hostAddress(ctx.grpcAddress);
      const workflowId = unique('e2e-cli');
      const cli = async (...args: string[]) => {
        const result = await ctx.docker?.runOnce(
          { role: 'cli', image: IMAGES.temporal, passEnv: ['TEMPORAL_API_KEY'], command: [...args, '--address', address, '--namespace', NAMESPACE, '--tls=false'] },
          { env: { ...process.env, TEMPORAL_API_KEY: ctx.keys.admin }, timeoutMs: 60_000 },
        );
        check(result?.code === 0, `temporal ${args.slice(0, 2).join(' ')} failed: ${result?.stderr.trim().slice(0, 300)}`);
        return result.stdout;
      };
      check((await cli('operator', 'namespace', 'describe', NAMESPACE)).includes(NAMESPACE), 'namespace describe did not name the namespace');
      await cli('workflow', 'start', '--type', 'e2eCliNoWorker', '--task-queue', unique('e2e-cli-queue'), '--workflow-id', workflowId);
      check((await cli('workflow', 'describe', '--workflow-id', workflowId)).includes(workflowId), 'workflow describe did not show the workflow');
      check((await cli('workflow', 'list', '--query', `WorkflowId = '${workflowId}'`)).includes(workflowId), 'workflow list did not show the workflow');
      await cli('workflow', 'terminate', '--workflow-id', workflowId, '--reason', 'e2e cleanup');
    },
    { timeoutMs: 180_000 },
  ),
  G6(
    'ui',
    'Temporal UI pointed at the gRPC proxy lists namespaces and workflows with the caller credential',
    ['U16'],
    async (ctx) => {
      check(ctx.docker, 'the UI scenario needs the harness Docker environment');
      const docker = ctx.docker;
      await docker.start({
        role: 'ui',
        image: IMAGES.ui,
        ports: [8080],
        env: { TEMPORAL_ADDRESS: hostAddress(ctx.grpcAddress), TEMPORAL_UI_PORT: '8080', TEMPORAL_DEFAULT_NAMESPACE: NAMESPACE },
      });
      const port = await docker.hostPort('ui', 8080);
      const ui = (path: string) => fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${ctx.keys.admin}` }, signal: AbortSignal.timeout(10_000) });
      await waitFor('temporal ui', async () => (await ui('/')).ok, 90_000);
      const namespaces = await ui('/api/v1/namespaces');
      const text = await namespaces.text();
      check(namespaces.ok && text.includes(`"${NAMESPACE}"`), `UI namespace list failed (${namespaces.status}): ${text.slice(0, 200)}`);
      const workflows = await ui(`/api/v1/namespaces/${NAMESPACE}/workflows`);
      check(workflows.ok, `UI workflow list failed (${workflows.status})`);
    },
    { timeoutMs: 180_000 },
  ),
  G6(
    'http-routes',
    'Every /api/v1 binding of the pinned temporalio/api protos answers with the upstream shape (no gateway route miss)',
    ['U16'],
    async (ctx) => {
      const misses: string[] = [];
      const shapes: string[] = [];
      for (const route of apiV1Routes(loadRoutes())) {
        const hasBody = route.method !== 'GET' && route.method !== 'DELETE';
        const response = await call(ctx, probePath(route.path), { method: route.method, ...(hasBody ? { body: '{}' } : {}) });
        const body = await response.text();
        if (isRouteMiss(response.status, body)) misses.push(`${route.method} ${route.path} (${response.status})`);
        else if (!response.ok && !/"code"\s*:\s*\d+/.test(body)) shapes.push(`${route.method} ${route.path} (${response.status}, not google.rpc.Status)`);
      }
      check(misses.length === 0 && shapes.length === 0, `${misses.length} route misses, ${shapes.length} wrong error shapes: ${[...misses, ...shapes].slice(0, 12).join('; ')}`);
    },
    { timeoutMs: 180_000 },
  ),
  G6('auth', 'The gateway refuses a missing credential (401) and a reader terminating a workflow (403)', ['U16'], async (ctx) => {
    const anonymous = await call(ctx, `/api/v1/namespaces/${NAMESPACE}/workflows`, { key: null });
    check(anonymous.status === 401, `no credential answered ${anonymous.status}, expected 401`);
    const reader = await call(ctx, `/api/v1/namespaces/${NAMESPACE}/workflows/e2e-auth-probe/terminate`, { method: 'POST', body: '{}', key: ctx.keys.reader });
    check(reader.status === 403, `reader terminate answered ${reader.status}, expected 403`);
    check(((await json(reader)) as { code?: number }).code === 7, 'reader refusal is not PERMISSION_DENIED (7)');
    const readerList = await call(ctx, `/api/v1/namespaces/${NAMESPACE}/workflows`, { key: ctx.keys.reader });
    check(readerList.ok, `reader list answered ${readerList.status}`);
  }),
  G6(
    'cross-surface',
    'A process instance created through /v2 is the Temporal workflow pi-<key> with the rice-flow search attributes',
    ['U11', 'U12', 'U15', 'U16'],
    async (ctx) => {
      const client = camundaClient(ctx);
      await deploy(client, 'user-task.bpmn');
      const key = await start(client, 'e2e-user-task');
      const described = await call(ctx, `/api/v1/namespaces/${NAMESPACE}/workflows/pi-${key}`);
      check(described.ok, `describe pi-${key} answered ${described.status}`);
      const payload = (await json(described)) as {
        workflowExecutionInfo?: { type?: { name?: string }; searchAttributes?: { indexedFields?: Record<string, { data?: string }> } };
      };
      check(payload.workflowExecutionInfo?.type?.name === 'bpmnProcessInstance', 'workflow type is not bpmnProcessInstance');
      const attrData = payload.workflowExecutionInfo?.searchAttributes?.indexedFields?.RfBpmnProcessId?.data;
      const decodedAttr = typeof attrData === 'string' ? JSON.parse(Buffer.from(attrData, 'base64').toString('utf8')) : undefined;
      const hasAttr = Array.isArray(decodedAttr) ? decodedAttr.includes('e2e-user-task') : decodedAttr === 'e2e-user-task';
      check(hasAttr, `RfBpmnProcessId search attribute missing (${JSON.stringify(decodedAttr)})`);
      await instanceState(client, key, 'ACTIVE');
      const cancelled = await call(ctx, `/v2/process-instances/${key}/cancellation`, { method: 'POST', body: '{}' });
      check(cancelled.ok, `cancel pi-${key} answered ${cancelled.status}`);
      await instanceState(client, key, 'TERMINATED');
    },
  ),
];
