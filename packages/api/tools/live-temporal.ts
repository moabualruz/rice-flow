// Live verification of the Temporal surfaces against a real Temporal dev server in a disposable container.
//
//   npm run smoke:temporal -w @moabualruz/rice-flow-api -- [--out report.json] [--docker-context <name>] [--image <ref>]
//
// Needs Docker and the `temporal` CLI on PATH; a missing prerequisite fails the run, it is never a skipped pass. Steps:
//   1. start `temporal server start-dev` in a uniquely named container (removed at the end, pass or fail);
//   2. start the gateway: the /api/v1 proxy and the gRPC proxy, with API keys for a writer and an admin principal;
//   3. HTTP parity: every /api/v1 binding of the pinned protos is sent through the gateway and straight to the frontend's
//      HTTP API, and status and body must be identical;
//   4. CLI smoke: the `temporal` CLI drives the gRPC proxy (namespace, workflow, schedule, search attribute, cluster health),
//      and an admin RPC with the writer key must be refused;
//   5. SDK smoke: a Temporal TypeScript SDK client and worker run a workflow with an activity, query, update and signal
//      through the gRPC proxy, and a duplicate start must surface as WorkflowExecutionAlreadyStartedError (status details
//      survive the proxy).
// The report lists every gRPC method a client called and every call that ended UNIMPLEMENTED.
import { execFile, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Connection, Client as TemporalClient, WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { createAuthenticator, createGateway, createTemporalGrpcProxy, type Principal, sha256Hex, TEMPORAL_RPCS, temporalHttpModule } from '../src/index.ts';

const run = promisify(execFile);
const args = process.argv.slice(2);
const option = (name: string, fallback: string) => {
  const at = args.indexOf(name);
  return at === -1 ? fallback : (args[at + 1] ?? fallback);
};
const dockerContext = option('--docker-context', 'desktop-linux');
const image = option('--image', 'temporalio/temporal:1.10.1');
const out = option('--out', '');
const suffix = randomBytes(4).toString('hex');
const container = `rice-flow-api-smoke-${suffix}`;
const WRITER_KEY = `writer-${randomBytes(12).toString('hex')}`;
const ADMIN_KEY = `admin-${randomBytes(12).toString('hex')}`;
const writer: Principal = { subject: 'smoke-writer', roles: ['writer'], namespaces: ['default'], tenants: [] };
const admin: Principal = { subject: 'smoke-admin', roles: ['admin'], namespaces: ['*'], tenants: [] };
const docker = (...rest: string[]) => run('docker', ['--context', dockerContext, ...rest], { maxBuffer: 16 * 1024 * 1024 });

interface Check {
  readonly name: string;
  readonly ok: boolean;
  readonly detail?: string;
}
const checks: Check[] = [];
const record = (name: string, ok: boolean, detail?: string) => {
  checks.push({ name, ok, ...(detail ? { detail } : {}) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
};

function requireTool(command: string, probe: string[]): void {
  const result = spawnSync(command, probe, { stdio: 'ignore' });
  if (result.error || result.status !== 0) throw new Error(`prerequisite missing: ${command}`);
}

async function waitFor(what: string, probe: () => Promise<boolean>, timeoutMs = 90_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await probe().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const SAMPLE: Readonly<Record<string, string>> = { namespace: 'rf-smoke-absent' };
const concrete = (template: string, namespace: string) =>
  template.replace(/\{([^}]+)\}/g, (_, name: string) => encodeURIComponent(name === 'namespace' ? namespace : (SAMPLE[name] ?? `smoke-${name.replace(/[^a-z]/gi, '')}`)));

async function httpParity(gatewayBase: string, upstreamBase: string): Promise<void> {
  const mismatches: string[] = [];
  const unimplemented: string[] = [];
  let compared = 0;
  const bindings = TEMPORAL_RPCS.flatMap((rpc) => rpc.http.map((binding) => ({ rpc: rpc.rpc, ...binding })));
  const passes = [
    { namespace: 'rf-smoke-absent', filter: () => true },
    { namespace: 'default', filter: (method: string) => method === 'GET' },
  ];
  for (const pass of passes) {
    for (const binding of bindings) {
      if (!pass.filter(binding.method)) continue;
      const path = concrete(binding.path, pass.namespace);
      const init = (auth: boolean): RequestInit => ({
        method: binding.method,
        headers: { ...(auth ? { authorization: `Bearer ${ADMIN_KEY}` } : {}), ...(binding.body ? { 'content-type': 'application/json' } : {}) },
        ...(binding.body ? { body: '{}' } : {}),
      });
      const viaGateway = await fetch(`${gatewayBase}${path}`, init(true));
      const gatewayBody = await viaGateway.text();
      const direct = await fetch(`${upstreamBase}${path}`, init(false));
      const directBody = await direct.text();
      compared += 1;
      if (direct.status === 501) unimplemented.push(`${binding.rpc} ${binding.method} ${path}`);
      if (viaGateway.status !== direct.status || gatewayBody !== directBody) {
        mismatches.push(
          `${binding.rpc} ${binding.method} ${path}: gateway ${viaGateway.status} ${gatewayBody.slice(0, 160)} | upstream ${direct.status} ${directBody.slice(0, 160)}`,
        );
      }
    }
  }
  record(`HTTP parity on ${compared} requests over ${bindings.length} /api/v1 bindings`, mismatches.length === 0, mismatches.slice(0, 20).join('\n') || undefined);
  record(`upstream server answered UNIMPLEMENTED for ${unimplemented.length} binding(s)`, true, unimplemented.join('; ') || undefined);
}

async function cli(address: string, key: string, ...rest: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run('temporal', [...rest, '--address', address, '--api-key', key, '--tls=false', '--namespace', 'default'], { timeout: 60_000 });
    return { ok: true, stdout, stderr };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string };
    return { ok: false, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' };
  }
}

async function cliSmoke(address: string): Promise<void> {
  const id = `cli-${suffix}`;
  const steps: [string, string, string[], boolean][] = [
    ['cluster health', ADMIN_KEY, ['operator', 'cluster', 'health'], true],
    ['namespace describe', WRITER_KEY, ['operator', 'namespace', 'describe', '--namespace', 'default'], true],
    ['search attribute list', WRITER_KEY, ['operator', 'search-attribute', 'list'], true],
    ['workflow start', WRITER_KEY, ['workflow', 'start', '--type', 'NoWorker', '--task-queue', `cli-q-${suffix}`, '--workflow-id', id], true],
    ['workflow describe', WRITER_KEY, ['workflow', 'describe', '--workflow-id', id], true],
    ['workflow signal', WRITER_KEY, ['workflow', 'signal', '--workflow-id', id, '--name', 'poke', '--input', '1'], true],
    ['workflow show (history)', WRITER_KEY, ['workflow', 'show', '--workflow-id', id], true],
    ['workflow list', WRITER_KEY, ['workflow', 'list', '--limit', '5'], true],
    ['workflow count', WRITER_KEY, ['workflow', 'count'], true],
    ['workflow terminate refused for writer', WRITER_KEY, ['workflow', 'terminate', '--workflow-id', id, '--reason', 'smoke'], false],
    ['workflow terminate as admin', ADMIN_KEY, ['workflow', 'terminate', '--workflow-id', id, '--reason', 'smoke'], true],
    [
      'schedule create',
      WRITER_KEY,
      ['schedule', 'create', '--schedule-id', `s-${suffix}`, '--interval', '1h', '--type', 'NoWorker', '--task-queue', `cli-q-${suffix}`, '--workflow-id', `sw-${suffix}`],
      true,
    ],
    ['schedule list', WRITER_KEY, ['schedule', 'list'], true],
    ['schedule delete', WRITER_KEY, ['schedule', 'delete', '--schedule-id', `s-${suffix}`], true],
    ['task queue describe', WRITER_KEY, ['task-queue', 'describe', '--task-queue', `cli-q-${suffix}`], true],
    ['namespace list', ADMIN_KEY, ['operator', 'namespace', 'list'], true],
  ];
  for (const [name, key, command, expectOk] of steps) {
    const result = await cli(address, key, ...command);
    const refusedForRole = !result.ok && /PermissionDenied|permission denied|requires the admin role/i.test(result.stderr + result.stdout);
    record(`CLI ${name}`, expectOk ? result.ok : refusedForRole, result.ok === expectOk ? undefined : (result.stderr || result.stdout).trim().slice(0, 300));
  }
  const noKey = await run('temporal', ['operator', 'namespace', 'describe', '--namespace', 'default', '--address', address], { timeout: 30_000 }).then(
    () => false,
    (error: { stderr?: string }) => /Unauthenticated|missing or invalid credentials/i.test(error.stderr ?? ''),
  );
  record('CLI without a credential is refused', noKey);
}

async function sdkSmoke(address: string): Promise<void> {
  const taskQueue = `sdk-q-${suffix}`;
  const connection = await Connection.connect({ address, apiKey: ADMIN_KEY, tls: false });
  const client = new TemporalClient({ connection, namespace: 'default' });
  const workerConnection = await NativeConnection.connect({ address, apiKey: WRITER_KEY, tls: false });
  const worker = await Worker.create({
    connection: workerConnection,
    namespace: 'default',
    taskQueue,
    workflowsPath: join(dirname(fileURLToPath(import.meta.url)), 'smoke-workflows.ts'),
    activities: { greet: async (name: string) => `hello ${name}` },
  });
  try {
    await worker.runUntil(async () => {
      const workflowId = `sdk-${suffix}`;
      const handle = await client.workflow.start('smokeWorkflow', { taskQueue, workflowId, args: ['gateway'] });
      try {
        await client.workflow.start('smokeWorkflow', { taskQueue, workflowId, args: ['again'] });
        record('SDK duplicate start surfaces WorkflowExecutionAlreadyStartedError', false, 'second start succeeded');
      } catch (error) {
        record('SDK duplicate start surfaces WorkflowExecutionAlreadyStartedError', error instanceof WorkflowExecutionAlreadyStartedError, String(error));
      }
      await waitFor('activity result', async () => (await handle.query<string>('state')) === 'hello gateway', 30_000);
      record('SDK query', true);
      const bumped = await handle.executeUpdate<number, [number]>('bump', { args: [5] });
      record('SDK update', bumped === 5, `returned ${bumped}`);
      await handle.signal('finish', '!');
      const result = await handle.result();
      record('SDK worker, activity and signal complete the workflow', result === 'hello gateway!:5', `result ${result}`);
      const listed = async () => {
        let count = 0;
        for await (const _ of client.workflow.list({ query: `WorkflowId = '${workflowId}'` })) count += 1;
        return count === 1;
      };
      await waitFor('the workflow in visibility', listed, 30_000);
      record('SDK visibility list', true);
    });
  } finally {
    await workerConnection.close();
    await connection.close();
  }
}

async function main(): Promise<number> {
  requireTool('docker', ['--context', dockerContext, 'version']);
  requireTool('temporal', ['--version']);
  const calls = new Map<string, number>();
  const unimplementedCalls = new Set<string>();
  let failure: unknown;
  await docker(
    'run',
    '-d',
    '--rm',
    '--name',
    container,
    '-p',
    '127.0.0.1::7233',
    '-p',
    '127.0.0.1::7243',
    image,
    'server',
    'start-dev',
    '--ip',
    '0.0.0.0',
    '--http-port',
    '7243',
    '--headless',
  );
  try {
    const port = async (inner: number) => {
      const { stdout } = await docker('port', container, `${inner}/tcp`);
      return Number(/:(\d+)\s*$/m.exec(stdout.trim())?.[1]);
    };
    const grpcUpstream = `127.0.0.1:${await port(7233)}`;
    const httpUpstream = `http://127.0.0.1:${await port(7243)}`;
    await waitFor('the Temporal HTTP API', async () => (await fetch(`${httpUpstream}/api/v1/namespaces/default`)).ok);

    const authenticator = createAuthenticator({
      apiKeys: [
        { sha256: sha256Hex(WRITER_KEY), principal: writer },
        { sha256: sha256Hex(ADMIN_KEY), principal: admin },
      ],
    });
    const gateway = createGateway({ auth: authenticator, modules: [temporalHttpModule({ upstream: httpUpstream })] });
    const gatewayBase = `http://127.0.0.1:${(await gateway.listen()).port}`;
    const proxy = createTemporalGrpcProxy({
      authenticator,
      upstream: grpcUpstream,
      onCall: ({ path, code }) => {
        calls.set(path, (calls.get(path) ?? 0) + 1);
        if (code === 12) unimplementedCalls.add(path);
      },
    });
    const proxyAddress = `127.0.0.1:${await proxy.listen()}`;
    try {
      await httpParity(gatewayBase, httpUpstream);
      await cliSmoke(proxyAddress);
      await sdkSmoke(proxyAddress);
    } finally {
      await proxy.close();
      await gateway.close();
    }
  } catch (error) {
    failure = error;
    record('run completed', false, error instanceof Error ? error.message : String(error));
  } finally {
    await docker('rm', '-f', container).catch(() => undefined);
  }
  record(`gRPC calls ending UNIMPLEMENTED: ${unimplementedCalls.size}`, unimplementedCalls.size === 0, [...unimplementedCalls].join(', ') || undefined);
  const report = {
    image,
    checks,
    grpcMethodsCalled: Object.fromEntries([...calls.entries()].sort()),
    passed: checks.every((check) => check.ok) && failure === undefined,
  };
  if (out) writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(report.passed ? 'live-temporal: passed' : 'live-temporal: FAILED');
  return report.passed ? 0 : 1;
}

process.exitCode = await main();
process.exit();
