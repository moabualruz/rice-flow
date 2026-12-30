import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.ts';

const echo = fileURLToPath(new URL('./fixtures/echo-engine.mjs', import.meta.url));
const corpus = fileURLToPath(new URL('../corpus/', import.meta.url));

test('run passes the gate for a conforming engine and writes the report and the TCK results file', async (t) => {
  const out = mkdtempSync(join(tmpdir(), 'rice-flow-dmn-tck-out-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  assert.equal(await main(['run', '--engine', echo, '--out', out]), 0);
  const report = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'));
  assert.equal(report.score.gated.passed, 3437);
  assert.equal(readFileSync(join(out, 'tck_results.csv'), 'utf8').trim().split('\n').length, 3479);
});

test('score fails a published result that does not pass every gated test case', async () => {
  assert.equal(await main(['score', '--results', join(corpus, 'TestResults/Trisotech/13.2.0/tck_results.csv')]), 1);
});

test('verify succeeds and unknown commands are usage errors', async () => {
  assert.equal(await main(['verify']), 0);
  assert.equal(await main(['nope']), 2);
  await assert.rejects(main(['run']), /--engine/);
});

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
function invoke(entry, ...args) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', entry, ...args], { encoding: 'utf8', timeout: 10000 });
  assert.ifError(result.error);
  return result;
}

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rice-flow-tck-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('linked TCK command checks required arguments', (t) => {
  const link = join(scratch(t), 'rice-flow-dmn-tck');
  symlinkSync(cli, link);
  const result = invoke(link, 'run');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /run needs --engine/);
});

test('unfinished engine initialization fails the run', (t) => {
  const engine = join(scratch(t), 'never.mjs');
  writeFileSync(engine, 'export function createTckEngine() { return new Promise(() => {}); }');
  assert.equal(invoke(cli, 'run', '--engine', engine).status, 2);
});

test('invalid option values fail before engine import', () => {
  for (const args of [['--out'], ['--out', ''], ['--out', '  '], ['--out', '--slice', 'feel'], ['--slice'], ['--error-flag'], ['--out', 'ok', '--out']]) {
    const result = invoke(cli, 'run', '--engine', 'missing-engine.mjs', ...args);
    assert.equal(result.status, 2);
    assert.match(result.stderr, new RegExp(args[0]));
    assert.doesNotMatch(result.stderr, /missing-engine/);
  }
});

test('failed export preserves the previous report', async (t) => {
  const out = scratch(t);
  mkdirSync(join(out, 'tck_results.csv'));
  const report = join(out, 'report.json');
  writeFileSync(report, 'old');
  await assert.rejects(main(['run', '--engine', echo, '--out', out]), /tck_results.csv/);
  assert.equal(readFileSync(report, 'utf8'), 'old');
});

test('a failed second rename restores an old report or removes a new one', async (t) => {
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.endsWith('tck_results.csv')) throw new Error('CSV rename failed');
    rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  for (const existing of [true, false]) {
    const out = scratch(t);
    const report = join(out, 'report.json');
    const results = join(out, 'tck_results.csv');
    if (existing) writeFileSync(report, 'old');
    writeFileSync(results, 'old csv');
    await assert.rejects(main(['run', '--engine', echo, '--out', out]), /CSV rename failed/);
    assert.equal(existsSync(report), existing);
    if (existing) assert.equal(readFileSync(report, 'utf8'), 'old');
    assert.equal(readFileSync(results, 'utf8'), 'old csv');
  }
});

test('score reports conflicting rows without a stack trace', (t) => {
  const file = join(scratch(t), 'results.csv');
  writeFileSync(file, 'folder,file,case1,ERROR\nfolder,file,case1,SUCCESS\n');
  const result = invoke(cli, 'score', '--results', file);
  assert.equal(result.status, 2);
  assert.match(result.stderr.trim(), /^rice-flow-dmn-tck: .*folder\/file#case1.*$/);
});
