// Command endpoint serialization, byte for byte, without the engine: a fake runtime returns the data Camunda returned
// in the recorded run (parsed from the fixture) or throws the rejection it gave, and the gateway must render the recorded
// response bytes exactly. This pins field order, null slots and rejection texts of every command endpoint the fixtures
// cover; the engine scenarios in camunda-conformance.test.ts take over once the runtime services are wired.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { createMemoryStore } from '@moabualruz/rice-flow-store/memory';
import { CamundaRejection, type CamundaRuntime, camundaModule, createGateway, type GoldenFixture, reasons } from '../src/index.ts';

const fixture = (id: string) => JSON.parse(readFileSync(new URL(`./fixtures/camunda-8.10/${id}.json`, import.meta.url), 'utf8')) as GoldenFixture;
const exchange = (id: string, name: string) => {
  const found = fixture(id).exchanges.find((e) => e.name === name);
  if (!found) throw new Error(`${id}: no exchange ${name}`);
  return found;
};
const bodyOf = (id: string, name: string) => JSON.parse(exchange(id, name).response.body);

function fakeRuntime(): CamundaRuntime {
  const deployments: Record<string, unknown> = { 'rf-job.bpmn': bodyOf('job-lifecycle', 'deploy'), 'rf-tier.dmn': bodyOf('decision-evaluation', 'deploy') };
  const fail = (command: string, reason: string): never => {
    throw new CamundaRejection(command, 'NOT_FOUND', reason);
  };
  return {
    deploy: async (resources) => deployments[resources[0]?.name ?? ''] as never,
    createProcessInstance: async (request) =>
      request.processDefinitionId === 'rf-job'
        ? bodyOf('job-lifecycle', 'create instance')
        : fail('CREATE', reasons.processDefinitionIdNotFound(request.processDefinitionId ?? '')),
    cancelProcessInstance: async (key) => fail('CANCEL', reasons.processInstanceNotFound(key)),
    activateJobs: async (request) => (request.type === 'rf-job-work' ? bodyOf('job-lifecycle', 'activate').jobs : []),
    completeJob: async (key) => fail('COMPLETE', reasons.jobNotFound('complete', key)),
    failJob: async (key) => fail('FAIL', reasons.jobNotFound('fail', key)),
    throwJobError: async (key) => fail('THROW_ERROR', reasons.jobErrorNotFound(key)),
    updateJob: async () => undefined,
    publishMessage: async (request) => {
      if (request.messageId === 'dup') throw new CamundaRejection('PUBLISH', 'ALREADY_EXISTS', reasons.messageAlreadyPublished('rf-m-1'));
      return bodyOf('message-correlation', 'publish');
    },
    correlateMessage: async (request) =>
      request.correlationKey === 'o-7' ? bodyOf('message-correlation', 'correlate') : fail('CORRELATE', reasons.subscriptionNotFound(request.name, request.correlationKey)),
    broadcastSignal: async () => bodyOf('signal-broadcast', 'broadcast'),
    assignUserTask: async () => undefined,
    unassignUserTask: async () => undefined,
    completeUserTask: async (key) => fail('COMPLETE', reasons.userTaskNotFound('complete', key)),
    updateUserTask: async () => undefined,
    resolveIncident: async () => undefined,
    evaluateDecision: async (request) =>
      request.decisionDefinitionId === 'rf-tier' ? bodyOf('decision-evaluation', 'evaluate') : fail('EVALUATE', reasons.decisionIdNotFound(request.decisionDefinitionId ?? '')),
    processDefinitionXml: async () => exchange('job-lifecycle', 'definition xml').response.body,
    decisionDefinitionXml: async () => undefined,
    decisionRequirementsXml: async () => undefined,
    pinClock: async () => undefined,
    resetClock: async () => undefined,
  };
}

const CASES: readonly [string, string, ((request: Record<string, unknown>) => Record<string, unknown>)?][] = [
  ['job-lifecycle', 'deploy'],
  ['job-lifecycle', 'create instance'],
  ['job-lifecycle', 'activate'],
  ['job-lifecycle', 'complete again'],
  ['job-lifecycle', 'definition xml'],
  ['job-failure-incident', 'cancel again'],
  ['engine-rejections', 'unknown definition id'],
  ['engine-rejections', 'complete missing job'],
  ['engine-rejections', 'fail missing job'],
  ['engine-rejections', 'throw error on missing job'],
  ['message-correlation', 'correlate'],
  ['message-correlation', 'correlate without subscriber'],
  ['message-correlation', 'publish'],
  ['message-correlation', 'publish duplicate id', (request) => ({ ...request, messageId: 'dup' })],
  ['message-correlation', 'publish without name'],
  ['signal-broadcast', 'broadcast'],
  ['signal-broadcast', 'broadcast without name'],
  ['user-task-lifecycle', 'complete again'],
  ['decision-evaluation', 'deploy'],
  ['decision-evaluation', 'evaluate'],
  ['decision-evaluation', 'evaluate missing'],
  ['decision-evaluation', 'evaluate without decision'],
  ['deployment-validation', 'no resources'],
];

describe('Camunda 8.10 command serialization, byte for byte', () => {
  for (const [id, name, rewrite] of CASES) {
    test(`${id}: ${name}`, async () => {
      const recorded = exchange(id, name);
      const store = createMemoryStore();
      // XML reads check the definition row's tenant first.
      if (name === 'definition xml')
        await store.projections.apply([{ op: 'upsert', entity: 'processDefinition', row: bodyOf('job-lifecycle', 'definition'), processInstanceKey: null, sequence: 1 }]);
      const gateway = createGateway({
        auth: { anonymous: { subject: 'anonymous', roles: ['admin'], namespaces: ['*'], tenants: ['*'] } },
        modules: [camundaModule({ store: store.projections, runtime: fakeRuntime() })],
      });
      const port = (await gateway.listen()).port;
      try {
        const init: RequestInit = { method: recorded.request.method };
        const step = (await import('../src/camunda/conformance/scenarios.ts')).SCENARIOS.find((s) => s.id === id)?.steps.find((s) => s.name === name);
        if (step?.multipart) {
          const form = new FormData();
          for (const part of step.multipart) form.append(part.name, new Blob([part.content]), part.filename ?? part.name);
          init.body = form;
        } else if (recorded.request.body !== undefined) {
          const body = rewrite ? rewrite(recorded.request.body as Record<string, unknown>) : recorded.request.body;
          init.body = JSON.stringify(body);
          init.headers = { 'content-type': 'application/json' };
        }
        const response = await fetch(`http://127.0.0.1:${port}${recorded.request.path}`, init);
        assert.equal(response.status, recorded.response.status);
        assert.equal(response.headers.get('content-type'), recorded.response.contentType);
        assert.equal(await response.text(), recorded.response.body);
      } finally {
        await gateway.close();
        await store.close();
      }
    });
  }
});
