// A thin Docker CLI wrapper bound to one context and one run. It only ever creates containers and a network named after
// the run id and labelled with it, and cleanup filters by that label, so other stacks on the engine are never touched.
import { spawn } from 'node:child_process';
import { DEFAULT_DOCKER_CONTEXT, isRunId, RUN_LABEL } from './config.js';

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type Exec = (command: string, args: readonly string[], options?: { readonly env?: NodeJS.ProcessEnv; readonly timeoutMs?: number }) => Promise<CommandResult>;

export const exec: Exec = (command, args, options = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: options.env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const timer = options.timeoutMs ? setTimeout(() => child.kill('SIGKILL'), options.timeoutMs) : undefined;
    child.once('error', reject);
    child.once('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });

export interface ContainerSpec {
  /** Short role name; the container is named `<runId>-<role>`. */
  readonly role: string;
  readonly image: string;
  readonly env?: Readonly<Record<string, string>>;
  /** Environment variable names passed through from the harness process without putting values in argv. */
  readonly passEnv?: readonly string[];
  /** Container ports published on 127.0.0.1 with an ephemeral host port. */
  readonly ports?: readonly number[];
  readonly command?: readonly string[];
  readonly entrypoint?: string;
}

export class Docker {
  readonly context: string;
  readonly runId: string;
  readonly #exec: Exec;

  constructor(runId: string, { context = process.env.RICE_FLOW_E2E_DOCKER_CONTEXT ?? DEFAULT_DOCKER_CONTEXT, run = exec }: { context?: string; run?: Exec } = {}) {
    if (!isRunId(runId)) throw new Error(`not a harness run id: ${runId}`);
    this.runId = runId;
    this.context = context;
    this.#exec = run;
  }

  get network(): string {
    return `${this.runId}-net`;
  }

  containerName(role: string): string {
    if (!/^[a-z][a-z0-9-]*$/.test(role)) throw new Error(`bad container role: ${role}`);
    return `${this.runId}-${role}`;
  }

  async docker(args: readonly string[], options: { env?: NodeJS.ProcessEnv; timeoutMs?: number; allowFailure?: boolean } = {}): Promise<CommandResult> {
    const result = await this.#exec('docker', ['--context', this.context, ...args], { env: options.env, timeoutMs: options.timeoutMs });
    if (result.code !== 0 && !options.allowFailure) throw new Error(`docker ${args[0]} failed (${result.code}): ${result.stderr.trim().slice(0, 400)}`);
    return result;
  }

  /** The `docker run` arguments for a detached, labelled container on the run network. */
  runArgs(spec: ContainerSpec): string[] {
    const args = ['run', '-d', '--name', this.containerName(spec.role), '--label', `${RUN_LABEL}=${this.runId}`, '--network', this.network];
    args.push('--add-host', 'host.docker.internal:host-gateway');
    for (const port of spec.ports ?? []) args.push('-p', `127.0.0.1::${port}`);
    for (const [key, value] of Object.entries(spec.env ?? {})) args.push('-e', `${key}=${value}`);
    for (const key of spec.passEnv ?? []) args.push('-e', key);
    if (spec.entrypoint) args.push('--entrypoint', spec.entrypoint);
    args.push(spec.image, ...(spec.command ?? []));
    return args;
  }

  async createNetwork(): Promise<void> {
    await this.docker(['network', 'create', '--label', `${RUN_LABEL}=${this.runId}`, this.network]);
  }

  async start(spec: ContainerSpec, env?: NodeJS.ProcessEnv): Promise<string> {
    await this.docker(this.runArgs(spec), { env, timeoutMs: 120_000 });
    return this.containerName(spec.role);
  }

  /** A one-shot container on the run network (`--rm`), returning its output. */
  async runOnce(spec: ContainerSpec, options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<CommandResult> {
    const args = this.runArgs({ ...spec, role: `${spec.role}-${Date.now().toString(36)}` });
    args.splice(args.indexOf('-d'), 1, '--rm');
    return this.docker(args, { ...options, allowFailure: true });
  }

  async hostPort(role: string, containerPort: number): Promise<number> {
    const result = await this.docker(['port', this.containerName(role), `${containerPort}/tcp`]);
    const port = Number(/:(\d+)\s*$/m.exec(result.stdout)?.[1]);
    if (!Number.isInteger(port) || port <= 0) throw new Error(`no host port for ${role}:${containerPort}`);
    return port;
  }

  async execIn(role: string, command: readonly string[]): Promise<CommandResult> {
    return this.docker(['exec', this.containerName(role), ...command], { allowFailure: true });
  }

  async logs(role: string): Promise<string> {
    const result = await this.docker(['logs', '--tail', '80', this.containerName(role)], { allowFailure: true });
    return `${result.stdout}${result.stderr}`;
  }

  /** Removes every container and the network labelled with this run id, and nothing else. */
  async cleanup(): Promise<void> {
    const failures: string[] = [];
    const attempt = async (args: string[], absent?: RegExp) => {
      try {
        const result = await this.docker(args, { allowFailure: true });
        if (result.code === 0) return result.stdout;
        const detail = result.stderr.trim();
        if (absent && detail.split('\n').every((line) => absent.test(line))) return '';
        failures.push(`${args[0]} (${result.code}): ${detail.slice(0, 400)}`);
      } catch (error) {
        failures.push(String(error));
      }
      return '';
    };
    const listed = await attempt(['ps', '-aq', '--filter', `label=${RUN_LABEL}=${this.runId}`]);
    const ids = listed.split(/\s+/).filter(Boolean);
    if (ids.length > 0) await attempt(['rm', '-f', '-v', ...ids], /^(?:Error response from daemon: )?No such container: \S+$/i);
    await attempt(['network', 'rm', this.network], /^(?:Error response from daemon: )?(?:network \S+ not found|No such network: \S+)$/i);
    if (failures.length) throw new Error(`cleanup failed for ${this.runId}: ${failures.join('; ')}`);
  }
}
