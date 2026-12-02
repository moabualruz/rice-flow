// Gate G2 on Temporal: every process of the 39 BPMN MIWG reference models compiles, deploys and runs on a Temporal CLI
// dev server until it ends or goes idle, with zero incidents. Missing called-element targets get minimal stubs so call
// activities execute as real Temporal child workflows; timers advance via the pinned workflow clock (`setClock`).
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileBpmn } from '@moabualruz/rice-flow-bpmn';
import { parseBpmn } from '@moabualruz/rice-flow-interchange';
import { bpmnCompilerLanguages, broadcastSignal, completeUserTask, deliverMessage, processInstanceWorkflowId, setClock, stateQuery } from '../../dist/index.js';
import { compileProcess } from '../support/compile.mjs';
import { startHarness, until } from './harness.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const MIWG_DIR = resolve(here, '../../../interchange/test/miwg/corpus/Reference');
const VARIABLES_FILE = resolve(here, '../../../bpmn-corpus/corpus/miwg-variables.json');
const CLOCK_ISO = '2026-01-01T00:00:00Z';
const STEP_BOUND = 250;

const byKey = (a, b) => (a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0);

let h;
before(async () => {
  h = await startHarness({ timeSkipping: false });
});
after(async () => {
  await h?.stop();
});

async function settled(handle, previous) {
  let last;
  let still = 0;
  return until(
    async () => {
      const { engine } = await handle.query(stateQuery);
      if (engine.status !== 'active') return engine;
      const snapshot = JSON.stringify(engine);
      if (snapshot === previous) return undefined;
      still = snapshot === last ? still + 1 : 0;
      last = snapshot;
      return still >= 2 ? engine : undefined;
    },
    { timeoutMs: 10_000, intervalMs: 20 },
  );
}

async function advanceChild(childKey, stepIndex) {
  const childHandle = h.client.workflow.getHandle(processInstanceWorkflowId(childKey));
  const { engine } = await childHandle.query(stateQuery);
  if (engine.status !== 'active') return false;
  const inputId = `miwg-child-${childKey}-${stepIndex}`;
  const job = Object.keys(engine.jobs).sort(byKey)[0];
  if (job) {
    await h.runtime.completeJob(job, { outcome: 'completed', variables: {} });
    return true;
  }
  const userTask = Object.keys(engine.userTasks).sort(byKey)[0];
  if (userTask) {
    await childHandle.executeUpdate(completeUserTask, { args: [{ inputId, userTaskKey: userTask, variables: {} }] });
    return true;
  }
  const triggers = Object.values(engine.triggers).sort((a, b) => byKey(a.id, b.id));
  const message = triggers.find((t) => t.kind === 'message');
  if (message) {
    await childHandle.executeUpdate(deliverMessage, { args: [{ inputId, subscriptionId: message.id, messageKey: `miwg-${stepIndex}`, variables: {} }] });
    return true;
  }
  const signal = triggers.find((t) => t.kind === 'signal');
  if (signal?.subscription?.name) {
    await childHandle.signal(broadcastSignal, { inputId, name: signal.subscription.name, variables: {} });
    return true;
  }
  return false;
}

async function driveOnTemporal(ir, definitionKey, variables) {
  const starts = ir.elements.filter((e) => e.kind === 'startEvent' && ir.scopes.find((s) => s.id === e.scope)?.kind === 'process');
  const none = starts.find((e) => e.event?.type === 'none');
  const chosen = none ?? starts[0];
  let clockMs = Date.parse(CLOCK_ISO);
  const { handle, processInstanceKey } = await h.start(ir, variables ?? {}, {
    ...(chosen && !none ? { startEvent: chosen.id } : {}),
    clock: { pinnedAtMs: clockMs },
  });

  try {
    let previous;
    for (let stepIndex = 0; stepIndex < STEP_BOUND; stepIndex += 1) {
      const engine = await settled(handle, previous);
      const incident = Object.values(engine.incidents)[0];
      if (incident) return { ok: false, outcome: 'incident', detail: `${incident.errorType} at ${incident.elementId}: ${incident.errorMessage}` };
      if (engine.status !== 'active') return { ok: true, outcome: 'ended', steps: stepIndex };

      const before = JSON.stringify(engine);
      const inputId = `miwg-${processInstanceKey}-${stepIndex}`;
      const job = Object.keys(engine.jobs).sort(byKey)[0];
      if (job) {
        await h.runtime.completeJob(job, { outcome: 'completed', variables: {} });
        previous = before;
        continue;
      }
      const userTask = Object.keys(engine.userTasks).sort(byKey)[0];
      if (userTask) {
        await handle.executeUpdate(completeUserTask, { args: [{ inputId, userTaskKey: userTask, variables: {} }] });
        previous = before;
        continue;
      }
      const childKeys = Object.keys(engine.children).sort(byKey);
      if (childKeys.length > 0) {
        const progressed = await advanceChild(h.runtime.childrenOf(definitionKey)[0] ?? childKeys[0], stepIndex).catch(() => false);
        if (progressed) {
          previous = before;
          continue;
        }
        // Let a stubbed child complete and deliver its childFinished signal cleanly before declaring idle.
        await new Promise((r) => setTimeout(r, 80));
        const afterChild = await handle.query(stateQuery);
        if (JSON.stringify(afterChild.engine) !== before) {
          previous = before;
          continue;
        }
      }
      const triggers = Object.values(engine.triggers).sort((a, b) => byKey(a.id, b.id));
      const timer = triggers.find((t) => t.kind === 'timer');
      if (timer) {
        const dueMs = timer.at ? Date.parse(timer.at) : clockMs;
        clockMs = Math.max(clockMs, dueMs);
        await handle.executeUpdate(setClock, { args: [{ inputId, pinnedAtMs: clockMs }] });
        previous = before;
        continue;
      }
      const message = triggers.find((t) => t.kind === 'message');
      if (message) {
        await handle.executeUpdate(deliverMessage, { args: [{ inputId, subscriptionId: message.id, messageKey: `miwg-${stepIndex}`, variables: {} }] });
        previous = before;
        continue;
      }
      const signal = triggers.find((t) => t.kind === 'signal');
      if (signal?.subscription?.name) {
        await handle.signal(broadcastSignal, { inputId, name: signal.subscription.name, variables: {} });
        previous = before;
        continue;
      }
      return { ok: true, outcome: 'idle', steps: stepIndex };
    }
    return { ok: false, outcome: 'bound', detail: `no end after ${STEP_BOUND} steps` };
  } finally {
    await handle.terminate('miwg finished').catch(() => undefined);
    for (const childKey of h.runtime.childrenOf(definitionKey)) {
      await h.client.workflow
        .getHandle(processInstanceWorkflowId(childKey))
        .terminate('miwg finished')
        .catch(() => undefined);
    }
  }
}

test('G2: all 39 MIWG reference processes compile and run on a Temporal dev server without incidents', { timeout: 120_000 }, async () => {
  const languages = bpmnCompilerLanguages();
  const variablesByProcess = existsSync(VARIABLES_FILE) ? JSON.parse(readFileSync(VARIABLES_FILE, 'utf8')) : {};
  const files = readdirSync(MIWG_DIR)
    .filter((name) => name.endsWith('.bpmn'))
    .sort();
  assert.ok(files.length > 0, `no MIWG models in ${MIWG_DIR}`);

  const deployedProcesses = new Set();
  const failures = [];
  let total = 0;

  for (const file of files) {
    const parsed = await parseBpmn(readFileSync(join(MIWG_DIR, file)));
    const results = compileBpmn(parsed.definitions, { ...languages, resourceSha256: parsed.resourceSha256 });
    const fileIrs = [];
    for (const result of results) {
      if (!result.ir) {
        failures.push(`${file}#${result.bpmnProcessId}: compile error`);
        continue;
      }
      fileIrs.push(result.ir);
      h.runtime.deploy(result.ir);
      deployedProcesses.add(result.ir.bpmnProcessId);
    }

    for (const ir of fileIrs) {
      for (const element of ir.elements) {
        if (element.kind === 'callActivity' && typeof element.called === 'string' && element.called.length > 0 && !deployedProcesses.has(element.called)) {
          const stub = await compileProcess(
            `<process id="${element.called}" isExecutable="true"><startEvent id="s" /><endEvent id="e" /><sequenceFlow id="f" sourceRef="s" targetRef="e" /></process>`,
          );
          h.runtime.deploy(stub);
          deployedProcesses.add(element.called);
        }
      }
      total += 1;
      const definitionKey = h.runtime.latest.get(ir.bpmnProcessId);
      const outcome = await driveOnTemporal(ir, definitionKey, variablesByProcess[`${file}#${ir.bpmnProcessId}`]);
      if (!outcome.ok) failures.push(`${file}#${ir.bpmnProcessId}: ${outcome.outcome} (${outcome.detail ?? 'unknown'})`);
    }
  }

  assert.equal(total, 39, `expected 39 MIWG processes, ran ${total}`);
  assert.deepEqual(failures, []);
});
