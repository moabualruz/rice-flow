// Messages and signals for an instance whose workflow has ended while its subscription is still open in the store: an
// operator terminated it, or the message itself ended it and the answer got lost.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { bpmnCompilerLanguages, SEARCH_ATTRIBUTES } from '@moabualruz/rice-flow-bpmn-temporal';
import { defineSearchAttributeKey, SearchAttributeType } from '@temporalio/common';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { DefaultLogger, Runtime, Worker } from '@temporalio/worker';
import { createMemoryStore } from '../../../store/src/memory/index.ts';
import { createBpmnCompiler } from '../../src/compiler.ts';
import { NotCorrelatedError } from '../../src/messages.ts';
import { createRuntimeServices } from '../../src/services.ts';
import { createRuntimeActivities, createTemporalCompletion, createTemporalGateway, createTemporalSchedules } from '../../src/temporal.ts';

const TASK_QUEUE = 'rice-flow-ended-instance';
const workflowsUrl = new URL('../../../bpmn-temporal/test/fixtures/workflows.ts', import.meta.url);
const workflowsPath = fileURLToPath(workflowsUrl);
assert.equal(pathToFileURL(workflowsPath).href, workflowsUrl.href, 'the worker path must round-trip through the filesystem');

let env;
let worker;
let running;
let services;
let store;
let gateway;
const delivered = [];

before(async () => {
  Runtime.install({ logger: new DefaultLogger('WARN') });
  env = await TestWorkflowEnvironment.createLocal({
    server: { searchAttributes: SEARCH_ATTRIBUTES.map((name) => defineSearchAttributeKey(name, SearchAttributeType.KEYWORD)) },
  });
  store = createMemoryStore({ claimPollMs: 10 });
  const ports = { client: env.client, taskQueue: TASK_QUEUE };
  gateway = createTemporalGateway(ports);
  services = createRuntimeServices({
    store,
    gateway: {
      ...gateway,
      deliverMessage: (key, delivery) => {
        delivered.push({ key, delivery });
        return gateway.deliverMessage(key, delivery);
      },
    },
    completion: createTemporalCompletion(env.client),
    schedules: createTemporalSchedules(ports),
    bpmn: createBpmnCompiler(bpmnCompilerLanguages()),
  });
  worker = await Worker.create({ connection: env.nativeConnection, taskQueue: TASK_QUEUE, workflowsPath, activities: createRuntimeActivities(services) });
  running = worker.run();
  await services.deployments.deploy({ resources: [{ name: 'wait-for-go.bpmn', content: readFileSync(new URL('../fixtures/wait-for-go.bpmn', import.meta.url), 'utf8') }] });
});

after(async () => {
  worker?.shutdown();
  await running;
  await env?.teardown();
});

async function waiting(order) {
  const { processInstanceKey } = await services.router.correlate({ name: 'begin', correlationKey: order, variables: { order } });
  for (let i = 0; i < 400; i++) {
    const open = await store.correlation.signalTargets('all', '<default>');
    if (open.subscriptions.some((s) => s.processInstanceKey === processInstanceKey)) return processInstanceKey;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('the instance never waited');
}
const workflow = (key) => env.client.workflow.getHandle(`pi-${key}`);

test('a message for an instance an operator terminated is not correlated, and no delivery stays behind', async () => {
  const key = await waiting('order-1');
  await workflow(key).terminate('test');
  await assert.rejects(services.router.correlate({ name: 'go', correlationKey: 'order-1' }), NotCorrelatedError);
  assert.equal(await store.correlation.correlate({ name: 'go', correlationKey: 'order-1', tenantId: '<default>', variables: {} }), undefined, 'its subscription is closed');
});

test('a message that ended its instance counts as delivered when it is carried again', async () => {
  const key = await waiting('order-2');
  await services.router.correlate({ name: 'go', correlationKey: 'order-2' });
  await workflow(key).result();
  const first = delivered.find((d) => d.key === key);
  assert.equal(await gateway.deliverMessage(key, first.delivery), 'accepted');
});

test('a signal reaches the other instances when one of them was terminated', async () => {
  const [ended, live] = [await waiting('order-3'), await waiting('order-4')];
  await workflow(ended).terminate('test');
  await services.router.broadcastSignal({ signalName: 'all' });
  assert.equal((await workflow(live).result()).outcome, 'completed');
});
