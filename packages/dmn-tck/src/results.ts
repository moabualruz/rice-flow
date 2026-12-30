// The TCK results file format (`tck_results.csv`: folder, test file, test case id, SUCCESS | ERROR | IGNORED, message),
// as published under TestResults/<vendor>/<version>/ and read by the TCK reporter, plus scoring against the corpus.
import type { TckCaseKey, TckCorpus } from './corpus.js';
import { keyString } from './corpus.js';
import { GATED_LEVELS, type TckLevel } from './pin.js';

export type TckPublishedResult = 'SUCCESS' | 'ERROR' | 'IGNORED';

export interface TckResultRow {
  readonly key: TckCaseKey;
  readonly result: TckPublishedResult;
  readonly message: string;
}

/** Splits CSV records; fields may be quoted (with doubled quotes) or bare, as the published files are. */
function csvRecords(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let quoted = false;
  let wasQuoted = false;
  for (let i = text.startsWith('\uFEFF') ? 1 : 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === '') {
      quoted = true;
      wasQuoted = true;
    } else if (c === ',') {
      record.push(wasQuoted ? field : field.trim());
      field = '';
      wasQuoted = false;
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      record.push(wasQuoted ? field : field.trim());
      if (record.length > 1 || record[0] !== '') records.push(record);
      record = [];
      field = '';
      wasQuoted = false;
    } else field += c;
  }
  if (quoted) throw new Error('unterminated quoted field in TCK results');
  record.push(wasQuoted ? field : field.trim());
  if (record.length > 1 || record[0] !== '') records.push(record);
  return records;
}

export function parseResultsCsv(text: string): TckResultRow[] {
  return csvRecords(text).map((fields, index) => {
    const [folder, testFile, id, result, message = ''] = fields;
    const upper = (result ?? '').toUpperCase();
    if (folder === undefined || testFile === undefined || id === undefined || !['SUCCESS', 'ERROR', 'IGNORED'].includes(upper)) {
      throw new Error(`malformed TCK results row ${index + 1}: ${fields.join(',')}`);
    }
    // One published file (openwerk/dmn 1.0.0) prefixes the folder with 'TestCases/'; the key is the same test case.
    return { key: { folder: folder.replace(/^TestCases\//, ''), testFile, id }, result: upper as TckPublishedResult, message };
  });
}

const quote = (value: string): string => `"${value.replaceAll('"', '""')}"`;

export function writeResultsCsv(rows: readonly TckResultRow[]): string {
  return rows.map((row) => [row.key.folder, row.key.testFile, row.key.id, row.result, row.message].map(quote).join(',')).join('\n') + (rows.length > 0 ? '\n' : '');
}

// ---------------------------------------------------------------------------------------------------------------
// Scoring

/** Per test case status. Only `pass` counts as passed; every other status, including `unsupported` and `skipped`, fails. */
export type TckStatus = 'pass' | 'fail' | 'error' | 'unsupported' | 'skipped';

export interface TckCaseOutcome {
  readonly key: TckCaseKey;
  readonly status: TckStatus;
  /** For a pass: true when every number matched exactly, without the tolerance. */
  readonly exact?: boolean;
  readonly message?: string;
}

export interface TckLevelSummary {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly errored: number;
  readonly unsupported: number;
  readonly skipped: number;
  readonly passedExact: number;
}

export interface TckScore {
  readonly byLevel: Readonly<Record<string, TckLevelSummary>>;
  /** Over the gated levels only. */
  readonly gated: TckLevelSummary;
  /** True when every gated test case passed. */
  readonly gatePassed: boolean;
  /** Outcome keys that name no corpus test case (ignored, as the TCK reporter does). */
  readonly unknownKeys: readonly string[];
  readonly outcomes: readonly (TckCaseOutcome & { readonly level: TckLevel })[];
}

const emptySummary = (): { -readonly [K in keyof TckLevelSummary]: number } => ({ total: 0, passed: 0, failed: 0, errored: 0, unsupported: 0, skipped: 0, passedExact: 0 });

/** Scores outcomes against the whole corpus: a corpus test case without an outcome is `skipped`, which fails. */
export function score(corpus: TckCorpus, outcomes: readonly TckCaseOutcome[]): TckScore {
  const byKey = new Map<string, TckCaseOutcome>();
  for (const outcome of outcomes) {
    const key = keyString(outcome.key);
    const prior = byKey.get(key);
    if (prior && (prior.status !== outcome.status || (prior.status === 'pass' && (prior.exact ?? true) !== (outcome.exact ?? true)))) {
      throw new Error(`conflicting outcomes for ${key}`);
    }
    byKey.set(key, outcome);
  }
  const byLevel: Record<string, ReturnType<typeof emptySummary>> = {};
  const gated = emptySummary();
  const scored: (TckCaseOutcome & { level: TckLevel })[] = [];
  for (const testCase of corpus.testCases) {
    const key = keyString(testCase.key);
    const outcome = byKey.get(key) ?? { key: testCase.key, status: 'skipped' as const, message: 'not run' };
    byKey.delete(key);
    scored.push({ ...outcome, level: testCase.level });
    byLevel[testCase.level] ??= emptySummary();
    const targets = [byLevel[testCase.level] as ReturnType<typeof emptySummary>];
    if ((GATED_LEVELS as readonly string[]).includes(testCase.level)) targets.push(gated);
    for (const s of targets) {
      s.total++;
      if (outcome.status === 'pass') {
        s.passed++;
        if (outcome.exact !== false) s.passedExact++;
      } else if (outcome.status === 'fail') s.failed++;
      else if (outcome.status === 'error') s.errored++;
      else if (outcome.status === 'unsupported') s.unsupported++;
      else s.skipped++;
    }
  }
  return { byLevel, gated, gatePassed: gated.total > 0 && gated.passed === gated.total, unknownKeys: [...byKey.keys()].sort(), outcomes: scored };
}

/** Published rows as outcomes: SUCCESS passes, ERROR fails, IGNORED is unsupported. */
export function outcomesFromRows(rows: readonly TckResultRow[]): TckCaseOutcome[] {
  return rows.map((row) => ({
    key: row.key,
    status: row.result === 'SUCCESS' ? 'pass' : row.result === 'ERROR' ? 'fail' : 'unsupported',
    ...(row.message ? { message: row.message } : {}),
  }));
}

/** Outcomes as TCK result rows, for publishing in the TCK format. Skipped cases are written as IGNORED. */
export function rowsFromOutcomes(outcomes: readonly TckCaseOutcome[]): TckResultRow[] {
  return outcomes.map((o) => ({
    key: o.key,
    result: o.status === 'pass' ? 'SUCCESS' : o.status === 'fail' || o.status === 'error' ? 'ERROR' : 'IGNORED',
    message: o.message ?? '',
  }));
}
