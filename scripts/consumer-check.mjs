// consumer-check.mjs: install the packed packages in a new project outside the workspace, load every entry point and run one
// small model through FEEL, DMN and the BPMN engine. The workspace hides a missing file, export or dependency; this shows it.
//
//   node scripts/consumer-check.mjs                      every package from this tree
//   node scripts/consumer-check.mjs --published a,b,c    these packages from the registry of the npm configuration instead
//
// Needs `npm run build` first and a registry for the third-party packages. The project is removed at the end.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { undeclaredImports } from './declared-imports.mjs';
import { packAll } from './publish.mjs';

// Published as they are; a version on the registry never changes. A new version has to declare them.
const KNOWN_UNDECLARED = {
  '@moabualruz/rice-flow-decision-engine@0.1.0': ['@floken-io/feel', '@floken-io/dmn'],
  '@moabualruz/rice-flow-workflow-engine@0.1.0': ['@temporalio/common'],
};

const args = process.argv.slice(2);
const names = args[1]?.split(',').map((name) => name.trim()) ?? [];
if (args.length > 0 && (args.length !== 2 || args[0] !== '--published' || names.includes(''))) {
  console.error('usage: node scripts/consumer-check.mjs [--published <package,...>]');
  process.exit(2);
}
const published = new Set(names);
const dir = mkdtempSync(join(tmpdir(), 'rice-flow-consumer-'));
const run = (command, list) => {
  const result = spawnSync(command, list, { cwd: dir, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`${command} ${list[0]} failed (${result.status}):\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
};
try {
  const report = packAll(join(dir, 'packed'));
  for (const name of published) if (!report.some((p) => p.name.endsWith(`/rice-flow-${name}`))) throw new Error(`--published: unknown package ${name}`);
  const dependencies = Object.fromEntries(report.map((p) => [p.name, published.has(p.name.split('/rice-flow-')[1]) ? p.version : `file:packed/${p.filename}`]));
  const overrides = Object.fromEntries(Object.keys(dependencies).map((name) => [name, `$${name}`]));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'consumer', private: true, type: 'module', dependencies, overrides }));
  // Without install scripts: no rice-flow package has one, and loading must not depend on those of others.
  run('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts']);
  const undeclared = report.flatMap(({ name, version }) =>
    undeclaredImports(join(dir, 'node_modules', name))
      .filter((missing) => !KNOWN_UNDECLARED[`${name}@${version}`]?.includes(missing))
      .map((missing) => `${name} imports ${missing} without declaring it`),
  );
  if (undeclared.length > 0) throw new Error(undeclared.join('\n'));
  copyFileSync(fileURLToPath(new URL('./consumer-check.fixture.mjs', import.meta.url)), join(dir, 'consumer.mjs'));
  process.stdout.write(run(process.execPath, ['consumer.mjs']));
  console.log(`consumer-check: ok (${report.length} packages, ${published.size} from the registry)`);
} catch (error) {
  console.error(`consumer-check: ${error.message}`);
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
