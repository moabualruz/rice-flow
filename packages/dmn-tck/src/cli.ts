#!/usr/bin/env node
// The DMN TCK gate.
//
//   rice-flow-dmn-tck run --engine <module> [--slice feel] [--out <dir>] [--error-flag strict|expected|ignore]
//   rice-flow-dmn-tck score --results <tck_results.csv>
//   rice-flow-dmn-tck verify
//
// `run` imports the engine module: `createTckEngine()` returning a TckEngine, or, with `--slice feel`,
// `createFeelSliceEvaluator()` returning a FeelSliceEvaluator. It writes report.json and tck_results.csv to --out and
// exits 0 only when the gate passes: every compliance level 2 and 3 test case for a full run, every slice test case for
// the FEEL slice. Unsupported, skipped and erroring test cases are failures; a missing or altered corpus throws.
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadCorpus } from './corpus.js';
import { feelSliceEngine, isFeelSliceCase } from './feel-slice.js';
import { verifyCorpus } from './provenance.js';
import { outcomesFromRows, parseResultsCsv, score, writeResultsCsv } from './results.js';
import { ERROR_FLAGS, type ErrorFlag, reportRows, runTck, summarize, type TckEngine } from './runner.js';

function writeReports(out: string, json: string, csv: string): void {
  mkdirSync(out, { recursive: true });
  const report = join(out, 'report.json');
  const results = join(out, 'tck_results.csv');
  for (const path of [report, results]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error(`expected a regular file at ${path}`);
  }
  const stage = mkdtempSync(join(out, '.tck-'));
  const previous = join(stage, 'previous.json');
  let keepBackup = false;
  try {
    writeFileSync(join(stage, 'report.json'), json);
    writeFileSync(join(stage, 'tck_results.csv'), csv);
    // Only the first rename needs undoing if the second fails.
    const existing = lstatSync(report, { throwIfNoEntry: false });
    if (existing) linkSync(report, previous);
    renameSync(join(stage, 'report.json'), report);
    try {
      renameSync(join(stage, 'tck_results.csv'), results);
    } catch (error) {
      if (existing) {
        keepBackup = true;
        renameSync(previous, report);
        keepBackup = false;
      } else unlinkSync(report);
      throw error;
    }
  } finally {
    if (!keepBackup) rmSync(stage, { recursive: true, force: true });
  }
}

function options(args: string[], names: string[]): Record<string, string | undefined> {
  const allowed = Object.fromEntries(names.map((name) => [name, { type: 'string' } as const]));
  const { values, tokens } = parseArgs({ args, options: allowed, tokens: true });
  for (const token of tokens) {
    if (token.kind === 'option' && !token.value?.trim()) throw new Error(`--${token.name} needs a value`);
  }
  return values;
}

export async function main(args: readonly string[]): Promise<number> {
  const [command, ...rest] = args;
  if (command === 'verify') {
    options(rest, []);
    console.log(JSON.stringify(verifyCorpus()));
    return 0;
  }
  if (command === 'score') {
    const file = options(rest, ['results']).results;
    if (!file) throw new Error('score needs --results <tck_results.csv>');
    const result = score(loadCorpus(), outcomesFromRows(parseResultsCsv(readFileSync(file, 'utf8'))));
    console.log(JSON.stringify({ gated: result.gated, gatePassed: result.gatePassed, unknownKeys: result.unknownKeys.length }));
    return result.gatePassed ? 0 : 1;
  }
  if (command === 'run') {
    const { engine: modulePath, slice, out, 'error-flag': errorFlag = 'strict' } = options(rest, ['engine', 'slice', 'out', 'error-flag']);
    if (!modulePath) throw new Error('run needs --engine <module>');
    if (slice !== undefined && slice !== 'feel') throw new Error(`unknown slice ${slice}`);
    if (!ERROR_FLAGS.includes(errorFlag as ErrorFlag)) throw new Error(`unknown --error-flag ${errorFlag}`);
    const module = await import(pathToFileURL(resolve(modulePath)).href);
    const engine: TckEngine = slice === 'feel' ? feelSliceEngine(await module.createFeelSliceEvaluator()) : await module.createTckEngine();
    const report = await runTck(engine, loadCorpus(), { errorFlag: errorFlag as ErrorFlag, ...(slice === 'feel' ? { select: isFeelSliceCase } : {}) });
    if (out) writeReports(out, `${JSON.stringify(report, null, 2)}\n`, writeResultsCsv(reportRows(report)));
    console.log(summarize(report));
    if (slice === 'feel') console.log(`  FEEL slice: ${report.selected} test cases ${report.selectionPassed ? 'PASS' : 'FAIL'}`);
    return (slice === 'feel' ? report.selectionPassed : report.score.gatePassed) ? 0 : 1;
  }
  console.error('usage: rice-flow-dmn-tck run --engine <module> [--slice feel] [--out <dir>] | score --results <csv> | verify');
  return 2;
}

if (import.meta.main ?? (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === import.meta.filename)) {
  process.exitCode = 2;
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`rice-flow-dmn-tck: ${error instanceof Error ? error.message : String(error)}`);
  }
}
