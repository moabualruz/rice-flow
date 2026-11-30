// Runs corpus cases against a subject and reports per clause. Unsupported, erroring and unrun cases count as failures; a
// selection that matches no case is an error, never an empty pass.
import { type Corpus, loadCorpus } from './load.js';
import { matchTrace, type TraceMismatch } from './match.js';
import type { ClauseEntry, CorpusSubject, LoadedCase } from './types.js';

export interface Selection {
  /** Run cases carrying any of these tags. */
  readonly tags?: readonly string[];
  /** Run cases of these clauses. */
  readonly clauses?: readonly string[];
  /** Run these case ids. */
  readonly ids?: readonly string[];
}

export interface CaseOutcome {
  readonly id: string;
  readonly clause: string;
  readonly status: 'passed' | 'failed' | 'unsupported' | 'error';
  readonly reason?: string;
  readonly mismatches?: readonly TraceMismatch[];
}

export interface ClauseReport {
  readonly clause: ClauseEntry;
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
}

export interface CorpusReport {
  readonly subject: string;
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly clauses: readonly ClauseReport[];
  readonly outcomes: readonly CaseOutcome[];
  readonly ok: boolean;
}

export function selectCases(cases: readonly LoadedCase[], selection: Selection = {}): LoadedCase[] {
  return cases.filter(
    (testCase) =>
      (!selection.tags || selection.tags.some((tag) => testCase.effectiveTags.includes(tag))) &&
      (!selection.clauses || selection.clauses.includes(testCase.clause)) &&
      (!selection.ids || selection.ids.includes(testCase.id)),
  );
}

export async function runCase(subject: CorpusSubject, testCase: LoadedCase): Promise<CaseOutcome> {
  let result: Awaited<ReturnType<CorpusSubject['run']>>;
  try {
    result = await subject.run(testCase);
  } catch (error) {
    return { id: testCase.id, clause: testCase.clause, status: 'error', reason: error instanceof Error ? error.message : String(error) };
  }
  if (result.status !== 'ran') return { id: testCase.id, clause: testCase.clause, status: result.status, reason: result.reason };
  const mismatches = matchTrace(testCase.expected, result.observations);
  return mismatches.length ? { id: testCase.id, clause: testCase.clause, status: 'failed', mismatches } : { id: testCase.id, clause: testCase.clause, status: 'passed' };
}

export async function runCorpus(subject: CorpusSubject, selection: Selection = {}, corpus: Corpus = loadCorpus()): Promise<CorpusReport> {
  const cases = selectCases(corpus.cases, selection);
  if (cases.length === 0) throw new Error(`bpmn corpus: selection ${JSON.stringify(selection)} matches no case`);
  const outcomes: CaseOutcome[] = [];
  for (const testCase of cases) outcomes.push(await runCase(subject, testCase));
  const clauses = corpus.clauses
    .map((clause) => {
      const mine = outcomes.filter((outcome) => outcome.clause === clause.id);
      const passed = mine.filter((outcome) => outcome.status === 'passed').length;
      return { clause, total: mine.length, passed, failed: mine.length - passed };
    })
    .filter((report) => report.total > 0);
  const passed = outcomes.filter((outcome) => outcome.status === 'passed').length;
  return { subject: subject.name, total: outcomes.length, passed, failed: outcomes.length - passed, clauses, outcomes, ok: passed === outcomes.length };
}

/** Case counts per registry clause, including clauses with no case (coverage, independent of any subject). */
export function coverage(corpus: Corpus = loadCorpus()): { clause: ClauseEntry; cases: number }[] {
  return corpus.clauses.map((clause) => ({ clause, cases: corpus.cases.filter((testCase) => testCase.clause === clause.id).length }));
}

export function formatReport(report: CorpusReport): string {
  const lines = [`bpmn corpus: ${report.subject}: ${report.passed}/${report.total} passed`];
  for (const { clause, total, passed } of report.clauses) lines.push(`  ${clause.id.padEnd(8)} ${String(passed).padStart(3)}/${String(total).padEnd(3)} ${clause.title}`);
  for (const outcome of report.outcomes.filter((item) => item.status !== 'passed')) {
    lines.push(`  ${outcome.status.toUpperCase()} ${outcome.id}${outcome.reason ? `: ${outcome.reason}` : ''}`);
    for (const mismatch of outcome.mismatches ?? []) {
      lines.push(`    ${mismatch.stream} at ${mismatch.at}: observed ${JSON.stringify(mismatch.observed ?? 'end of trace')}, expected one of ${JSON.stringify(mismatch.expected)}`);
    }
  }
  return lines.join('\n');
}
