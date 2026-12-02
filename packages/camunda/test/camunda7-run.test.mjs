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
import { beanResolver } from '@moabualruz/rice-flow-juel';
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
  // JUEL guards, mappings, collections and assignees evaluated by rice-flow-juel.
  [`${MIGRATION}payment_process.bpmn`]: { PaymentProcess: 'completed' },
  [`${C7}TwitterDemoProcess.bpmn`]: { TwitterDemoProcess: 'completed' },
  [`${C7}camunda-testing-job-announcement-publication.bpmn`]: { 'camunda-testing-job-announcement-publication': 'completed' },
  [`${C7}xslt-example.bpmn`]: { 'xslt-example': 'completed' },
  // The parents call their children (U08); the test driver completes each child.
  [`${MIGRATION}CallActivityComplex.bpmn`]: { CallActivityComplexParent: 'completed', CallActivityComplexChild: 'completed', CallActivityComplexGrandChild: 'completed' },
  [`${MIGRATION}MultiInstancesCallActivity.bpmn`]: { MultiInstancesCallActivity: 'completed', MultiInstancesCallActivityChild: 'completed' },
  // Beans are resolved by the deployment's JuelResolver; execution stays the default fallback when no bean matches (#87).
  [`${MIGRATION}process.bpmn`]: { 'sample-process-solution-process': 'completed' },
  [`${C7}camunda-testing-job-announcement.bpmn`]: { 'camunda-testing-job-announcement': 'completed' },
  // Camunda's dateTime() (rice-flow-juel #68, default in createJuelLanguageEvaluator) computes the due dates.
  [`${PLATFORM}invoice.v2.bpmn`]: { invoice: 'completed' },
  [`${PLATFORM}reviewInvoice.bpmn`]: { ReviewInvoice: 'completed' },
  // Script parameters compile to unevaluable programs: an incident when the mapping runs (ADR 0001).
  [`${C7}invokeRestService.bpmn`]: { holiday: 'script incident' },
  [`${PLATFORM}InputOutputTest.testInputScriptValue.bpmn`]: { testProcess: 'script incident' },
  'camunda7/camunda__camunda-bpmn-moddle__inputOutput-nestedList.bpmn': { testProcess: 'script incident' },
  // A receive task without a messageRef is valid BPMN (ADR 0001 / #48): it enters a wait with no subscription rather
  // than raising an incident; with no boundary/sibling flow in this fixture, the test driver reports it as `stuck`.
  [`${PLATFORM}InputOutputTest.testInputNested.bpmn`]: { testProcess: 'stuck' },
  // A Quartz cron timeCycle compiles to a cron cycle timer (U05). These processes start only by their timer start event,
  // which runs as a Temporal Schedule (U11); this reducer run starts them with no start event, so it stops there.
  [`${C7}loan-granting.bpmn`]: {
    loan_process: `incident: {"incidentKey":"2251799837685249","processInstanceKey":"2251799837685248","elementInstanceKey":"2251799837685248","elementId":"loan_process","errorType":"UNSUPPORTED_ELEMENT","errorMessage":"scope 'loan_process' has neither a none start event nor a flow node without incoming flows"}`,
  },
  [`${C7}order-handling.bpmn`]: {
    Order_Process: `incident: {"incidentKey":"2251799838685249","processInstanceKey":"2251799838685248","elementInstanceKey":"2251799838685248","elementId":"Order_Process","errorType":"UNSUPPORTED_ELEMENT","errorMessage":"scope 'Order_Process' has neither a none start event nor a flow node without incoming flows"}`,
  },
};
const VARIABLES = {
  [`${MIGRATION}payment_process.bpmn`]: { orderTotal: 10, customerCredit: 50, errorResolved: true },
  [`${C7}TwitterDemoProcess.bpmn`]: { approved: true },
  [`${C7}camunda-testing-job-announcement-publication.bpmn`]: { twitter: true, facebook: false, jobAnnouncementId: 1 },
  [`${C7}xslt-example.bpmn`]: { customers: ['a', 'b'] },
  [`${PLATFORM}invoice.v2.bpmn`]: { approved: true, clarified: true },
  [`${PLATFORM}reviewInvoice.bpmn`]: { reviewer: 'demo' },
  [`${MIGRATION}CallActivityComplex.bpmn`]: { region: 'USA', automaticAccept: true, accountFrom: 'a', accountTo: 'b', amountTransfer: 5, listAccounts: ['a-1'] },
  [`${MIGRATION}MultiInstancesCallActivity.bpmn`]: { callActivityMarker: 'LoopPara', listOfColors: ['red', 'blue'] },
  [`${MIGRATION}process.bpmn`]: { x: 10, y: 21 },
  [`${C7}camunda-testing-job-announcement.bpmn`]: { jobAnnouncementId: 1, approved: true },
};
const BEAN_RESOLVERS = {
  [`${MIGRATION}process.bpmn`]: beanResolver({
    sampleBean: {
      type: 'bean:sampleBean',
      get: (p) => ({ ok: false, failure: { code: 'juel.property-not-found', message: p } }),
      invoke: (method, args) =>
        method === 'someMethod' && args[0]?.kind === 'long'
          ? { ok: true, value: { kind: 'long', value: String(Number(args[0].value) * 2) } }
          : { ok: false, failure: { code: 'juel.method-not-found', message: method } },
    },
  }),
  [`${C7}camunda-testing-job-announcement.bpmn`]: beanResolver({
    jobAnnouncementService: {
      type: 'bean:jobAnnouncementService',
      get: (p) => ({ ok: false, failure: { code: 'juel.property-not-found', message: p } }),
      invoke: (method) => {
        if (method === 'findRequester') return { ok: true, value: 'requester' };
        if (method === 'findEditor') return { ok: true, value: 'editor' };
        return { ok: false, failure: { code: 'juel.method-not-found', message: method } };
      },
    },
  }),
};

async function outcomes(file) {
  const xml = readFileSync(new URL(file, root), 'utf8');
  const ingest = await ingestCamunda7(xml, { feel });
  const converted = await compileIngest(xml, ingest, feel, compileCamunda);
  const out = {};
  for (const d of converted.diagnostics.filter((x) => x.severity === 'error')) out[`error ${d.code}`] = d.element ?? '';
  for (const ir of converted.irs) {
    if (!ir.scopes.some((s) => s.kind === 'process' && s.startEvents.length)) continue;
    const result = run(ir, {
      variables: VARIABLES[file] ?? {},
      job: (job) => ({ [`${job.elementId}Done`]: true }),
      ...(BEAN_RESOLVERS[file] ? { juelResolver: BEAN_RESOLVERS[file] } : {}),
    });
    if (result.status === 'completed') out[ir.bpmnProcessId] = 'completed';
    else if (result.status === 'stuck' && !result.incident) {
      out[ir.bpmnProcessId] = 'stuck';
    } else if (
      result.incident?.errorType === 'UNSUPPORTED_ELEMENT' &&
      /(subprocess|call activity) .* is not supported yet/.test(result.incident.errorMessage ?? result.incident.message)
    ) {
      out[ir.bpmnProcessId] = 'u08';
    } else if (/model-embedded script/.test(result.incident?.errorMessage ?? '')) {
      out[ir.bpmnProcessId] = 'script incident';
    } else if (/JUEL|juel\./.test(result.incident?.errorMessage ?? '')) {
      // The failure code and its subject: the unresolved identifier or the unmapped function.
      const message = result.incident.errorMessage;
      const code = /juel\.[\w-]+/.exec(message)?.[0] ?? 'juel';
      const subject = /identifier '([^']+)'|function (\S+) is not mapped/.exec(message);
      out[ir.bpmnProcessId] = `juel incident: ${code}${subject ? ` ${subject[1] ?? subject[2]}` : ''}`;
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

test('InputOutputTest.testInputNested.bpmn evaluates its camunda:inputOutput variables before waiting on its receive task', async () => {
  const file = `${PLATFORM}InputOutputTest.testInputNested.bpmn`;
  const xml = readFileSync(new URL(file, root), 'utf8');
  const ingest = await ingestCamunda7(xml, { feel });
  const converted = await compileIngest(xml, ingest, feel, compileCamunda);
  assert.equal(converted.irs.length, 1);
  const result = run(converted.irs[0], { variables: {} });
  assert.equal(result.status, 'stuck');
  assert.equal(result.incident, undefined);
  const wait = Object.values(result.state.instances).find((i) => i.elementId === 'wait');
  assert.equal(wait?.status, 'waiting');
  assert.deepEqual(wait?.wait, { kind: 'event' });
  assert.deepEqual(Object.fromEntries(Object.entries(result.state.variables[wait.key] ?? {}).map(([k, v]) => [k, v.value])), {
    var1: { a: ['stringInListNestedInMap', 'b'], '${exprKey}': 'stringValueWithExprKey' },
    var2: 'stringConstantValue',
  });
});
