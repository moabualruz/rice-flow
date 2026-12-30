// Records golden fixtures for the byte-level `/v2` conformance harness from a real Camunda 8.10 run.
//
//   npx tsx tools/camunda-golden.ts record [--base http://127.0.0.1:8080] [--only <scenario id>[,<id>]] [--image camunda/camunda:8.10.12]
//     [--scenarios <module exporting SCENARIOS> --out <fixture dir>]   (another unit's scenarios, same container session)
//
// Without --base it starts a disposable, uniquely named Camunda container (non-production use, H2 secondary storage,
// unprotected API) on the `desktop-linux` Docker context (override with --docker-context), records every scenario and
// removes the container. Each scenario is recorded on a fresh instance of state it creates itself (unique ids per
// recording are avoided: scenarios use fixed ids and the container is fresh), and written to
// test/fixtures/camunda-8.10/<scenario>.json. A scenario that fails to record fails the run.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isMain } from '../../../scripts/is-main.mjs';
import { fetchTransport, type GoldenFixture, runScenario, type Scenario } from '../src/camunda/conformance/scenario.ts';
import { SCENARIOS } from '../src/camunda/conformance/scenarios.ts';

const run = promisify(execFile);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const FIXTURE_DIR = join(ROOT, 'test/fixtures/camunda-8.10');

async function startCamunda(context: string, image: string): Promise<{ base: string; stop: () => Promise<void> }> {
  const name = `rice-flow-camunda-golden-${randomBytes(4).toString('hex')}`;
  const docker = (...args: string[]) => run('docker', ['--context', context, ...args]);
  await docker(
    'run',
    '-d',
    '--rm',
    '--name',
    name,
    '-p',
    '127.0.0.1::8080',
    '-e',
    'CAMUNDA_DATA_SECONDARYSTORAGE_TYPE=rdbms',
    '-e',
    'CAMUNDA_DATA_SECONDARYSTORAGE_RDBMS_URL=jdbc:h2:mem:camunda;DB_CLOSE_DELAY=-1;MODE=PostgreSQL',
    '-e',
    'CAMUNDA_DATA_SECONDARYSTORAGE_RDBMS_USERNAME=sa',
    '-e',
    'CAMUNDA_DATA_SECONDARYSTORAGE_RDBMS_PASSWORD=',
    '-e',
    'CAMUNDA_SECURITY_AUTHENTICATION_UNPROTECTEDAPI=true',
    '-e',
    'CAMUNDA_SECURITY_AUTHORIZATIONS_ENABLED=false',
    image,
  );
  const stop = async () => {
    await docker('rm', '-f', name).catch(() => undefined);
  };
  try {
    const { stdout } = await docker('port', name, '8080/tcp');
    const base = `http://127.0.0.1:${/:(\d+)\s*$/m.exec(stdout.trim())?.[1]}`;
    const until = Date.now() + 180_000;
    for (;;) {
      const ok = await fetch(`${base}/v2/topology`).then(
        async (response) => response.ok && ((await response.json()) as { brokers: { partitions: { health: string }[] }[] }).brokers[0]?.partitions[0]?.health === 'healthy',
        () => false,
      );
      if (ok) break;
      if (Date.now() > until) throw new Error('Camunda did not become healthy');
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return { base, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function main(args: readonly string[]): Promise<number> {
  const value = (name: string) => {
    const at = args.indexOf(name);
    return at === -1 ? undefined : args[at + 1];
  };
  if (args[0] !== 'record') {
    console.error('usage: camunda-golden record [--base <url>] [--only <ids>] [--image <ref>] [--docker-context <name>] [--scenarios <module> --out <dir>]');
    return 2;
  }
  const image = value('--image') ?? 'camunda/camunda:8.10.12';
  const only = value('--only')?.split(',');
  const started = value('--base') ? undefined : await startCamunda(value('--docker-context') ?? 'desktop-linux', image);
  const base = value('--base') ?? (started?.base as string);
  let failures = 0;
  try {
    const topology = (await (await fetch(`${base}/v2/topology`)).json()) as { gatewayVersion: string };
    // Scenarios of another worktree (a unit that owns new endpoints) are recorded in the same container session:
    // --scenarios <module exporting SCENARIOS> --out <fixture dir of that worktree>.
    const external = value('--scenarios');
    const scenarios: readonly Scenario[] = external ? ((await import(resolve(external))) as { SCENARIOS: readonly Scenario[] }).SCENARIOS : SCENARIOS;
    const fixtureDir = value('--out') ? resolve(value('--out') as string) : FIXTURE_DIR;
    mkdirSync(fixtureDir, { recursive: true });
    for (const scenario of scenarios) {
      if (only && !only.includes(scenario.id)) continue;
      try {
        const { exchanges } = await runScenario(scenario, fetchTransport(base));
        const fixture: GoldenFixture = { scenario: scenario.id, camundaVersion: topology.gatewayVersion, recordedAt: new Date().toISOString(), exchanges };
        writeFileSync(join(fixtureDir, `${scenario.id}.json`), `${JSON.stringify(fixture, null, 2)}\n`);
        console.log(`recorded ${scenario.id} (${exchanges.length} exchanges)`);
      } catch (error) {
        failures += 1;
        console.error(`FAILED ${scenario.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } finally {
    await started?.stop();
  }
  return failures ? 1 : 0;
}

if (isMain(import.meta)) process.exitCode = await main(process.argv.slice(2));
