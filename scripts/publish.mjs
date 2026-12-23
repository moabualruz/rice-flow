// publish.mjs: pack or publish one rice-flow package. No manifest names a registry; the operator supplies the private
// npm-hosted repository at publish time as RICE_FLOW_PUBLISH_REGISTRY, and this wrapper pins both the registry and the
// @moabualruz scope mapping to it (npm sends a scoped package to the scope mapping before any other setting). Each
// package runs `node ../../scripts/publish.mjs guard` as prepublishOnly, which refuses a publish this wrapper did not start.
//
//   node scripts/publish.mjs list                                  the packages that can be published, dependencies first
//   node scripts/publish.mjs pack <package|all> <destination directory>
//   RICE_FLOW_PUBLISH=1 RICE_FLOW_PUBLISH_REGISTRY=<private npm-hosted registry> node scripts/publish.mjs publish <package> [--dry-run]
//
// `pack` builds nothing: run `npm run build` first. It prints the tarball name, its sha256 and its npm integrity, which a
// consumer that vendors the tarball records next to it. `pack all` also writes that list to pack-report.json.
// A package with a `prepack` script carries the LICENSE and NOTICE of the repository; they are copied for the time of the pack.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCOPE = '@moabualruz/rice-flow-';
const NOTICES = ['LICENSE', 'NOTICE'];

// Every package that is not private, each after the packages it depends on, so a publish in this order never leaves a gap.
export function publishOrder(manifests) {
  const open = new Map(manifests.filter((m) => !m.private).map((m) => [m.name, m]));
  const order = [];
  while (open.size > 0) {
    const ready = [...open.values()].filter((m) => !Object.keys(m.dependencies ?? {}).some((name) => open.has(name)));
    if (ready.length === 0) throw new Error(`a dependency cycle between ${[...open.keys()].join(', ')}`);
    for (const { name } of ready) {
      order.push(name.slice(SCOPE.length));
      open.delete(name);
    }
  }
  return order;
}

const manifests = readdirSync(join(root, 'packages'))
  .sort()
  .map((dir) => JSON.parse(readFileSync(join(root, 'packages', dir, 'package.json'), 'utf8')));
export const PACKAGES = publishOrder(manifests);
export const HOSTED_PATH = '/repository/npm-hosted/';
const PUBLIC_HOST = /(?:^|\.)(?:npmjs\.(?:org|com)|yarnpkg\.com)\.?$/i;

export function normalRegistry(value) {
  if (!URL.canParse(value)) return '';
  const url = new URL(value);
  return `${url.origin}${url.pathname.replace(/\/?$/, '/')}`;
}

// The reason a target is refused, or an empty string when it may receive a package.
export function publishTargetError(target, operator = '') {
  if (!target || !URL.canParse(target)) return 'the registry is unset or not a URL (npm would default to npmjs)';
  const url = new URL(target);
  if (!/^https?:$/.test(url.protocol)) return 'the registry is not an http or https URL';
  if (url.search || url.hash || url.username || url.password) return 'the registry URL carries a query, a fragment or credentials';
  if (PUBLIC_HOST.test(url.hostname)) return 'the registry is the public npm registry';
  if (url.pathname.replace(/\/?$/, '/') !== HOSTED_PATH) return 'the registry is not the private npm-hosted repository (a group is never a publish target)';
  if (operator && normalRegistry(operator) !== normalRegistry(target)) return 'the registry is not the one RICE_FLOW_PUBLISH_REGISTRY names';
  return '';
}

// guardError: the prepublishOnly check, from the environment npm gives a lifecycle script.
export function guardError(env) {
  if (env.RICE_FLOW_PUBLISH !== '1') return 'set RICE_FLOW_PUBLISH=1 only for an authorized publish';
  const target = env.RICE_FLOW_PUBLISH_TARGET ?? '';
  if (!target) return 'publish through scripts/publish.mjs, which pins the registry and the scope mapping; a raw npm publish cannot be checked';
  const problem = publishTargetError(target, env.RICE_FLOW_PUBLISH_REGISTRY ?? '');
  if (problem) return problem;
  if (normalRegistry(env.npm_config_registry ?? '') !== normalRegistry(target)) return 'the registry npm was given differs from RICE_FLOW_PUBLISH_TARGET';
  return '';
}

function fail(message, code = 1) {
  console.error(`publish: ${message}`);
  process.exit(code);
}

function packageDir(name) {
  if (!PACKAGES.includes(name)) fail(`unknown package ${JSON.stringify(name)}; expected one of ${PACKAGES.join(', ')}`, 2);
  return join(root, 'packages', name);
}

function pack(name, destination) {
  if (!destination) fail('pack needs a destination directory', 2);
  const out = resolve(destination);
  mkdirSync(out, { recursive: true });
  const result = spawnSync('npm', ['pack', '--json', '--pack-destination', out], { cwd: packageDir(name), encoding: 'utf8' });
  if (result.status !== 0) fail(`npm pack failed (${result.status})`);
  const [entry] = JSON.parse(result.stdout);
  const bytes = readFileSync(join(out, entry.filename));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  return { name: entry.name, version: entry.version, filename: entry.filename, sha256, integrity };
}

export function packAll(destination) {
  const report = PACKAGES.map((name) => pack(name, destination));
  writeFileSync(join(resolve(destination), 'pack-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

// The lifecycle scripts prepack and postpack of a package, run in its directory.
function notices(action) {
  if (dirname(process.cwd()) !== join(root, 'packages')) fail('notices runs in a package directory, from its prepack and postpack scripts', 2);
  for (const file of NOTICES) {
    if (action === 'add') copyFileSync(join(root, file), file);
    else if (action === 'remove') unlinkSync(file);
    else fail('usage: publish.mjs notices <add|remove>', 2);
  }
}

function publish(name, rest) {
  const dryRun = rest.length === 1 && rest[0] === '--dry-run';
  if (rest.length > 0 && !dryRun) fail('publish takes only --dry-run', 2);
  const problem = publishTargetError(process.env.RICE_FLOW_PUBLISH_REGISTRY ?? '');
  if (problem) fail(`refusing to publish: ${problem}. Set RICE_FLOW_PUBLISH_REGISTRY to the private npm-hosted registry.`);
  const target = normalRegistry(process.env.RICE_FLOW_PUBLISH_REGISTRY);
  const flags = ['publish', '--ignore-scripts=false', `--registry=${target}`, `--@moabualruz:registry=${target}`, ...(dryRun ? ['--dry-run'] : [])];
  const result = spawnSync('npm', flags, { cwd: packageDir(name), env: { ...process.env, RICE_FLOW_PUBLISH_TARGET: target }, stdio: 'inherit' });
  process.exit(result.status ?? 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, name, ...rest] = process.argv.slice(2);
  if (command === 'guard') {
    const problem = guardError(process.env);
    if (problem) fail(`refusing to publish: ${problem}.`);
    console.log('publish: guard passed');
  } else if (command === 'list') console.log(PACKAGES.join('\n'));
  else if (command === 'notices') notices(name);
  else if (command === 'pack') console.log(JSON.stringify(name === 'all' ? packAll(rest[0]) : pack(name, rest[0]), null, 2));
  else if (command === 'publish') publish(name, rest);
  else fail('usage: node scripts/publish.mjs <list|pack|publish> <package> [...]', 2);
}
