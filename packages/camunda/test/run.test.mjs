// U13 "run": vendored Camunda 8 models convert through the real packages/bpmn compiler plus the fragment overlay and run
// on the U07 token engine (rice-flow-bpmn-runtime) to completion, with every external party answered by the test driver.
// Models that need constructs the engine core does not run yet (subprocesses and call activities, plan unit U08) are
// pinned to that refusal, so this test fails and is updated the day they start running.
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
  'camunda8/camunda__zeebe-bpmn-moddle__simple.bpmn': { variables: {} },
  'camunda8/camunda__zeebe-bpmn-moddle__zeebe-properties.bpmn': { variables: {} },
  'camunda8/camunda__zeebe-bpmn-moddle__zeebe-versionTag.bpmn': { variables: {} },
  'camunda8/bpmn-io__bpmn-js-properties-panel__ConditionProps.bpmn': { variables: {} },
  'camunda8/camunda__zeebe-chaos__actionRunner.bpmn': { variables: { action: { provider: { path: 'chaos-action' } } } },
  'camunda8/camunda-community-hub__kafka-connect-zeebe__order.bpmn': {
    variables: { orderId: 'o-1' },
    commands: ['scheduleJob', 'scheduleJob', 'openSubscription', 'closeSubscription', 'scheduleJob', 'complete'],
  },
  'camunda8/camunda-community-hub__camunda-7-to-8-migration__converted-c8-payment_process.bpmn': { variables: { orderTotal: 10, customerCredit: 50 } },
};

const WAITS_FOR_U08 = [
  'camunda8/camunda__camunda-modeler__ai-agent-chat-with-tools.bpmn',
  'camunda8/camunda__zeebe-chaos__chaosExperiment.bpmn',
  'camunda8/camunda-community-hub__camunda-7-to-8-migration__process.bpmn',
  'camunda8/camunda-community-hub__camunda-8-benchmark__complex_process.bpmn',
];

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

for (const file of WAITS_FOR_U08) {
  test(`${file} converts and waits for subprocess and call activity support (U08)`, async () => {
    const [ir] = await irsOf(file);
    const result = run(ir, { variables: {} });
    assert.equal(result.status, 'incident');
    assert.equal(result.incident.errorType, 'UNSUPPORTED_ELEMENT');
    assert.match(result.incident.errorMessage ?? result.incident.message, /(subprocess|call activity) .* is not supported yet/);
  });
}

test('a job type expression evaluates against the instance variables', async () => {
  const [ir] = await irsOf('camunda8/camunda__zeebe-chaos__actionRunner.bpmn');
  const types = [];
  const result = run(ir, { variables: { action: { provider: { path: 'chaos-action' } } }, job: (job) => (types.push(job.type), {}) });
  assert.equal(result.status, 'completed');
  assert.ok(types.includes('chaos-action'), JSON.stringify(types));
});
