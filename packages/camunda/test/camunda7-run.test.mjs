// U14 "run": the vendored Camunda 7 models convert through the real compiler (`compileCamunda`) and run on the U07 token
// engine with every external party answered by the test driver. Each executable process has a pinned outcome:
// - `completed`: it runs to completion;
// - `script incident`: a script parameter compiles to an unevaluable program, which raises an incident when its mapping
//   runs (ADR 0001: model-embedded code never runs in process);
// - `juel incident`: JUEL is evaluated (rice-flow-juel through the engine's byLanguage) and fails on the given variables,
//   for example a bean or engine object the test resolver does not provide;
// - `u08`: it needs subprocess or call activity support (plan unit U08), pinned to the engine refusal.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compileCamunda, compileIngest, ingestCamunda7 } from '../dist/index.js';
import { run } from './engine-driver.mjs';
import { feel } from './feel-compiler.mjs';

const root = new URL('./fixtures/', import.meta.url);

// file -> { process id -> outcome }, and the start variables a run needs; every JUEL expression runs on the JUEL evaluator.
const C7 = 'camunda7/camunda__camunda-bpm-examples__';
const MIGRATION = 'camunda7/camunda-community-hub__camunda-7-to-8-migration__';
const PLATFORM = 'camunda7/camunda__camunda-bpm-platform__';
const OUTCOMES = {
  [`${MIGRATION}sub-process.bpmn`]: { 'sub-process': 'completed' },
  [`${C7}loanApproval.bpmn`]: { loanApproval: 'completed' },
  [`${C7}retry-example.bpmn`]: { process: 'completed' },
  [`${C7}testProcess.bpmn`]: { testProcess: 'completed' },
  [`${PLATFORM}ScriptTaskTest.testGroovyScriptExecution.bpmn20.xml`]: { scriptExecution: 'completed' },
  'camunda7/camunda__camunda-modeler__c7-service-task-impl.bpmn': { Process_1: 'completed' },
  [`${MIGRATION}CallActivityComplex.bpmn`]: { CallActivityComplexChild: 'juel', CallActivityComplexGrandChild: 'juel', CallActivityComplexParent: 'u08' },
  [`${MIGRATION}MultiInstancesCallActivity.bpmn`]: { MultiInstancesCallActivityChild: 'juel', MultiInstancesCallActivity: 'u08' },
  [`${MIGRATION}payment_process.bpmn`]: { PaymentProcess: 'juel' },
  [`${MIGRATION}process.bpmn`]: { 'sample-process-solution-process': 'juel' },
  [`${C7}TwitterDemoProcess.bpmn`]: { TwitterDemoProcess: 'juel' },
  [`${C7}camunda-testing-job-announcement-publication.bpmn`]: { 'camunda-testing-job-announcement-publication': 'juel' },
  [`${C7}camunda-testing-job-announcement.bpmn`]: { 'camunda-testing-job-announcement': 'juel' },
  [`${C7}invokeRestService.bpmn`]: { holiday: 'juel+script' },
  [`${C7}xslt-example.bpmn`]: { 'xslt-example': 'juel' },
  [`${PLATFORM}InputOutputTest.testInputScriptValue.bpmn`]: { testProcess: 'script' },
  [`${PLATFORM}invoice.v2.bpmn`]: { invoice: 'juel' },
  [`${PLATFORM}reviewInvoice.bpmn`]: { ReviewInvoice: 'juel' },
  'camunda7/camunda__camunda-bpmn-moddle__inputOutput-nestedList.bpmn': { testProcess: 'script' },
  // A receive task without a message reference is valid BPMN; the U07 engine core does not run it yet.
  [`${PLATFORM}InputOutputTest.testInputNested.bpmn`]: { testProcess: 'engine: receive task without a message' },
  // loan-granting and order-handling do not compile: a Quartz cron timeCycle needs IR timer cron support (U05/U06).
  [`${C7}loan-granting.bpmn`]: {},
  [`${C7}order-handling.bpmn`]: {},
};
const VARIABLES = {};

async function outcomes(file) {
  const xml = readFileSync(new URL(file, root), 'utf8');
  const ingest = await ingestCamunda7(xml, { feel });
  const converted = await compileIngest(xml, ingest, feel, compileCamunda);
  const out = {};
  for (const d of converted.diagnostics.filter((x) => x.severity === 'error')) out[`error ${d.code}`] = d.element ?? '';
  for (const ir of converted.irs) {
    if (!ir.scopes.some((s) => s.kind === 'process' && s.startEvents.length)) continue;
    const result = run(ir, { variables: VARIABLES[file] ?? {}, job: (job) => ({ [`${job.elementId}Done`]: true }) });
    if (result.status === 'completed') out[ir.bpmnProcessId] = 'completed';
    else if (
      result.incident?.errorType === 'UNSUPPORTED_ELEMENT' &&
      /(subprocess|call activity) .* is not supported yet/.test(result.incident.errorMessage ?? result.incident.message)
    ) {
      out[ir.bpmnProcessId] = 'u08';
    } else if (result.incident?.errorType === 'UNSUPPORTED_ELEMENT' && /receive task .* has no message/.test(result.incident.errorMessage ?? '')) {
      out[ir.bpmnProcessId] = 'engine: receive task without a message';
    } else if (/model-embedded script/.test(result.incident?.errorMessage ?? '')) {
      out[ir.bpmnProcessId] = 'script incident';
    } else if (/JUEL|juel\./.test(result.incident?.errorMessage ?? '')) {
      out[ir.bpmnProcessId] = `juel incident: ${result.incident.errorMessage}`;
    } else out[ir.bpmnProcessId] = `${result.status}: ${JSON.stringify(result.incident ?? null)}`;
  }
  return out;
}

for (const [file, expected] of Object.entries(OUTCOMES)) {
  test(`${file} runs as pinned`, async () => {
    assert.deepEqual(await outcomes(file), expected);
  });
}

test('at least one Camunda 7 model runs to completion today', () => {
  assert.ok(Object.values(OUTCOMES).some((byProcess) => Object.values(byProcess).includes('completed')));
});
