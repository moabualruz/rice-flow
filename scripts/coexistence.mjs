// Coexistence guard (plan gate G8): the bounded packages keep their identity strings, digests and Temporal patch ids
// while the standards engine family grows beside them. computeBoundedIdentity() reads the bounded sources and the built
// decision engine; the recorded snapshot lives in scripts/coexistence/bounded-identity.json.
//
//   node scripts/coexistence.mjs            compare the tree with the snapshot (exit 1 on any difference)
//   node scripts/coexistence.mjs --record   rewrite the snapshot; only for a deliberate identity change that is recorded
//                                           in the change description and docs/ORIGIN.md (AGENTS.md rules)
//
// Needs `npm run build` first: the evaluator implementation digest hashes the built decision engine and model files.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const snapshotPath = join(repoRoot, 'scripts/coexistence/bounded-identity.json');

/** File groups whose bytes are identity. `closed` groups also refuse new files; open groups only pin recorded files. */
export const groups = [
  { name: 'model-src', dir: 'packages/model/src', closed: false },
  { name: 'model-schema', dir: 'packages/model/schema', closed: true },
  { name: 'model-generated', dir: 'packages/model/generated', closed: false },
  { name: 'model-tools', dir: 'packages/model/tools', closed: true },
  { name: 'decision-engine-src', dir: 'packages/decision-engine/src', closed: true },
  { name: 'workflow-engine-src', dir: 'packages/workflow-engine/src', closed: true },
];
export const pinnedFiles = ['packages/model/profile/rice-flow-bounded-v1.json'];
export const boundedPackages = ['model', 'decision-engine', 'workflow-engine'];

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .flatMap((entry) => {
      const path = join(dir, entry);
      return statSync(path).isDirectory() ? walk(path) : [path];
    });
}

const sourceText = (root, pkg) =>
  walk(join(root, 'packages', pkg, 'src'))
    .filter((file) => file.endsWith('.ts'))
    .map((file) => readFileSync(file, 'utf8'));

const matches = (texts, pattern) => [...new Set(texts.flatMap((text) => [...text.matchAll(pattern)].map((match) => match[1])))].sort();

/** Manifest fields that are identity: name, module type, runtime dependencies and the export map. */
function manifestIdentity(root, pkg) {
  const manifest = JSON.parse(readFileSync(join(root, 'packages', pkg, 'package.json'), 'utf8'));
  return {
    name: manifest.name,
    type: manifest.type,
    dependencies: manifest.dependencies ?? {},
    peerDependencies: manifest.peerDependencies ?? {},
    exports: manifest.exports ?? {},
  };
}

async function evaluatorPin(root) {
  const entry = join(root, 'packages/decision-engine/dist/index.js');
  if (!existsSync(entry)) throw new Error('coexistence: packages/decision-engine/dist is missing; run npm run build first');
  const engine = await import(pathToFileURL(entry).href);
  const { id, kind, version, implementationDigest } = engine.evaluatorIdentity('owned');
  return { id, kind, version, implementationDigest };
}

export async function computeBoundedIdentity(root = repoRoot, { evaluator = true } = {}) {
  const files = {};
  for (const group of groups) for (const file of walk(join(root, group.dir))) files[relative(root, file)] = sha256(readFileSync(file));
  for (const file of pinnedFiles) if (existsSync(join(root, file))) files[file] = sha256(readFileSync(join(root, file)));

  const profile = JSON.parse(readFileSync(join(root, pinnedFiles[0]), 'utf8'));
  const schemas = Object.fromEntries(
    walk(join(root, 'packages/model/schema/model'))
      .filter((file) => file.endsWith('.schema.json'))
      .map((file) => [relative(root, file), JSON.parse(readFileSync(file, 'utf8')).$id]),
  );
  const workflowTexts = sourceText(root, 'workflow-engine');
  const allTexts = boundedPackages.flatMap((pkg) => sourceText(root, pkg));
  const workflowEntries = ['workflows.ts', 'bounded-workflows.ts'].map((file) => readFileSync(join(root, 'packages/workflow-engine/src', file), 'utf8'));

  return {
    profile: { id: profile.profileId, format: profile.format, formatVersion: profile.formatVersion, configurationVersion: profile.configurationVersion },
    schemas,
    identityStrings: matches(allTexts, /['"`](rice-flow[.-][A-Za-z0-9._/-]*)['"`]/g),
    temporal: {
      patchIds: matches(workflowTexts, /(?:patched|deprecatePatch)\(\s*'([^']+)'/g),
      signals: matches(workflowTexts, /defineSignal(?:<[^()]*>)?\(\s*'([^']+)'/g),
      queries: matches(workflowTexts, /defineQuery(?:<[^()]*>)?\(\s*'([^']+)'/g),
      updates: matches(workflowTexts, /defineUpdate(?:<[^()]*>)?\(\s*'([^']+)'/g),
      workflowTypes: matches(workflowEntries, /export async function (\w+)/g),
    },
    releaseFormats: matches(allTexts, /format: '([a-z-]+-release\/\d+)'/g),
    manifests: Object.fromEntries(boundedPackages.map((pkg) => [pkg, manifestIdentity(root, pkg)])),
    evaluator: evaluator ? await evaluatorPin(root) : undefined,
    files,
  };
}

/** Differences between a snapshot and the current identity, as readable lines. Open groups may gain files. */
export function compareIdentity(recorded, current) {
  const problems = [];
  const json = (value) => JSON.stringify(value);
  for (const key of ['profile', 'schemas', 'identityStrings', 'temporal', 'releaseFormats']) {
    if (json(recorded[key]) !== json(current[key])) problems.push(`${key} changed: recorded ${json(recorded[key])}, now ${json(current[key])}`);
  }
  for (const [pkg, manifest] of Object.entries(recorded.manifests)) {
    const now = current.manifests[pkg];
    for (const field of ['name', 'type', 'dependencies', 'peerDependencies']) {
      if (json(manifest[field]) !== json(now?.[field])) problems.push(`${pkg} manifest ${field} changed`);
    }
    // An added export subpath (a new document beside the bounded ones) is allowed; a recorded subpath must not change.
    for (const [subpath, target] of Object.entries(manifest.exports)) {
      if (json(target) !== json(now?.exports?.[subpath])) problems.push(`${pkg} export ${subpath} changed`);
    }
  }
  if (current.evaluator !== undefined && json(recorded.evaluator) !== json(current.evaluator)) {
    problems.push(`owned evaluator identity changed: recorded ${json(recorded.evaluator)}, now ${json(current.evaluator)}`);
  }
  for (const [file, digest] of Object.entries(recorded.files)) {
    if (!(file in current.files)) problems.push(`${file} removed`);
    else if (current.files[file] !== digest) problems.push(`${file} changed`);
  }
  for (const file of Object.keys(current.files)) {
    if (file in recorded.files) continue;
    const group = groups.find((entry) => file.startsWith(`${entry.dir}/`));
    if (group?.closed) problems.push(`${file} added to the closed group ${group.name}`);
  }
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const current = await computeBoundedIdentity();
  if (process.argv.includes('--record')) {
    writeFileSync(snapshotPath, `${JSON.stringify(current, null, 2)}\n`);
    console.log(`coexistence: recorded ${relative(repoRoot, snapshotPath)}`);
  } else {
    const problems = compareIdentity(JSON.parse(readFileSync(snapshotPath, 'utf8')), current);
    for (const problem of problems) console.error(`coexistence: ${problem}`);
    if (problems.length > 0) process.exitCode = 1;
    else console.log('coexistence: bounded identity unchanged');
  }
}
