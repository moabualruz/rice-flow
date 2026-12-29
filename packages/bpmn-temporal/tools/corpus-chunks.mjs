// Runs the execution corpus through the adapter in chunks (each chunk its own process and time-skipping server), then
// merges the chunk outcomes and pins them in test/corpus-expected.json. Chunks keep every run short, so a shared host
// can interleave other work; a chunk whose outcome file exists is skipped, so an interrupted run resumes.
//
//   node tools/corpus-chunks.mjs [--size 18] [--out <dir>] [--wrap '<command prefix>'] [--parallel] [--check]
//
// --wrap prefixes each chunk command (for example a host's heavy-work queue). --check compares with the pin instead of
// writing it. --parallel runs every missing chunk at once (each has its own server). The case list comes from the corpus
// loader, so a new case is never left out.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadCorpus } from '@moabualruz/rice-flow-bpmn-corpus';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({
  options: { parallel: { type: 'boolean' }, size: { type: 'string', default: '18' }, out: { type: 'string' }, wrap: { type: 'string', default: '' }, check: { type: 'boolean' } },
});
const size = Number(values.size);
const out = resolve(values.out ?? join(tmpdir(), 'rice-flow-corpus-chunks'));
mkdirSync(out, { recursive: true });

const ids = loadCorpus().cases.map((c) => c.id);
const wrap = values.wrap.trim() ? values.wrap.trim().split(/\s+/) : [];
const run = (command, env = {}) => {
  const [exe, ...args] = [...wrap, ...command];
  const result = spawnSync(exe, args, { cwd: root, env: { ...process.env, ...env }, stdio: 'inherit' });
  if (result.error) throw result.error;
  return result.status ?? 1;
};

const pending = [];
for (let i = 0, n = 1; i < ids.length; i += size, n++) {
  const file = join(out, `chunk-${n}.json`);
  if (!existsSync(file)) pending.push({ n, file, env: { RF_CORPUS_IDS: ids.slice(i, i + size).join(','), RF_CORPUS_CHUNK_OUT: file } });
}
const chunkCommand = ['node', '--import', 'tsx', '--test', 'test/corpus/corpus.test.mjs'];
const runAsync = (command, env) =>
  new Promise((done, fail) => {
    const [exe, ...args] = [...wrap, ...command];
    const child = spawn(exe, args, { cwd: root, env: { ...process.env, ...env }, stdio: 'inherit' });
    child.on('error', fail);
    child.on('close', (code) => done(code ?? 1));
  });
const runChunk = (chunk) => {
  console.log(`corpus-chunks: chunk ${chunk.n}${values.parallel ? ' started' : ''}`);
  return (values.parallel ? runAsync : run)(chunkCommand, chunk.env);
};
const statuses = values.parallel ? await Promise.all(pending.map(runChunk)) : pending.map(runChunk);
const failed = pending.filter((c, k) => statuses[k] !== 0 || !existsSync(c.file)).map((c) => c.n);
if (failed.length > 0) {
  console.error(`corpus-chunks: chunks ${failed.join(', ')} failed; rerun to resume`);
  process.exit(1);
}

const merged = Object.assign(
  {},
  ...ids
    .map((_, k) => k)
    .filter((k) => k % size === 0)
    .map((k) => JSON.parse(readFileSync(join(out, `chunk-${k / size + 1}.json`), 'utf8'))),
);
console.log(`corpus-chunks: ${Object.values(merged).filter((s) => s === 'passed').length}/${ids.length} passed`);
process.exit(
  run(
    ['node', '--import', 'tsx', '--test', '--test-name-pattern', 'pinned outcomes', 'test/corpus/corpus.test.mjs'],
    values.check ? { RF_CORPUS_CHECK: out } : { RF_CORPUS_MERGE: out },
  ),
);
