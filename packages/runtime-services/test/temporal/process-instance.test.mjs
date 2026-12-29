// End to end on a Temporal CLI dev server: the runtime services (U12) over the memory store, wired to the real process
// instance workflow (U11) through the Temporal ports, with the shared expression language wiring. A Camunda 8 model is
// deployed (its timer start becomes a Temporal Schedule), a published message starts an instance by update-with-start,
// a worker activates and completes the job through the broker, and the instance completes in the projection store.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { bpmnCompilerLanguages, SEARCH_ATTRIBUTES } from '@moabualruz/rice-flow-bpmn-temporal';
import { defineSearchAttributeKey, SearchAttributeType } from '@temporalio/common';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { DefaultLogger, Runtime, Worker } from '@temporalio/worker';
import { createMemoryStore } from '../../../store/src/memory/index.ts';
import { createBpmnCompiler, createDmnReader } from '../../src/compiler.ts';
import { createRuntimeServices } from '../../src/services.ts';
import { createRuntimeActivities, createTemporalCompletion, createTemporalGateway, createTemporalSchedules } from '../../src/temporal.ts';

const TASK_QUEUE = 'rice-flow-runtime-e2e';
const workflowsUrl = new URL('../../../bpmn-temporal/test/fixtures/workflows.ts', import.meta.url);
const workflowsPath = fileURLToPath(workflowsUrl);
assert.equal(pathToFileURL(workflowsPath).href, workflowsUrl.href, 'the worker path must round-trip through the filesystem');
const fixture = (name) => ({ name, content: readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8') });

let env;
let worker;
let running;
let services;
let store;
const errors = [];

before(async () => {
  Runtime.install({ logger: new DefaultLogger('WARN') });
  env = await TestWorkflowEnvironment.createLocal({
    server: { searchAttributes: SEARCH_ATTRIBUTES.map((name) => defineSearchAttributeKey(name, SearchAttributeType.KEYWORD)) },
  });
  store = createMemoryStore({ claimPollMs: 10 });
  const ports = { client: env.client, taskQueue: TASK_QUEUE };
  services = createRuntimeServices({
    store,
    gateway: createTemporalGateway(ports),
    completion: createTemporalCompletion(env.client),
    schedules: createTemporalSchedules(ports),
    bpmn: createBpmnCompiler(bpmnCompilerLanguages()),
    dmn: createDmnReader(),
    onError: (error) => errors.push(error),
  });
  worker = await Worker.create({
    connection: env.nativeConnection,
    taskQueue: TASK_QUEUE,
    workflowsPath,
    activities: createRuntimeActivities(services),
  });
  running = worker.run();
});

after(async () => {
  worker?.shutdown();
  await running;
  await env?.teardown();
});

async function until(probe, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('until: timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('deploy, message start, job activation and completion run end to end on Temporal', async () => {
  const deployed = await services.deployments.deploy({ resources: [fixture('order-v1.bpmn')] });
  const definition = deployed.deployments.find((d) => d.processDefinition)?.processDefinition;
  assert.equal(definition.processDefinitionId, 'order');

  const schedules = [];
  for await (const s of env.client.schedule.list()) schedules.push(s.scheduleId);
  assert.ok(
    schedules.some((id) => id.endsWith(':order:nightly')),
    'the timer start event became a Temporal Schedule',
  );

  // Correlate (not publish) answers with the instance the message reached, here the one its start event created.
  const published = await services.router.correlate({ name: 'paid', correlationKey: 'order-7', variables: { orderId: 'order-7', amount: 12 } });
  const processInstanceKey = published.processInstanceKey;
  assert.ok(processInstanceKey, 'the message started an instance');

  const [job] = await until(async () => {
    const jobs = await services.jobs.activate({ type: 'pay', worker: 'e2e', timeout: 30_000, maxJobsToActivate: 1, requestTimeout: 1_000 });
    return jobs.length > 0 && jobs;
  });
  assert.equal(job.processInstanceKey, processInstanceKey);
  assert.equal(job.processDefinitionKey, definition.processDefinitionKey);
  assert.deepEqual(job.variables, { orderId: 'order-7', amount: 12 });
  await services.jobs.complete(job.jobKey, { variables: { paid: true } });

  const result = await env.client.workflow.getHandle(`pi-${processInstanceKey}`).result();
  assert.equal(result.outcome, 'completed');
  assert.deepEqual(result.variables, { orderId: 'order-7', amount: 12, paid: true });
  const row = await until(async () => {
    const found = await store.projections.get('processInstance', processInstanceKey);
    return found?.state === 'COMPLETED' && found;
  });
  assert.equal(row.processDefinitionId, 'order');
  assert.equal(row.processDefinitionVersion, definition.processDefinitionVersion);
  assert.deepEqual(errors, []);
});
