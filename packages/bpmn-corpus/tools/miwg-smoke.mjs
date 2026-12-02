// MIWG execution smoke (gate G2, coordinator ruling 2026-12-01): every process of the BPMN MIWG reference models compiles,
// starts and is driven until it ends or goes idle, with no incident, on the pure reducer. The models are read in place
// from U06's vendored copy (packages/interchange/test/miwg/corpus, CC-BY 3.0 with its own attribution); nothing is copied
// into the corpus. "Driven" means the driver answers whatever the instance waits for, oldest first: jobs and user tasks
// complete with no variables, timers fire, open message and signal subscriptions receive their trigger, children
// complete. Processes whose conditions read process variables receive start variables from corpus/miwg-variables.json.
// It stops when the process ends, when nothing is left to answer (idle), at an incident, or at a step bound.
//
//   node --import tsx tools/miwg-smoke.mjs [--json] [--pin]
//
// --pin writes corpus/miwg-blocked.json from a run: every failing process with its reason. A compile failure on JUEL or
// XPath gets `juel` or `xpath`; a failure matching a known gap in ENGINE_ISSUES gets `engine:#<issue>` (the issue must be
// open, checked with gh). Anything else is refused: it is a defect to fix, not a blocker.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { compileBpmn } from '../../bpmn/src/index.ts';
import { standInFeel } from '../../bpmn/test/support/feelin-compiler.mjs';
import { byLanguage, initialState, step } from '../../bpmn-runtime/src/index.ts';
import { parseBpmn } from '../../interchange/src/bpmn/index.ts';
import { DEFAULT_JUEL_LIMITS, evaluateProgram, juelCompiler } from '../../juel/src/index.ts';
import { xpathCompiler, xpathLanguageEvaluator } from '../../xpath/src/index.ts';
import { CORPUS_DIR } from '../src/index.ts';
import { feelinEvaluator } from './reducer-subject.mjs';

export const MIWG_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../interchange/test/miwg/corpus/Reference');
export const BLOCKED_FILE = join(CORPUS_DIR, 'miwg-blocked.json');
export const VARIABLES_FILE = join(CORPUS_DIR, 'miwg-variables.json');
const KEY_BLOCK = { start: '2251799813685248', end: '2251799813785248' };
const STEP_BOUND = 500;
const CLOCK = '2026-01-01T00:00:00Z';
// Every expression language (ADR 0001 ruling 2026-12-01): XPath from rice-flow-xpath, JUEL from rice-flow-juel.
const LANGUAGES = { xpath: xpathCompiler, juel: juelCompiler };
const juelEvaluator = {
  evaluate(program, { variables }) {
    const result = evaluateProgram(program, { variables, limits: DEFAULT_JUEL_LIMITS });
    return result.ok ? { ok: true, value: result.value } : { ok: false, message: `${result.failure.code}: ${result.failure.message}` };
  },
};
const EXPRESSIONS = byLanguage({ feel: feelinEvaluator, xpath: xpathLanguageEvaluator, juel: juelEvaluator });

/**
 * Allowed blocker reasons for a pinned failing process: `juel` and `xpath` for a missing language compiler (both are injected
 * since U05's expression languages, so neither should appear), `engine:#<n>` on the open engine issue n (U07, U08). All must shrink to empty: a pinned process
 * that now passes fails the test until it is unpinned.
 */
export const BLOCKERS = ['juel', 'xpath'];
export const ENGINE_BLOCKER = /^engine:#([1-9][0-9]*)$/;
export const isAllowedBlocker = (reason) => BLOCKERS.includes(reason) || ENGINE_BLOCKER.test(reason ?? '');

const byKey = (a, b) => (a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0);

/** Classifies compile diagnostics into a blocker kind, or returns undefined for anything else (a defect). */
/**
 * Known engine and compiler gaps, each with the open issue that tracks it. A failure whose detail matches is pinned as
 * `engine:#<issue>`; an unmatched failure is never pinned. Remove an entry once its issue closes.
 */
export const ENGINE_ISSUES = [
  { match: /subprocess '[^']*' is not supported yet/, issue: 37 },
  { match: /unknown message ''/, issue: 48 },
  { match: /call activity '[^']*' is not supported yet/, issue: 60 },
  { match: /unknown signal 'undefined'/, issue: 61 },
];

export function engineBlockerOf(detail = '') {
  const known = ENGINE_ISSUES.find((entry) => entry.match.test(detail));
  return known ? `engine:#${known.issue}` : undefined;
}

export function blockerOf(diagnostics) {
  const text = diagnostics.map((d) => `${d.code} ${d.message}`).join('\n');
  if (/juel/i.test(text)) return 'juel';
  if (/xpath/i.test(text)) return 'xpath';
  return undefined;
}

function nextEvent(state, index) {
  const owned = (table) => Object.keys(table).sort(byKey)[0];
  const job = owned(state.jobs);
  if (job) return { type: 'jobCompleted', jobKey: job, payload: { variables: {} } };
  const userTask = owned(state.userTasks);
  if (userTask) return { type: 'userTaskCompleted', userTaskKey: userTask, variables: {} };
  const child = owned(state.children);
  if (child) return { type: 'childCompleted', childKey: child, payload: { variables: {} } };
  const triggers = Object.values(state.triggers).sort((a, b) => byKey(a.id, b.id));
  const timer = triggers.find((t) => t.kind === 'timer');
  if (timer) return { type: 'timerFired', timerId: timer.id, ...(timer.at ? { now: timer.at } : {}) };
  const message = triggers.find((t) => t.kind === 'message');
  if (message) return { type: 'message', subscriptionId: message.id, messageKey: `miwg-${index}`, variables: {} };
  const signal = triggers.find((t) => t.kind === 'signal');
  if (signal?.subscription) return { type: 'signal', name: signal.subscription.name, variables: {} };
  return undefined;
}

/** Drives one IR; returns { outcome: 'ended' | 'idle' | 'incident' | 'bound' | 'fault', detail?, steps }. */
export function drive(ir, variables = {}) {
  let now = CLOCK;
  let state = initialState();
  // A process with no none start event (a collaboration participant started by a message, a signal or a timer) starts at
  // its first start event in document order, as its trigger would.
  const starts = ir.elements.filter((element) => element.kind === 'startEvent' && ir.scopes.find((scope) => scope.id === element.scope)?.kind === 'process');
  const none = starts.find((element) => element.event?.type === 'none');
  const chosen = none ?? starts[0];
  let event = { type: 'start', variables: { ...variables }, key: KEY_BLOCK, ...(chosen && !none ? { startEvent: chosen.id } : {}) };
  for (let steps = 0; steps < STEP_BOUND; steps += 1) {
    if (event.now) now = event.now;
    const { now: _ignored, ...input } = event;
    let result;
    try {
      result = step(ir, state, input, { now, feel: EXPRESSIONS });
    } catch (error) {
      return { outcome: 'fault', detail: error instanceof Error ? error.message : String(error), steps };
    }
    state = result.state;
    for (const command of result.commands) {
      if (command.type === 'raiseIncident')
        return { outcome: 'incident', detail: `${command.incident.errorType} at ${command.incident.elementId}: ${command.incident.errorMessage}`, steps };
      if (command.type === 'complete' || command.type === 'terminate') return { outcome: 'ended', steps };
    }
    event = nextEvent(state, steps);
    if (!event) return { outcome: 'idle', steps };
  }
  return { outcome: 'bound', detail: `no end after ${STEP_BOUND} steps`, steps: STEP_BOUND };
}

/** Runs every MIWG process; returns one row per process (file, process id, ok, outcome, blocker, detail). */
export async function runMiwg(dir = MIWG_DIR, variablesByProcess = existsSync(VARIABLES_FILE) ? JSON.parse(readFileSync(VARIABLES_FILE, 'utf8')) : {}) {
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.bpmn'))
    .sort();
  if (files.length === 0) throw new Error(`no MIWG models in ${dir}`);
  const rows = [];
  for (const file of files) {
    let parsed;
    try {
      parsed = await parseBpmn(readFileSync(join(dir, file)));
    } catch (error) {
      rows.push({ file, process: '*', ok: false, outcome: 'parse', detail: error instanceof Error ? error.message : String(error) });
      continue;
    }
    const results = compileBpmn(parsed.definitions, { feel: standInFeel, languages: LANGUAGES, resourceSha256: parsed.resourceSha256 });
    for (const result of results) {
      const process = result.bpmnProcessId;
      if (!result.ir) {
        const errors = result.diagnostics.filter((d) => d.severity !== 'warning' && d.severity !== 'info');
        rows.push({ file, process, ok: false, outcome: 'compile', blocker: blockerOf(errors), detail: [...new Set(errors.map((d) => `${d.code}: ${d.message}`))].join('; ') });
        continue;
      }
      const run = drive(result.ir, variablesByProcess[`${file}#${process}`]);
      const ok = run.outcome === 'ended' || run.outcome === 'idle';
      rows.push({ file, process, ok, outcome: run.outcome, ...(run.detail ? { detail: run.detail } : {}) });
    }
  }
  return rows;
}

export const rowKey = (row) => `${row.file}#${row.process}`;

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { json: { type: 'boolean' }, pin: { type: 'boolean' } } });
  const rows = await runMiwg();
  if (values.json) console.log(JSON.stringify(rows, null, 2));
  else {
    for (const row of rows)
      console.log(`${row.ok ? 'ok  ' : 'FAIL'} ${rowKey(row).padEnd(40)} ${row.outcome}${row.blocker ? ` [${row.blocker}]` : ''}${row.detail ? ` ${row.detail}` : ''}`);
    console.log(`${rows.filter((row) => row.ok).length}/${rows.length} MIWG processes ran with no incident`);
  }
  if (values.pin) {
    const failing = rows.filter((row) => !row.ok).map((row) => (row.blocker ? row : { ...row, blocker: engineBlockerOf(row.detail) }));
    for (const issue of new Set(failing.map((row) => ENGINE_BLOCKER.exec(row.blocker ?? '')?.[1]).filter(Boolean))) {
      const state = execFileSync('gh', ['issue', 'view', issue, '--repo', 'moabualruz/rice-flow', '--json', 'state', '--jq', '.state'], { encoding: 'utf8' }).trim();
      if (state !== 'OPEN') throw new Error(`issue #${issue} is ${state}, not open: update ENGINE_ISSUES`);
    }
    const unblocked = failing.filter((row) => !isAllowedBlocker(row.blocker));
    if (unblocked.length) {
      console.error(
        `not pinned: ${unblocked.length} failure(s) without an allowed blocker:\n${unblocked.map((row) => `  ${rowKey(row)} ${row.outcome} ${row.detail ?? ''}`).join('\n')}`,
      );
      process.exitCode = 1;
    } else {
      writeFileSync(BLOCKED_FILE, `${JSON.stringify(Object.fromEntries(failing.map((row) => [rowKey(row), row.blocker]).sort()), null, 2)}\n`);
      console.log(`pinned ${failing.length} blocked process(es) in ${BLOCKED_FILE}`);
    }
  }
}
