// Byte-level scenarios: replays the recorded Camunda 8.10 conformance fixtures (default packages/api/test/fixtures/camunda-8.10)
// or rice-flow-golden-exchange/1 fixtures on every search backend.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { type GoldenFixture as ConformanceFixture, compare, fetchTransport, runScenario, SCENARIOS, startUnifiedServer } from '@moabualruz/rice-flow-api';
import { compareExchange, GOLDEN_FORMAT, type GoldenExchange, type GoldenFixture, loadFixtures, substitute } from './golden.js';
import { check, delay, type Scenario, type ScenarioContext, ScenarioFailure } from './scenario.js';

/** Default location of the recorded Camunda 8.10 conformance fixtures, relative to the repository root. */
export const DEFAULT_GOLDEN_DIR = 'packages/api/test/fixtures/camunda-8.10';

export interface KnownDifference {
  readonly expectedStatus: number;
  readonly reason: string;
}

/**
 * Steps whose bytes differ from the recorded Camunda 8.10.12 fixture due to owned-engine text, product policy,
 * or Camunda H2 async-exporter lag in the recording. Every entry enforces two guards:
 * 1) If a listed step starts matching byte-for-byte, the run fails so stale entries cannot linger.
 * 2) The live response must still return `expectedStatus`, so unexpected HTTP errors fail hard.
 */
export const KNOWN_DIFFERENCES: Readonly<Record<string, KnownDifference>> = {
  'expression-evaluation/unknown variable': {
    expectedStatus: 200,
    reason: 'FEEL warning text comes from the owned FEEL engine (U01), not FEEL-Scala',
  },
  'expression-evaluation/function error': {
    expectedStatus: 200,
    reason: 'FEEL warning text comes from the owned FEEL engine (U01), not FEEL-Scala',
  },
  'expression-evaluation/syntax error': {
    expectedStatus: 400,
    reason: 'FEEL parser message comes from the owned FEEL engine (U01), not FEEL-Scala',
  },
  'forms/form by key': {
    expectedStatus: 200,
    reason: 'forms.json recorded Camunda H2 async-exporter 404 right after deploy; rice-flow persists synchronously (camunda-forms-resources.test.ts)',
  },
  'forms/process definition': {
    expectedStatus: 200,
    reason: 'forms.json recorded Camunda H2 async-exporter 404 right after deploy; rice-flow persists synchronously (camunda-forms-resources.test.ts)',
  },
  'forms/start form': {
    expectedStatus: 200,
    reason: 'forms.json recorded Camunda H2 async-exporter 404 right after deploy; rice-flow persists synchronously (camunda-forms-resources.test.ts)',
  },
  'forms/no start form': {
    expectedStatus: 204,
    reason: 'forms.json recorded Camunda H2 async-exporter 404 right after deploy; rice-flow returns 204 (camunda-forms-resources.test.ts)',
  },
  'resources/get resource': {
    expectedStatus: 200,
    reason: 'resources.json recorded Camunda H2 async-exporter 404 right after deploy; rice-flow persists synchronously (camunda-forms-resources.test.ts)',
  },
  'resources/content': {
    expectedStatus: 200,
    reason: 'resources.json recorded Camunda H2 async-exporter 404 right after deploy; rice-flow returns content synchronously (camunda-forms-resources.test.ts)',
  },
  'resources/binary content': {
    expectedStatus: 200,
    reason: 'resources.json recorded Camunda H2 async-exporter 404 right after deploy; rice-flow returns binary content synchronously (camunda-forms-resources.test.ts)',
  },
  'resources/deploy unsupported file': {
    expectedStatus: 400,
    reason: 'Deployment rejects non-.bpmn/.dmn/.form/.rpa resources with deploy.unsupported-resource (runtime-services/test/resources.test.mjs)',
  },
  'statistics/jobs global': {
    expectedStatus: 200,
    reason: 'statistics.json recorded 0 from Camunda H2 RDBMS job-stats lag; rice-flow returns live counts (camunda-statistics.test.ts)',
  },
  'statistics/jobs by types': {
    expectedStatus: 200,
    reason: 'statistics.json recorded empty items from Camunda H2 RDBMS job-stats lag; rice-flow returns live counts (camunda-statistics.test.ts)',
  },
  'statistics/jobs by types paged': {
    expectedStatus: 200,
    reason: 'statistics.json recorded empty items from Camunda H2 RDBMS job-stats lag; rice-flow returns live counts (camunda-statistics.test.ts)',
  },
  'statistics/jobs by workers': {
    expectedStatus: 200,
    reason: 'statistics.json recorded empty items from Camunda H2 RDBMS job-stats lag; rice-flow returns live counts (camunda-statistics.test.ts)',
  },
  'statistics/jobs time series': {
    expectedStatus: 200,
    reason: 'statistics.json recorded empty items from Camunda H2 RDBMS job-stats lag; rice-flow returns live counts (camunda-statistics.test.ts)',
  },
  'statistics/jobs time series hourly': {
    expectedStatus: 200,
    reason: 'statistics.json recorded empty items from Camunda H2 RDBMS job-stats lag; rice-flow returns live counts (camunda-statistics.test.ts)',
  },
  'cluster-status/topology': {
    expectedStatus: 200,
    reason: 'Topology reports live Temporal host, port, serverVersion and GATEWAY_VERSION rather than recorded Docker Zeebe literals (camunda-cluster-feel.test.ts)',
  },
  'deployment-validation/broken bpmn': {
    expectedStatus: 400,
    reason: 'XML parser diagnostic comes from rice-flow-bpmn rather than Camunda Java Xerces XSD validation',
  },
  'instance-operations/delete again': {
    expectedStatus: 404,
    reason: 'rice-flow deletes instance history synchronously so repeated deletion answers 404 NOT_FOUND rather than Camunda async batch-delete 204',
  },
};

const DATA_TABLES = [
  'rf_entity',
  'rf_search_outbox',
  'rf_watermark',
  'rf_job_outcome',
  'rf_message',
  'rf_message_correlation',
  'rf_subscription',
  'rf_start',
  'rf_active_start',
  'rf_delivery',
  'rf_operation',
].join(', ');

export function goldenDir(repoRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  return resolve(repoRoot, env.RICE_FLOW_E2E_GOLDEN_DIR ?? DEFAULT_GOLDEN_DIR);
}

function requestInit(ctx: ScenarioContext, exchange: GoldenExchange, values: ReadonlyMap<string, string>): RequestInit {
  const headers = new Headers();
  for (const [name, value] of Object.entries(exchange.request.headers ?? {})) headers.set(name, substitute(value, values));
  headers.set('authorization', `Bearer ${ctx.keys.admin}`);
  if (exchange.request.multipart) {
    const form = new FormData();
    for (const part of exchange.request.multipart) {
      const bytes = readFileSync(join(ctx.goldenDir, part.file));
      form.append(part.field, new Blob([bytes], { type: part.contentType }), basename(part.file));
    }
    return { method: exchange.request.method, headers, body: form };
  }
  if (exchange.request.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json');
  return { method: exchange.request.method, headers, ...(exchange.request.body !== undefined ? { body: substitute(exchange.request.body, values) } : {}) };
}

export async function replayFixture(ctx: ScenarioContext, golden: GoldenFixture): Promise<void> {
  const values = new Map<string, string>();
  for (const exchange of golden.exchanges) {
    const deadline = Date.now() + (exchange.settleMs ?? 0);
    for (;;) {
      const attempt = new Map(values);
      const response = await fetch(`${ctx.httpUrl}${substitute(exchange.request.path, values)}`, { ...requestInit(ctx, exchange, values), signal: AbortSignal.timeout(30_000) });
      const outcome = compareExchange(exchange, { status: response.status, headers: response.headers, body: await response.text() }, attempt);
      if (outcome.ok) {
        for (const [name, value] of attempt) values.set(name, value);
        break;
      }
      if (Date.now() >= deadline) throw new ScenarioFailure(`${golden.scenario} / ${exchange.name}: ${outcome.problems.join('; ')}`);
      await delay(250);
    }
  }
}

function loadConformanceFixtures(dir: string): { readonly missing: boolean; readonly fixtures: Map<string, ConformanceFixture> } {
  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((file) => file.endsWith('.json'))
      .sort();
  } catch {
    return { missing: true, fixtures: new Map() };
  }
  const fixtures = new Map<string, ConformanceFixture>();
  for (const file of files) {
    const parsed = JSON.parse(readFileSync(join(dir, file), 'utf8')) as Partial<ConformanceFixture & { format?: string }>;
    if (parsed.format === GOLDEN_FORMAT) return { missing: false, fixtures: new Map() };
    if (typeof parsed.scenario !== 'string' || typeof parsed.camundaVersion !== 'string' || !Array.isArray(parsed.exchanges)) continue;
    fixtures.set(parsed.scenario, parsed as ConformanceFixture);
  }
  return { missing: false, fixtures };
}

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

async function startIsolatedGoldenServer(ctx: ScenarioContext): Promise<{
  readonly httpUrl: string;
  resetStore(): Promise<void>;
  close(): Promise<void>;
}> {
  if (!ctx.env || !ctx.docker) {
    return {
      httpUrl: ctx.httpUrl,
      async resetStore() {},
      async close() {},
    };
  }
  const db = `riceflow_golden_${ctx.backend}`;
  const exists = await ctx.docker.execIn('postgres', ['psql', '-U', 'postgres', '-d', 'riceflow', '-tc', `SELECT 1 FROM pg_database WHERE datname = '${db}'`]);
  if (exists.code === 0 && exists.stdout.trim() === '1') {
    await ctx.docker.execIn('postgres', ['psql', '-U', 'postgres', '-d', 'riceflow', '-c', `DROP DATABASE ${db} WITH (FORCE)`]);
  }
  await ctx.docker.execIn('postgres', ['psql', '-U', 'postgres', '-d', 'riceflow', '-c', `CREATE DATABASE ${db}`]);
  const pgUrl = ctx.env.postgres.url.replace(/\/riceflow$/, `/${db}`);
  const indexPrefix = `rf-golden-${ctx.backend}-${Date.now()}`;
  const keyOffset = ctx.backend === 'opensearch' ? 200_000_000_000n : 100_000_000_000n;
  const server = await startUnifiedServer({
    auth: {
      apiKeys: [
        { sha256: sha256(ctx.keys.admin), principal: { subject: 'e2e-admin', roles: ['admin'], namespaces: ['*'], tenants: ['*'] } },
        { sha256: sha256(ctx.keys.reader), principal: { subject: 'e2e-reader', roles: ['reader'], namespaces: ['*'], tenants: ['*'] } },
      ],
    },
    temporal: { http: { upstream: ctx.env.temporal.httpAddress }, grpc: { upstream: ctx.env.temporal.grpcAddress }, namespace: ctx.env.temporal.namespace },
    listen: { host: '127.0.0.1', httpPort: 0, grpcPort: 0 },
    store: { postgres: { url: pgUrl } },
    search: ctx.backend === 'opensearch' && ctx.env.opensearch ? { backend: 'opensearch', url: ctx.env.opensearch.url, indexPrefix } : { backend: 'postgres' },
    workers: true,
    taskQueue: `rice-flow-bpmn-golden-${ctx.backend}-${Date.now()}`,
  });
  await ctx.docker.execIn('postgres', ['psql', '-U', 'postgres', '-d', db, '-c', `UPDATE rice_flow.rf_key_counter SET next = next + ${keyOffset} WHERE id = 1`]);
  return {
    httpUrl: `http://127.0.0.1:${server.http.port}`,
    async resetStore() {
      await ctx.docker!.execIn('postgres', [
        'psql',
        '-U',
        'postgres',
        '-d',
        db,
        '-c',
        `TRUNCATE ${DATA_TABLES.split(', ')
          .map((t) => `rice_flow.${t}`)
          .join(', ')}`,
      ]);
      if (ctx.backend === 'opensearch' && ctx.env?.opensearch) {
        await fetch(`${ctx.env.opensearch.url}/${indexPrefix}-*/_delete_by_query?refresh=true&ignore_unavailable=true`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"query":{"match_all":{}}}',
        });
      }
    },
    close: () => server.close(),
  };
}

export function verifyConformanceRun(
  scenarioId: string,
  fixture: ConformanceFixture,
  run: Parameters<typeof compare>[1],
  knownDifferences: Readonly<Record<string, KnownDifference>> = KNOWN_DIFFERENCES,
): string[] {
  const failures: string[] = [];
  const differences = compare(fixture, run);
  const known = Object.keys(knownDifferences).filter((key) => key.startsWith(`${scenarioId}/`));
  const unexpected = differences.filter((d) => !known.includes(`${scenarioId}/${d.step}`));
  for (const diff of unexpected) {
    failures.push(`${scenarioId}/${diff.step}: expected ${diff.expected}, got ${diff.actual}`);
  }
  for (const key of known) {
    const stepName = key.slice(scenarioId.length + 1);
    const actualExchange = run.exchanges.find((exchange) => exchange.name === stepName);
    const expectedStatus = knownDifferences[key].expectedStatus;
    if (!actualExchange) {
      failures.push(`${key}: missing exchange in run`);
      continue;
    }
    if (actualExchange.response.status !== expectedStatus) {
      failures.push(`${key}: status ${actualExchange.response.status}, expected ${expectedStatus}`);
    }
    if (!differences.some((d) => `${scenarioId}/${d.step}` === key)) {
      failures.push(`${key} now matches; remove it from KNOWN_DIFFERENCES`);
    }
  }
  return failures;
}

export async function runCamundaConformanceSuite(ctx: ScenarioContext, fixtures: ReadonlyMap<string, ConformanceFixture>): Promise<void> {
  for (const scenario of SCENARIOS) {
    const fixture = fixtures.get(scenario.id);
    if (!fixture) throw new ScenarioFailure(`missing Camunda 8.10 fixture for ${scenario.id}`);
    if (fixture.exchanges.length !== scenario.steps.length) {
      throw new ScenarioFailure(`${scenario.id}: expected ${scenario.steps.length} fixture exchanges, got ${fixture.exchanges.length}`);
    }
  }
  const isolated = await startIsolatedGoldenServer(ctx);
  const failures: string[] = [];
  try {
    const transport = fetchTransport(isolated.httpUrl, { authorization: `Bearer ${ctx.keys.admin}` });
    for (const scenario of SCENARIOS) {
      await isolated.resetStore();
      const fixture = fixtures.get(scenario.id)!;
      try {
        const run = await runScenario(scenario, transport);
        for (const msg of verifyConformanceRun(scenario.id, fixture, run)) {
          ctx.log(`golden diff [${ctx.backend}] ${msg}`);
          failures.push(msg.split(':')[0]);
        }
      } catch (error) {
        const msg = `${scenario.id}: ${error instanceof Error ? error.message : String(error)}`;
        ctx.log(`golden error [${ctx.backend}] ${msg}`);
        failures.push(scenario.id);
      }
    }
  } finally {
    await isolated.close();
  }
  if (failures.length > 0) {
    throw new ScenarioFailure(`${failures.length} conformance difference(s):\n${failures.join('\n')}`);
  }
}

export function goldenScenarios(dir: string): readonly Scenario[] {
  const conformance = loadConformanceFixtures(dir);
  if (!conformance.missing && conformance.fixtures.size > 0) {
    return [
      {
        id: 'golden.fixtures',
        gate: 'G5',
        title: `Byte-level replay of ${SCENARIOS.length} Camunda 8.10 conformance scenarios`,
        needs: ['U15', 'U16'],
        perBackend: true,
        timeoutMs: 300_000,
        run: (ctx) => runCamundaConformanceSuite(ctx, conformance.fixtures),
      },
    ];
  }
  let loaded: ReturnType<typeof loadFixtures>;
  try {
    loaded = loadFixtures(dir);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return [{ id: 'golden.fixtures', gate: 'G5', title: 'Golden fixtures are well formed', needs: ['U15', 'U16'], run: async () => check(false, message) }];
  }
  if (loaded.missing || loaded.fixtures.length === 0) {
    return [
      {
        id: 'golden.fixtures',
        gate: 'G5',
        title: 'Byte-level comparison against recorded Camunda 8.10 golden fixtures',
        needs: ['U15', 'U16'],
        perBackend: true,
        run: async () => check(false, `no golden fixtures recorded in ${dir} yet (recorder owned by U15 and U16)`),
      },
    ];
  }
  return loaded.fixtures.map((golden) => ({
    id: `golden.${golden.scenario}`,
    gate: 'G5' as const,
    title: `Byte-level replay of ${golden.file} (${golden.source.product} ${golden.source.version})`,
    needs: ['U15', 'U16'] as const,
    perBackend: true,
    timeoutMs: 120_000,
    run: (ctx: ScenarioContext) => replayFixture(ctx, golden),
  }));
}
