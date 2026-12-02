// U13 "run": vendored Camunda 8 models convert through the real packages/bpmn compiler plus the fragment overlay and run
// on the U07 token engine (rice-flow-bpmn-runtime) to completion, with every external party answered by the test driver.
// A model whose ad hoc subprocess waits for a selection is pinned to that wait.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compileCamunda, compileIngest, ingestCamunda8 } from '../dist/index.js';
import { run } from './engine-driver.mjs';
import { feel } from './feel-compiler.mjs';

const root = new URL('./fixtures/', import.meta.url);
async function irsOf(file) {
  const xml = readFileSync(new URL(file, root), 'utf8');
  const ingest = await ingestCamunda8(xml, { feel });
  return (await compileIngest(xml, ingest, feel, compileCamunda)).irs;
}

// file -> { variables, commands the run must issue (in order, ignoring projections) }
const COMPLETES = {
  'camunda8/camunda-community-hub__holiday-party-planner-2023__holiday-party-planner.bpmn': { variables: {} },
  'camunda8/vanillabp-blueprints__blueprints__loan_approval.bpmn': { variables: {} },
  'camunda8/camunda__camunda-platform-get-started__send-email.bpmn': { variables: {}, commands: ['createUserTask', 'scheduleJob', 'complete'] },
  'camunda8/camunda__zeebe-bpmn-moddle__simple.bpmn': { variables: { inputs: [1, 2] } },
  'camunda8/camunda__zeebe-bpmn-moddle__zeebe-properties.bpmn': { variables: {} },
  'camunda8/camunda__zeebe-bpmn-moddle__zeebe-versionTag.bpmn': { variables: {} },
  'camunda8/bpmn-io__bpmn-js-properties-panel__ConditionProps.bpmn': { variables: {} },
  'camunda8/camunda__zeebe-chaos__actionRunner.bpmn': { variables: { action: { provider: { path: 'chaos-action' } } } },
  'camunda8/camunda-community-hub__kafka-connect-zeebe__order.bpmn': {
    variables: { orderId: 'o-1' },
    // The payment task's boundary timer is armed while it runs and cancelled when it completes (U08).
    commands: ['scheduleJob', 'startTimer', 'scheduleJob', 'cancelTimer', 'openSubscription', 'closeSubscription', 'scheduleJob', 'complete'],
  },
  'camunda8/camunda-community-hub__camunda-7-to-8-migration__converted-c8-payment_process.bpmn': { variables: { orderTotal: 10, customerCredit: 50 } },
  // Subprocesses, call activities and multi-instance run since U08; these need their start data.
  'camunda8/camunda__zeebe-chaos__chaosExperiment.bpmn': {
    variables: { steadyState: { probes: [{ provider: { path: 'probe' } }] }, method: [{ provider: { path: 'action' } }], successfulRun: true },
  },
  'camunda8/camunda-community-hub__camunda-7-to-8-migration__process.bpmn': { variables: { x: 6 } },
  'camunda8/camunda-community-hub__camunda-8-benchmark__complex_process.bpmn': { variables: { list: [1, 2], benchmark_starter_id: 'b1' } },
};

// The AI agent's ad hoc subprocess runs the tools the agent selects; with no selection it waits (#35, Camunda 8 behavior).
const WAITS_FOR_SELECTION = ['camunda8/camunda__camunda-modeler__ai-agent-chat-with-tools.bpmn'];

for (const [file, { variables, commands }] of Object.entries(COMPLETES)) {
  test(`${file} runs to completion on the token engine`, async () => {
    const irs = await irsOf(file);
    assert.ok(irs.length >= 1);
    const runnable = irs.filter((ir) => ir.scopes.some((s) => s.kind === 'process' && s.startEvents.length));
    for (const ir of runnable) {
      const result = run(ir, { variables, job: (job) => ({ [`${job.elementId}Done`]: true }) });
      assert.equal(result.status, 'completed', `${ir.bpmnProcessId}: ${JSON.stringify(result.incident ?? result.status)}`);
      if (commands)
        assert.deepEqual(
          result.trace.filter((t) => t !== 'project'),
          commands,
        );
    }
  });
}

for (const file of WAITS_FOR_SELECTION) {
  test(`${file} runs until its ad hoc subprocess waits for a tool selection`, async () => {
    const [ir] = await irsOf(file);
    const result = run(ir, { variables: {} });
    assert.equal(result.status, 'stuck', JSON.stringify(result.incident ?? null));
    const adHoc = ir.elements.find((e) => e.kind === 'subProcess' && e.adHoc);
    assert.ok(Object.values(result.state.instances).some((i) => i.elementId === adHoc.id));
  });
}

test('a job type expression evaluates against the instance variables', async () => {
  const [ir] = await irsOf('camunda8/camunda__zeebe-chaos__actionRunner.bpmn');
  const types = [];
  const result = run(ir, { variables: { action: { provider: { path: 'chaos-action' } } }, job: (job) => (types.push(job.type), {}) });
  assert.equal(result.status, 'completed');
  assert.ok(types.includes('chaos-action'), JSON.stringify(types));
});
