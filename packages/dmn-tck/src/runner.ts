// The engine-neutral runner. An engine loads the models of one test directory, then evaluates test cases; the runner
// compares every result node with its expected value and error flag, scores the whole corpus (anything not run fails)
// and writes a report and a TCK results file.
import { readFileSync } from 'node:fs';
import { keyString, modelFilesOf, type TckCorpus, type TckModelFile, type TckResultNode, type TckTestCase } from './corpus.js';
import { GATED_LEVELS } from './pin.js';
import { rowsFromOutcomes, score, type TckCaseOutcome, type TckResultRow, type TckScore } from './results.js';
import { type Comparison, compareValues, NUMBER_TOLERANCE, type TckActual } from './values.js';

export interface TckModelSource extends TckModelFile {
  readonly xml: string;
}

export interface TckLoadInput {
  /** The test directory, `level/dir`. */
  readonly folder: string;
  /** The test file's main model. */
  readonly mainModel: TckModelSource;
  /** Every model in the directory (main model first), so imports resolve. */
  readonly models: readonly TckModelSource[];
}

export interface TckResultValue {
  readonly value: TckActual;
  /** Errors the engine reported for this result. An `errorResult` node requires at least one; any other node requires none. */
  readonly errors?: readonly string[];
}

export type TckEvaluation =
  | { readonly status: 'evaluated'; readonly results: Readonly<Record<string, TckResultValue>> }
  | { readonly status: 'unsupported'; readonly reason: string };

/** What an engine implements to run the TCK. Results are keyed by result node name. */
export interface TckEngine<M = unknown> {
  readonly name: string;
  readonly version: string;
  load(input: TckLoadInput): M | Promise<M>;
  evaluate(model: M, testCase: TckTestCase): TckEvaluation | Promise<TckEvaluation>;
}

/**
 * 'strict' (default) checks the error flag both ways: an errorResult node needs a reported error and any other node none.
 * 'expected' needs a reported error on errorResult nodes only, so an error on another node whose value matches still
 * passes; the corpus holds pairs that no engine can satisfy under 'strict' (`10+null` with no errorResult in 0105 and
 * `10 + null` with one in 0100), and every full published vendor result passes both sides of them.
 * 'ignore' compares values only.
 */
export type ErrorFlag = 'strict' | 'expected' | 'ignore';
export const ERROR_FLAGS: readonly ErrorFlag[] = ['strict', 'expected', 'ignore'];

export interface RunOptions {
  /** Restricts which test cases run. Anything filtered out is scored `skipped`, so a filtered run never passes the gate. */
  readonly select?: (testCase: TckTestCase) => boolean;
  /** How reported errors are checked; see ErrorFlag. */
  readonly errorFlag?: ErrorFlag;
}

export interface TckReport {
  readonly format: 'rice-flow-dmn-tck-report';
  readonly formatVersion: 1;
  readonly engine: { readonly name: string; readonly version: string };
  readonly corpus: { readonly commit: string; readonly filesDigest: string };
  readonly comparison: { readonly numberTolerance: string; readonly errorFlag: ErrorFlag };
  readonly selected: number;
  /** True when every selected test case passed (the FEEL slice gate); the G1 gate is `score.gatePassed`. */
  readonly selectionPassed: boolean;
  readonly score: TckScore;
}

function checkNode(node: TckResultNode, result: TckResultValue | undefined, errorFlag: ErrorFlag): Comparison {
  if (result === undefined) return { equal: false, exact: false, reason: `no result for '${node.name}'` };
  const value = compareValues(node.expected, result.value);
  if (!value.equal) return { ...value, reason: `'${node.name}': ${value.reason}` };
  const reported = (result.errors?.length ?? 0) > 0;
  if ((errorFlag === 'strict' && reported !== node.errorResult) || (errorFlag === 'expected' && node.errorResult && !reported)) {
    return {
      equal: false,
      exact: false,
      reason: node.errorResult ? `'${node.name}': an error was expected but none was reported` : `'${node.name}': unexpected error: ${result.errors?.join('; ')}`,
    };
  }
  return value;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Evaluates one test case against a loaded model. */
export async function runCase<M>(engine: TckEngine<M>, model: M, testCase: TckTestCase, errorFlag: ErrorFlag = 'strict'): Promise<TckCaseOutcome> {
  let evaluation: TckEvaluation;
  try {
    evaluation = await engine.evaluate(model, testCase);
  } catch (error) {
    return { key: testCase.key, status: 'error', message: `evaluation threw: ${message(error)}` };
  }
  if (evaluation.status === 'unsupported') return { key: testCase.key, status: 'unsupported', message: evaluation.reason };
  if (evaluation.status !== 'evaluated') return { key: testCase.key, status: 'error', message: 'the engine returned no evaluation' };
  const failures: string[] = [];
  let exact = true;
  for (const node of testCase.results) {
    const check = checkNode(node, evaluation.results[node.name], errorFlag);
    if (!check.equal) failures.push(check.reason ?? node.name);
    exact &&= check.exact;
  }
  if (testCase.results.length === 0) failures.push('the test case has no result nodes');
  return failures.length > 0 ? { key: testCase.key, status: 'fail', message: failures.join('; ') } : { key: testCase.key, status: 'pass', exact };
}

const source = (file: TckModelFile): TckModelSource => ({ ...file, xml: readFileSync(file.path, 'utf8') });

/** Runs the engine over the corpus (or the selected part of it) and scores the whole corpus. */
export async function runTck<M>(engine: TckEngine<M>, corpus: TckCorpus, options: RunOptions = {}): Promise<TckReport> {
  const errorFlag = options.errorFlag ?? 'strict';
  const selected = corpus.testCases.filter((testCase) => options.select?.(testCase) ?? true);
  const outcomes: TckCaseOutcome[] = [];
  const loaded = new Map<string, { model: M } | { error: string }>();
  for (const testCase of selected) {
    const loadKey = `${testCase.key.folder}/${testCase.modelFile}`;
    let entry = loaded.get(loadKey);
    if (entry === undefined) {
      try {
        const models = modelFilesOf(testCase).map(source);
        entry = { model: await engine.load({ folder: testCase.key.folder, mainModel: models[0] as TckModelSource, models }) };
      } catch (error) {
        entry = { error: `model load failed: ${message(error)}` };
      }
      loaded.set(loadKey, entry);
    }
    outcomes.push('error' in entry ? { key: testCase.key, status: 'error', message: entry.error } : await runCase(engine, entry.model, testCase, errorFlag));
  }
  return {
    format: 'rice-flow-dmn-tck-report',
    formatVersion: 1,
    engine: { name: engine.name, version: engine.version },
    corpus: { commit: corpus.pin.commit, filesDigest: corpus.pin.filesDigest },
    comparison: { numberTolerance: NUMBER_TOLERANCE, errorFlag },
    selected: selected.length,
    selectionPassed: selected.length > 0 && outcomes.every((o) => o.status === 'pass'),
    score: score(corpus, outcomes),
  };
}

/** The report's outcomes as a TCK results file (the format published under TestResults/<vendor>/<version>/). */
export function reportRows(report: TckReport): TckResultRow[] {
  return rowsFromOutcomes(report.score.outcomes);
}

/** A short human summary, one line per level. */
export function summarize(report: TckReport): string {
  const lines = [`${report.engine.name} ${report.engine.version} on DMN TCK ${report.corpus.commit.slice(0, 12)}`];
  for (const [level, s] of Object.entries(report.score.byLevel)) {
    const gated = (GATED_LEVELS as readonly string[]).includes(level) ? 'gated' : 'reported';
    lines.push(
      `  ${level} (${gated}): ${s.passed}/${s.total} passed (${s.passedExact} exact), ${s.failed} failed, ${s.errored} errored, ${s.unsupported} unsupported, ${s.skipped} skipped`,
    );
  }
  const g = report.score.gated;
  lines.push(`  gate (levels 2 and 3): ${g.passed}/${g.total} ${report.score.gatePassed ? 'PASS' : 'FAIL'}`);
  return lines.join('\n');
}

export const outcomeKey = (outcome: TckCaseOutcome): string => keyString(outcome.key);
