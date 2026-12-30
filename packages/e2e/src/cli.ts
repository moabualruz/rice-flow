// npm run e2e [-- --backend postgres|opensearch|both] [--only <id or prefix>,...] [--keep] [--report <dir>] [--list] [--self-check]
//
// Starts disposable containers on the desktop-linux Docker context (RICE_FLOW_E2E_DOCKER_CONTEXT overrides), starts the
// unified server once per search backend, runs every scenario, writes a JSON and Markdown report and removes the
// containers. Exit status 1 when any scenario does not pass.
import { existsSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { camundaScenarios } from './camunda.js';
import { newRunId, SEARCH_BACKENDS, type SearchBackend } from './config.js';
import { Docker } from './docker.js';
import { type Environment, startEnvironment } from './environment.js';
import { goldenDir, goldenScenarios } from './golden-scenarios.js';
import { blocked, planRuns, renderMarkdown, runScenario, type ScenarioResult, selectScenarios, summarize, writeReport } from './runner.js';
import type { Scenario, ScenarioContext } from './scenario.js';
import { searchScenarios } from './search.js';
import { type HarnessKeys, type RunningUnifiedServer, resolveServerSource, serverOptions } from './server.js';
import { temporalScenarios } from './temporal.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(packageRoot, '../..');

export function allScenarios(dir: string = goldenDir(repoRoot)): readonly Scenario[] {
  // The route probe sends deliberately invalid requests, so it runs last.
  const routes = temporalScenarios.filter((scenario) => scenario.id === 'temporal.http-routes');
  return [...camundaScenarios, ...searchScenarios, ...goldenScenarios(dir), ...temporalScenarios.filter((scenario) => !routes.includes(scenario)), ...routes];
}

/** G6 scenarios that hold for the bare Temporal dev server; auth and cross-surface need the gateway. */
export const SELF_CHECK_SCENARIOS = ['temporal.sdk-client-worker', 'temporal.cli', 'temporal.ui', 'temporal.http-routes'];

/**
 * Runs the G6 scenarios straight against the disposable Temporal dev server (no gateway). It proves the scenarios, the
 * pinned route inventory and the route-miss classifier on upstream itself, so a later failure through the gateway is a
 * gateway difference. Rows are reported as harness.self-check.*, never as gate results.
 */
async function selfCheck(env: Environment, keys: HarnessKeys, docker: Docker, golden: string, log: (line: string) => void): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = [];
  const ctx: ScenarioContext = { httpUrl: env.temporal.httpAddress, grpcAddress: env.temporal.grpcAddress, keys, backend: 'postgres', env, docker, goldenDir: golden, log };
  for (const scenario of temporalScenarios.filter((entry) => SELF_CHECK_SCENARIOS.includes(entry.id))) {
    const result = await runScenario({ scenario, backend: 'postgres' }, ctx);
    log(`self-check ${result.status} ${result.id}${result.detail ? `: ${result.detail}` : ''}`);
    results.push({ ...result, id: `harness.self-check.${scenario.id}`, gate: 'harness', needs: [] });
  }
  await docker.docker(['rm', '-f', docker.containerName('ui')], { allowFailure: true });
  return results;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      backend: { type: 'string', default: 'both' },
      only: { type: 'string', multiple: true },
      keep: { type: 'boolean', default: false },
      list: { type: 'boolean', default: false },
      'self-check': { type: 'boolean', default: false },
      report: { type: 'string', default: resolve(packageRoot, 'reports') },
    },
  });
  const backends: SearchBackend[] = values.backend === 'both' ? [...SEARCH_BACKENDS] : [values.backend as SearchBackend];
  if (!backends.every((backend) => (SEARCH_BACKENDS as readonly string[]).includes(backend))) throw new Error(`unknown backend ${values.backend}`);
  const golden = goldenDir(repoRoot);
  const scenarios = selectScenarios(allScenarios(golden), values.only?.flatMap((value) => value.split(',')) ?? []);
  const runs = planRuns(scenarios, backends);
  if (values.list) {
    for (const run of runs)
      console.log(`${run.scenario.id}\t${run.scenario.gate}\t${run.scenario.perBackend ? run.backend : '-'}\t${run.scenario.needs.join(' ')}\t${run.scenario.title}`);
    return 0;
  }

  const runId = newRunId();
  const startedAt = new Date().toISOString();
  const log = (line: string) => console.log(`e2e: ${line}`);
  const source = await resolveServerSource();
  const results: ScenarioResult[] = [];
  const docker = new Docker(runId, { disposable: source.kind !== 'external' && !values.keep });
  let env: Environment | undefined;
  let status: number | undefined;
  try {
    if (source.kind !== 'external') {
      const started = Date.now();
      try {
        env = await startEnvironment(docker, backends, log);
        results.push({
          id: 'harness.environment',
          gate: 'harness',
          backend: '-',
          status: 'pass',
          durationMs: Date.now() - started,
          needs: [],
          detail: `Temporal ${env.temporal.grpcAddress}, PostgreSQL${env.opensearch ? ', OpenSearch' : ''}`,
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        results.push({ id: 'harness.environment', gate: 'harness', backend: '-', status: 'fail', durationMs: Date.now() - started, needs: [], detail });
        results.push(...runs.map((run) => blocked(run, 'the disposable environment did not start')));
        return finish();
      }
      if (values['self-check']) results.push(...(await selfCheck(env, source.keys, docker, golden, log)));
    }
    for (const [backendIndex, backend] of backends.entries()) {
      const planned = runs.filter((run) => run.backend === backend);
      if (source.kind === 'unavailable') {
        results.push(...planned.map((run) => blocked(run, source.reason)));
        continue;
      }
      let server: RunningUnifiedServer | undefined;
      let httpUrl: string;
      let grpcAddress: string;
      if (source.kind === 'external') {
        if (backend !== (process.env.RICE_FLOW_E2E_SEARCH_BACKEND ?? 'postgres')) {
          results.push(...planned.map((run) => blocked(run, `the external server runs the ${process.env.RICE_FLOW_E2E_SEARCH_BACKEND ?? 'postgres'} backend`)));
          continue;
        }
        httpUrl = source.httpUrl;
        grpcAddress = source.grpcAddress;
      } else {
        let backendEnv = env as Environment;
        let db = 'riceflow';
        if (env && backends.length > 1) {
          db = `riceflow_${backend}`;
          const created = await docker.execIn('postgres', ['psql', '-U', 'postgres', '-d', 'riceflow', '-tc', `SELECT 1 FROM pg_database WHERE datname = '${db}'`]);
          if (created.code === 0 && created.stdout.trim() !== '1') {
            await docker.execIn('postgres', ['psql', '-U', 'postgres', '-d', 'riceflow', '-c', `CREATE DATABASE ${db}`]);
          }
          backendEnv = { ...env, postgres: { url: env.postgres.url.replace(/\/riceflow$/, `/${db}`) } };
        }
        try {
          server = await source.start(serverOptions(backendEnv, backend, source.keys));
          if (env && backendIndex > 0) {
            await docker.execIn('postgres', [
              'psql',
              '-U',
              'postgres',
              '-d',
              db,
              '-c',
              `UPDATE rice_flow.rf_key_counter SET next = next + ${BigInt(backendIndex) * 1_000_000_000n} WHERE id = 1`,
            ]);
          }
        } catch (error) {
          const reason = `startUnifiedServer failed on ${backend}: ${error instanceof Error ? error.message : String(error)}`;
          results.push(...planned.map((run) => blocked(run, reason)));
          continue;
        }
        httpUrl = server.httpUrl;
        grpcAddress = server.grpcAddress;
      }
      log(`running ${planned.length} scenarios on ${backend} against ${httpUrl}`);
      try {
        for (const run of planned) {
          const ctx: ScenarioContext = { httpUrl, grpcAddress, keys: source.keys, backend, env, docker: env ? docker : undefined, goldenDir: golden, log };
          const result = await runScenario(run, ctx);
          log(`${result.status} ${result.id}${result.backend === '-' ? '' : ` [${result.backend}]`}${result.detail ? `: ${result.detail}` : ''}`);
          results.push(result);
        }
      } finally {
        await server?.close();
      }
    }
    return finish();
  } finally {
    if (source.kind !== 'external') {
      if (values.keep) log(`kept containers labelled with run ${runId}`);
      else if (status === 0) await docker.cleanup();
      // Keep the original failure or exception, and report cleanup separately.
      else await docker.cleanup().catch((error) => console.error(error));
    }
  }

  function finish(): number {
    const meta = { runId, startedAt, server: source.kind === 'unavailable' ? `unavailable (${source.reason})` : source.kind };
    const written = writeReport(values.report as string, results, meta);
    console.log(renderMarkdown(results, meta));
    log(`report ${written.markdown}`);
    const counts = summarize(results);
    status = counts.fail + counts.blocked === 0 ? 0 : 1;
    return status;
  }
}

if (import.meta.main ?? (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === import.meta.filename)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`e2e: ${error instanceof Error ? error.stack : String(error)}`);
      process.exitCode = 2;
    },
  );
}
