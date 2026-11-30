// Byte-level scenarios: one per recorded golden fixture, replayed on every search backend.
import { readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { compareExchange, type GoldenExchange, type GoldenFixture, loadFixtures, substitute } from './golden.js';
import { check, delay, type Scenario, type ScenarioContext, ScenarioFailure } from './scenario.js';

/** Default location of the U15 and U16 recorder output, relative to the repository root. */
export const DEFAULT_GOLDEN_DIR = 'packages/api/test/golden/camunda';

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

export function goldenScenarios(dir: string): readonly Scenario[] {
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
