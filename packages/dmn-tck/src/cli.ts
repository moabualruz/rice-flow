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
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadCorpus } from './corpus.js';
import { feelSliceEngine, isFeelSliceCase } from './feel-slice.js';
import { verifyCorpus } from './provenance.js';
import { outcomesFromRows, parseResultsCsv, score, writeResultsCsv } from './results.js';
import { ERROR_FLAGS, type ErrorFlag, reportRows, runTck, summarize, type TckEngine } from './runner.js';

function option(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

export async function main(args: readonly string[]): Promise<number> {
  const [command] = args;
  if (command === 'verify') {
    console.log(JSON.stringify(verifyCorpus()));
    return 0;
  }
  if (command === 'score') {
    const file = option(args, '--results');
    if (!file) throw new Error('score needs --results <tck_results.csv>');
    const result = score(loadCorpus(), outcomesFromRows(parseResultsCsv(readFileSync(file, 'utf8'))));
    console.log(JSON.stringify({ gated: result.gated, gatePassed: result.gatePassed, unknownKeys: result.unknownKeys.length }));
    return result.gatePassed ? 0 : 1;
  }
  if (command === 'run') {
    const modulePath = option(args, '--engine');
    if (!modulePath) throw new Error('run needs --engine <module>');
    const slice = option(args, '--slice');
    if (slice !== undefined && slice !== 'feel') throw new Error(`unknown slice ${slice}`);
    const errorFlag = option(args, '--error-flag') ?? 'strict';
    if (!ERROR_FLAGS.includes(errorFlag as ErrorFlag)) throw new Error(`unknown --error-flag ${errorFlag}`);
    const module = await import(pathToFileURL(resolve(modulePath)).href);
    const engine: TckEngine = slice === 'feel' ? feelSliceEngine(await module.createFeelSliceEvaluator()) : await module.createTckEngine();
    const report = await runTck(engine, loadCorpus(), { errorFlag: errorFlag as ErrorFlag, ...(slice === 'feel' ? { select: isFeelSliceCase } : {}) });
    const out = option(args, '--out');
    if (out) {
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
      writeFileSync(join(out, 'tck_results.csv'), writeResultsCsv(reportRows(report)));
    }
    console.log(summarize(report));
    if (slice === 'feel') console.log(`  FEEL slice: ${report.selected} test cases ${report.selectionPassed ? 'PASS' : 'FAIL'}`);
    return (slice === 'feel' ? report.selectionPassed : report.score.gatePassed) ? 0 : 1;
  }
  console.error('usage: rice-flow-dmn-tck run --engine <module> [--slice feel] [--out <dir>] | score --results <csv> | verify');
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(`rice-flow-dmn-tck: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 2;
    },
  );
}
