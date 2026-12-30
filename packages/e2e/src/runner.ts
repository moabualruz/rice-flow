// Scenario planning, execution with a timeout, and the pass, fail and blocked report.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SearchBackend } from './config.js';
import type { Gate, Scenario, ScenarioContext, Unit } from './scenario.js';

export type Status = 'pass' | 'fail' | 'blocked';

export interface ScenarioResult {
  readonly id: string;
  readonly gate: Gate | 'harness';
  readonly backend: SearchBackend | '-';
  readonly status: Status;
  readonly durationMs: number;
  readonly needs: readonly Unit[];
  readonly detail?: string;
}

export interface PlannedRun {
  readonly scenario: Scenario;
  readonly backend: SearchBackend;
}

/** Backend-independent scenarios run once, on the first backend; per-backend scenarios run on every backend. */
export function planRuns(scenarios: readonly Scenario[], backends: readonly SearchBackend[]): PlannedRun[] {
  const runs: PlannedRun[] = [];
  for (const [index, backend] of backends.entries()) {
    for (const scenario of scenarios) if (scenario.perBackend || index === 0) runs.push({ scenario, backend });
  }
  return runs;
}

export function selectScenarios(scenarios: readonly Scenario[], only: readonly string[]): Scenario[] {
  const ids = new Set<string>();
  for (const scenario of scenarios) {
    if (ids.has(scenario.id)) throw new Error(`duplicate scenario id ${scenario.id}`);
    ids.add(scenario.id);
  }
  if (only.length === 0) return [...scenarios];
  const selected = new Set<Scenario>();
  for (const prefix of only) {
    const matches = scenarios.filter((scenario) => scenario.id === prefix || scenario.id.startsWith(prefix.endsWith('.') ? prefix : `${prefix}.`));
    if (!prefix || !matches.length) throw new Error(`--only matches no scenario: ${JSON.stringify(prefix)}`);
    for (const match of matches) selected.add(match);
  }
  return scenarios.filter((scenario) => selected.has(scenario));
}

const DEFAULT_TIMEOUT_MS = 60_000;

export async function runScenario(run: PlannedRun, ctx: ScenarioContext): Promise<ScenarioResult> {
  const { scenario, backend } = run;
  const started = Date.now();
  const timeoutMs = scenario.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      scenario.run(ctx),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
    return { id: scenario.id, gate: scenario.gate, backend: scenario.perBackend ? backend : '-', status: 'pass', durationMs: Date.now() - started, needs: scenario.needs };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      id: scenario.id,
      gate: scenario.gate,
      backend: scenario.perBackend ? backend : '-',
      status: 'fail',
      durationMs: Date.now() - started,
      needs: scenario.needs,
      detail: detail.slice(0, 600),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const blocked = (run: PlannedRun, reason: string): ScenarioResult => ({
  id: run.scenario.id,
  gate: run.scenario.gate,
  backend: run.scenario.perBackend ? run.backend : '-',
  status: 'blocked',
  durationMs: 0,
  needs: run.scenario.needs,
  detail: reason,
});

export function summarize(results: readonly ScenarioResult[]): Record<Status, number> {
  const counts: Record<Status, number> = { pass: 0, fail: 0, blocked: 0 };
  for (const result of results) counts[result.status] += 1;
  return counts;
}

const cell = (text: string) => text.replaceAll('|', '\\|').replaceAll('\n', ' ');

export function renderMarkdown(results: readonly ScenarioResult[], meta: { readonly runId: string; readonly startedAt: string; readonly server: string }): string {
  const counts = summarize(results);
  const lines = [
    `# rice-flow end-to-end compatibility report`,
    '',
    `Run \`${meta.runId}\`, started ${meta.startedAt}, server: ${meta.server}.`,
    '',
    `Pass ${counts.pass}, fail ${counts.fail}, blocked ${counts.blocked}. Blocked and failed scenarios both keep their gate red.`,
    '',
    '| Scenario | Gate | Backend | Status | Needs | Detail |',
    '| --- | --- | --- | --- | --- | --- |',
    ...results.map((result) => `| ${result.id} | ${result.gate} | ${result.backend} | ${result.status} | ${result.needs.join(' ')} | ${cell(result.detail ?? '')} |`),
    '',
  ];
  return lines.join('\n');
}

export function writeReport(
  dir: string,
  results: readonly ScenarioResult[],
  meta: { readonly runId: string; readonly startedAt: string; readonly server: string },
): { json: string; markdown: string } {
  mkdirSync(dir, { recursive: true });
  const json = join(dir, `${meta.runId}.json`);
  const markdown = join(dir, `${meta.runId}.md`);
  writeFileSync(json, `${JSON.stringify({ ...meta, summary: summarize(results), results }, null, 2)}\n`);
  writeFileSync(markdown, renderMarkdown(results, meta));
  return { json, markdown };
}
