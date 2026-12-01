// The execution corpus (U09, contract C5) through the Temporal adapter on Temporal's time-skipping test server, so the
// cases' absolute clocks hold: each case's workflow time is mapped to the case clock by one offset, and an input's `now`
// skips server time to it. Inputs are translated to engine events with the reducer subject's rules against the engine
// state the workflow reports, then delivered the way production delivers them (updates, signals, async job completion).
//
// FEEL is the pinned rice-flow-feel evaluator. Outcomes are compared with `corpus-expected.json`, and any drift either
// way (a newly failing or a newly passing case) fails; re-pin with RF_CORPUS_PIN=1 after a deliberate change. Gate G3 on
// the adapter is green when every case there is `passed`.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatReport, runCorpus } from '@moabualruz/rice-flow-bpmn-corpus';
import { normalize, toEvent } from '../../../bpmn-corpus/tools/reducer-subject.mjs';
import {
  broadcastSignal,
  cancel,
  childFinished,
  commandLogQuery,
  completeUserTask,
  deliverMessage,
  resolveIncident,
  setVariables,
  stateQuery,
} from '../../dist/index.js';
import { compile } from '../support/compile.mjs';
import { startHarness, until } from './harness.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const PINNED = resolve(here, '../corpus-expected.json');
const CASE_BOUND_MS = Number(process.env.RF_CORPUS_CASE_MS ?? 30_000);
const TRANSITIONS = new Set(['activated', 'completed', 'terminated', 'compensated', 'errorThrown', 'escalated']);

let h;
before(async () => {
  h = await startHarness({ timeSkipping: true });
  h.runtime.manualDecisions = true;
});
after(async () => {
  await h?.stop();
});

/** Wait until the instance's engine state differs from `previous` and then holds still for two polls. */
async function settled(handle, previous) {
  let last;
  let still = 0;
  return until(
    async () => {
      const { engine } = await handle.query(stateQuery);
      const now = JSON.stringify(engine);
      if (now === previous) return undefined;
      still = now === last ? still + 1 : 0;
      last = now;
      return still >= 2 ? engine : undefined;
    },
    { timeoutMs: 10_000, intervalMs: 20 },
  );
}

async function deliver(handle, event, index) {
  const inputId = `input-${index}`;
  switch (event.type) {
    case 'jobCompleted':
      return h.runtime.completeJob(event.jobKey, { outcome: 'completed', variables: event.payload.variables ?? {} });
    case 'jobFailed':
      return h.runtime.completeJob(event.jobKey, { outcome: 'failed', retries: event.payload.retries, errorMessage: event.payload.errorMessage });
    case 'jobError':
      return h.runtime.completeJob(event.jobKey, { outcome: 'error', errorCode: event.payload.errorCode, variables: event.payload.variables ?? {} });
    case 'userTaskCompleted':
      return handle.executeUpdate(completeUserTask, { args: [{ inputId, userTaskKey: event.userTaskKey, variables: event.variables }] });
    case 'message':
      return handle.executeUpdate(deliverMessage, { args: [{ inputId, subscriptionId: event.subscriptionId, messageKey: event.messageKey, variables: event.variables }] });
    case 'signal':
      return handle.signal(broadcastSignal, { inputId, name: event.name, variables: event.variables });
    case 'setVariables':
      return handle.executeUpdate(setVariables, { args: [{ inputId, scopeKey: event.scopeKey, variables: event.variables }] });
    case 'resolveIncident':
      return handle.executeUpdate(resolveIncident, { args: [{ inputId, incidentKey: event.incidentKey }] });
    case 'cancel':
      return handle.signal(cancel, { inputId });
    case 'decisionEvaluated':
      return h.runtime.completeDecision(event.requestId, event.result);
    case 'childCompleted':
    case 'childFailed':
      return handle.signal(childFinished, {
        inputId,
        childKey: event.childKey,
        outcome: event.type === 'childCompleted' ? 'completed' : 'failed',
        payload: event.payload,
      });
  }
  throw new Error(`no delivery for ${event.type}`);
}

const temporalSubject = {
  name: 'bpmn-temporal adapter on the time-skipping test server',
  async run(testCase) {
    const started = Date.now();
    let timer;
    try {
      // One stuck case must not stall the corpus: past the bound it is an error, and its instance is terminated.
      const bound = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ status: 'error', reason: `no result within ${CASE_BOUND_MS} ms` }), CASE_BOUND_MS);
      });
      return await Promise.race([this.runCase(testCase), bound]);
    } finally {
      clearTimeout(timer);
      await this.current?.terminate('case bound').catch(() => undefined);
      if (process.env.RF_CORPUS_TRACE === '1') console.log(`case ${testCase.id}: ${Date.now() - started} ms`);
    }
  },
  async runCase(testCase) {
    const nonDefault = Object.entries(testCase.options ?? {}).filter(([name, value]) => !(name === 'terminateEndEvent' && value === 'complete'));
    if (nonDefault.length) return { status: 'unsupported', reason: `engine options not available: ${nonDefault.map(([n, v]) => `${n}=${v}`).join(', ')}` };
    let irs;
    try {
      // Without the default bindings, as the reducer baseline runs, until the compiler applies them (#31).
      irs = await compile(readFileSync(testCase.bpmnPath), { defaultBindings: false });
      for (const path of testCase.calledBpmnPaths ?? []) for (const called of await compile(readFileSync(path), { defaultBindings: false })) h.runtime.deploy(called);
    } catch (error) {
      return { status: 'unsupported', reason: `compile: ${error instanceof Error ? error.message : String(error)}` };
    }
    const [ir] = irs;
    const [first, ...rest] = testCase.inputs;
    if (first?.type !== 'start') return { status: 'error', reason: 'the first input is not start' };

    // Workflow time is server time; the case clock maps to it by one offset: the workflow time of the start step (the
    // first projection batch's `at`) is the case's start time.
    let offset = 0;
    const toServer = (iso) => Date.parse(iso) + offset;
    const timerElements = new Map();
    const remember = (state) => {
      for (const t of Object.values(state.triggers)) if (t.kind === 'timer') timerElements.set(t.id, t.elementId);
      return state;
    };
    const { handle, processInstanceKey } = await h.start(ir, first.variables ?? {}, first.startEvent ? { startEvent: first.startEvent } : {});
    this.current = handle;
    try {
      let engine = remember(await settled(handle, undefined));
      offset = Date.parse(h.runtime.projections.get(processInstanceKey)[0].context.at) - Date.parse(first.now ?? testCase.clock);
      for (const [i, input] of rest.entries()) {
        if (input.now) {
          const skip = toServer(input.now) - (await h.env.currentTimeMs());
          if (skip > 0) await h.env.sleep(skip);
        }
        if (input.type === 'timerFired') {
          // A timer fires by itself once server time reaches it; skip to it when the case gives no time.
          const timerId = toEvent(engine, input, i + 1).timerId;
          const at = engine.triggers[timerId]?.at;
          if (!input.now && at) {
            const skip = Date.parse(at) - (await h.env.currentTimeMs());
            if (skip > 0) await h.env.sleep(skip);
          }
          engine = remember(await settled(handle, JSON.stringify(engine)));
          continue;
        }
        let event = toEvent(engine, input, i + 1);
        if (!event) continue;
        // The reducer subject names the process scope by its fixed key block; here the process instance key is ours.
        if (event.type === 'setVariables' && !input.element) event = { ...event, scopeKey: processInstanceKey };
        const before = JSON.stringify(engine);
        await deliver(handle, event, i + 1);
        engine = remember(await settled(handle, before));
      }
    } catch (error) {
      return { status: 'error', reason: error instanceof Error ? error.message : String(error) };
    } finally {
      await handle.terminate('case finished').catch(() => undefined);
    }

    const observations = [];
    const ordinals = new Map();
    for (const record of h.runtime.records(processInstanceKey)) {
      if (record.valueType !== 'elementInstance' || !TRANSITIONS.has(record.intent)) continue;
      const perElement = ordinals.get(record.elementId) ?? new Map();
      ordinals.set(record.elementId, perElement);
      if (!perElement.has(record.key)) perElement.set(record.key, perElement.size + 1);
      observations.push({ element: record.elementId, transition: record.intent, instance: perElement.get(record.key) });
    }
    const known = { jobs: new Map(), timers: timerElements };
    for (const command of await handle.query(commandLogQuery)) {
      if (command.type === 'startTimer') {
        // Back on the case clock.
        command.at = new Date(Date.parse(command.at) - offset).toISOString();
      }
      const observation = command.type === 'project' || command.type === 'requestKeys' ? undefined : normalize(command, known);
      if (observation) observations.push(observation);
    }
    return { status: 'ran', observations };
  },
};

/** Known failures whose cause is outside the case and the engine, kept with the pinned outcome. */
const KNOWN = {
  '13.5.2/timer-date':
    'the absolute timer date lies before the test server clock, which cannot be set back; passes once clock control pins workflow time to the case clock',
};

function withKnownReasons(outcomes) {
  return Object.fromEntries(Object.entries(outcomes).map(([id, status]) => [id, status === 'failed' && KNOWN[id] ? { status, reason: KNOWN[id] } : status]));
}

test('the adapter pin and the reducer baseline agree on every case outside the known Temporal-only failures', () => {
  const pinned = JSON.parse(readFileSync(PINNED, 'utf8'));
  const reducer = new Set(JSON.parse(readFileSync(new URL('../../../bpmn-corpus/corpus/reducer-passing.json', import.meta.url), 'utf8')));
  const disagree = Object.entries(pinned)
    .filter(([id]) => !KNOWN[id])
    .filter(([id, v]) => (typeof v === 'string' ? v : v.status) === 'passed' !== reducer.has(id))
    .map(([id, v]) => `${id}: adapter ${typeof v === 'string' ? v : v.status}, reducer ${reducer.has(id) ? 'passed' : 'failed'}`);
  assert.deepEqual(disagree, [], 'a case passes on one subject and not the other: an adapter defect, or a pin out of step');
});

test('the execution corpus through the adapter matches its pinned outcomes', { timeout: 30 * 60_000 }, async () => {
  // RF_CORPUS_MERGE=<dir>: pin the union of the chunk outcome files a chunked run wrote there, without running.
  if (process.env.RF_CORPUS_MERGE) {
    const dir = process.env.RF_CORPUS_MERGE;
    const merged = Object.assign({}, ...readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(resolve(dir, f), 'utf8'))));
    const expected = (await import('@moabualruz/rice-flow-bpmn-corpus')).loadCorpus().cases.map((c) => c.id);
    const missing = expected.filter((id) => !(id in merged));
    assert.deepEqual(missing, [], 'every corpus case has an outcome in the chunk files');
    const sorted = Object.fromEntries(Object.keys(merged).sort().map((id) => [id, merged[id]]));
    writeFileSync(PINNED, `${JSON.stringify(withKnownReasons(sorted), null, 2)}\n`);
    return;
  }
  // RF_CORPUS_IDS=<id,id> runs a subset for diagnosis; a subset never pins.
  const ids = process.env.RF_CORPUS_IDS?.split(',').filter(Boolean);
  const report = await runCorpus(temporalSubject, ids ? { ids } : {});
  console.log(formatReport(report));
  const outcomes = Object.fromEntries(report.outcomes.map((o) => [o.id, o.status === 'passed' ? 'passed' : 'failed']));
  if (ids) {
    // A chunk writes its outcomes for the pin to merge; it never pins by itself.
    if (process.env.RF_CORPUS_CHUNK_OUT) writeFileSync(process.env.RF_CORPUS_CHUNK_OUT, `${JSON.stringify(outcomes, null, 2)}\n`);
    return;
  }
  if (process.env.RF_CORPUS_PIN === '1') {
    writeFileSync(PINNED, `${JSON.stringify(withKnownReasons(outcomes), null, 2)}\n`);
    return;
  }
  // A pinned entry is a status, or `{ status, reason }` for a known failure whose cause is outside the case.
  const pinned = Object.fromEntries(Object.entries(JSON.parse(readFileSync(PINNED, 'utf8'))).map(([id, v]) => [id, typeof v === 'string' ? v : v.status]));
  const drift = [...new Set([...Object.keys(pinned), ...Object.keys(outcomes)])].filter((id) => pinned[id] !== outcomes[id]).map((id) => `${id}: pinned ${pinned[id]}, now ${outcomes[id]}`);
  assert.deepEqual(drift, [], 'corpus outcomes drifted from corpus-expected.json');
});
