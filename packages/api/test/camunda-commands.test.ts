// Command endpoint serialization, byte for byte, without the engine: a fake runtime returns the data Camunda returned
// in the recorded run (parsed from the fixture) or throws the rejection it gave, and the gateway must render the recorded
// response bytes exactly. This pins field order, null slots and rejection texts of every command endpoint the fixtures
// cover; the engine scenarios in camunda-conformance.test.ts take over once the runtime services are wired.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { createMemoryStore } from '@moabualruz/rice-flow-store/memory';
import { CamundaRejection, type CamundaRuntime, camundaModule, createGateway, type GoldenFixture, parseMultipart, reasons } from '../src/index.ts';

describe('multipart deployments', () => {
  test('tenantId rejects invalid UTF-8', async (t) => {
    const gateway = createGateway({
      auth: { anonymous: { subject: 'anonymous', roles: ['admin'], namespaces: ['*'], tenants: ['*'] } },
      modules: [camundaModule({ store: createMemoryStore().projections, runtime: fakeRuntime() })],
    });
    const { port } = await gateway.listen();
    t.after(() => gateway.close());
    const body = new FormData();
    body.append('resources', new Blob(['data']), 'rf-job.bpmn');
    body.append('tenantId', new Blob([Uint8Array.of(0xff)]));
    const response = await fetch(`http://127.0.0.1:${port}/v2/deployments`, { method: 'POST', body });
    assert.equal(response.status, 400);
    assert.equal(((await response.json()) as { detail: string }).detail, 'Failed to read request');
  });

  test('only complete delimiter lines separate resources', () => {
    const content = Buffer.from('data--ABC123\r\n--ABC123-final\r\n--ABC123--more\r\n');
    const body = Buffer.concat([
      Buffer.from('--ABC123\r\nContent-Disposition: form-data; name="resources"; filename="invoice--ABC123-final.bpmn"\r\n\r\n'),
      content,
      Buffer.from('\r\n--ABC123 \t\r\nContent-Disposition: form-data; name="tenantId"\r\n\r\nnorth\r\n--ABC123--\r\n'),
    ]);
    assert.deepEqual(parseMultipart(body, 'multipart/form-data; boundary=ABC123'), [
      { name: 'resources', filename: 'invoice--ABC123-final.bpmn', content },
      { name: 'tenantId', content: Buffer.from('north') },
    ]);
  });

  test('quoted parameters preserve escaped quotes, backslashes and semicolons', () => {
    const body = Buffer.from('--abc\r\nContent-Disposition: form-data; note="x; y\\\\"; name="resources"; filename="Bob\\"s approval.form"\r\n\r\n{}\r\n--abc--');
    assert.deepEqual(parseMultipart(body, 'multipart/form-data; boundary="abc"'), [{ name: 'resources', filename: 'Bob"s approval.form', content: Buffer.from('{}') }]);
  });
});

const fixture = (id: string) => JSON.parse(readFileSync(new URL(`./fixtures/camunda-8.10/${id}.json`, import.meta.url), 'utf8')) as GoldenFixture;
const exchange = (id: string, name: string) => {
  const found = fixture(id).exchanges.find((e) => e.name === name);
  if (!found) throw new Error(`${id}: no exchange ${name}`);
  return found;
};
const bodyOf = (id: string, name: string) => JSON.parse(exchange(id, name).response.body);

interface OpsState {
  readonly suspended: boolean;
  readonly businessId: boolean;
  /** The recorded step whose batch operation body incident resolution returns. */
  readonly step?: string;
}

function fakeRuntime(ops: OpsState = { suspended: false, businessId: false }): CamundaRuntime {
  const deployments: Record<string, unknown> = { 'rf-job.bpmn': bodyOf('job-lifecycle', 'deploy'), 'rf-tier.dmn': bodyOf('decision-evaluation', 'deploy') };
  const fail = (command: string, reason: string): never => {
    throw new CamundaRejection(command, 'NOT_FOUND', reason);
  };
  return {
    deploy: async (resources) => deployments[resources[0]?.name ?? ''] as never,
    createProcessInstance: async (request) => {
      if (request.processDefinitionId === 'rf-job') return bodyOf('job-lifecycle', 'create instance');
      if (request.processDefinitionKey === DRAINING_DEF_KEY) throw new CamundaRejection('CREATE', 'INVALID_STATE', reasons.createOnDraining('rf-approval', 1, DRAINING_DEF_KEY));
      return fail('CREATE', reasons.processDefinitionIdNotFound(request.processDefinitionId ?? ''));
    },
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
    evaluateConditionals: async (request) => {
      if (request.processDefinitionKey === '1') return fail('EVALUATE', reasons.conditionalProcessNotFound('1'));
      if (ops.step === 'variables only, nothing deployed') return bodyOf('conditional-evaluation', 'variables only, nothing deployed');
      if (ops.step === 'no match') return bodyOf('conditional-evaluation', 'no match');
      if (ops.step === 'match') return bodyOf('conditional-evaluation', 'match');
      if (ops.step === 'match by definition key') return bodyOf('conditional-evaluation', 'match by definition key');
      throw new Error(`unexpected conditional step: ${ops.step}`);
    },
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
    deleteResource: async (key, options) => {
      if (key === RESOURCE_KEY && ops.step === 'delete') return bodyOf('resources', 'delete');
      if (key === RESOURCE_KEY && ops.step === 'delete again') return fail('DELETE', reasons.resourceNotFound(key));
      if (key === DRAINING_DEF_KEY && options.deleteHistory) throw new CamundaRejection('DELETE', 'INVALID_STATE', reasons.deleteDraining(key));
      if (key === DRAINING_DEF_KEY) return bodyOf('process-definition-deletion', 'delete');
      return fail('DELETE', reasons.resourceNotFound(key));
    },
    pinClock: async () => undefined,
    resetClock: async () => undefined,
    // Only the recorded instance of instance-operations exists; its state is set per case.
    suspendProcessInstance: async (key) => {
      if (key !== OPS_KEY) fail('SUSPEND', reasons.suspendNotFound(key));
      if (ops.suspended) throw new CamundaRejection('SUSPEND', 'INVALID_STATE', reasons.alreadySuspended(key));
    },
    resumeProcessInstance: async (key) => {
      if (key !== OPS_KEY) fail('RESUME', reasons.resumeNotFound(key));
      if (!ops.suspended) throw new CamundaRejection('RESUME', 'INVALID_STATE', reasons.notSuspended(key));
    },
    deleteProcessInstance: async (key) => {
      throw new CamundaRejection('DELETE', 'INVALID_STATE', reasons.deleteStillActive(key));
    },
    assignBusinessId: async (key) => {
      if (key !== OPS_KEY) fail('ASSIGN', reasons.businessIdNotFound(key));
      if (ops.businessId) throw new CamundaRejection('ASSIGN', 'INVALID_STATE', reasons.businessIdAlreadyAssigned(key));
    },
    resolveProcessInstanceIncidents: async () => bodyOf('instance-operations', ops.step ?? 'resolve incidents'),
    modifyProcessInstance: async () => undefined,
    migrateProcessInstance: async () => undefined,
    activateAdHocActivities: async () => undefined,
    setVariables: async () => undefined,
    createBatchOperation: async (request) => ({ batchOperationKey: '1', batchOperationType: request.type }),
  };
}

const OPS_KEY = bodyOf('instance-operations', 'create instance').processInstanceKey as string;
const RESOURCE_KEY = bodyOf('resources', 'delete').resourceKey as string;
const DRAINING_DEF_KEY = bodyOf('process-definition-deletion', 'delete').resourceKey as string;
const COND_DEF_KEY = bodyOf('conditional-evaluation', 'deploy').deployments[0].processDefinition.processDefinitionKey as string;
const OPS_STATE: Readonly<Record<string, { suspended: boolean; businessId: boolean }>> = {
  'suspend again': { suspended: true, businessId: false },
  resume: { suspended: true, businessId: false },
  'assign same business id': { suspended: false, businessId: true },
};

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
  ...[
    'suspension 0 {}',
    'suspension 2 {"rfNope":1}',
    'resumption 3 {"operationReference":1}',
    'deletion 5 {"operationReference":1}',
    'deletion 6 {"rfNope":1}',
    'business-id-assignment 7 {}',
    'business-id-assignment 8 {"businessId":"b-1"}',
    'business-id-assignment 9 {"businessId":"b-1","operationReference":1}',
    'incident-resolution 11 {"operationReference":1}',
    'incident-resolution 12 {"rfNope":1}',
    'set variables empty',
    'set variables unknown',
    'set variables not a map',
  ].map((name): [string, string] => ['instance-operations-binding', name]),
  ...[
    'resume while active',
    'suspend',
    'suspend again',
    'resume',
    'delete while active',
    'set variables',
    'set variables local',
    'set variables reference',
    'resolve incidents malformed body',
    'assign business id',
    'assign same business id',
    'resolve incidents',
  ].map((name): [string, string] => ['instance-operations', name]),
  ['resources', 'delete'],
  ['resources', 'delete again'],
  ['process-definition-deletion', 'delete'],
  ['process-definition-deletion', 'delete again'],
  ['process-definition-deletion', 'delete history while draining'],
  ['process-definition-deletion', 'create on draining'],
  ['conditional-evaluation', 'empty body'],
  ['conditional-evaluation', 'variables only, nothing deployed'],
  ['conditional-evaluation', 'unknown property'],
  ['conditional-evaluation', 'missing definition key'],
  ['conditional-evaluation', 'no match'],
  ['conditional-evaluation', 'match'],
  ['conditional-evaluation', 'match by definition key', (request) => ({ ...request, processDefinitionKey: COND_DEF_KEY })],
];

describe('Camunda 8.10 command serialization, byte for byte', () => {
  for (const [id, name, rewrite] of CASES) {
    test(`${id}: ${name}`, async () => {
      const recorded = exchange(id, name);
      const store = createMemoryStore();
      // XML reads check the definition row's tenant first.
      if (name === 'definition xml') await store.projections.write([{ entity: 'processDefinition', row: bodyOf('job-lifecycle', 'definition') }]);
      // Deletion and incident resolution look the instance up in the store first.
      if (id === 'instance-operations') await store.seedRows([{ entity: 'processInstance', row: bodyOf('instance-operations', 'active state') }]);
      const gateway = createGateway({
        auth: { anonymous: { subject: 'anonymous', roles: ['admin'], namespaces: ['*'], tenants: ['*'] } },
        modules: [camundaModule({ store: store.projections, runtime: fakeRuntime({ ...(OPS_STATE[name] ?? { suspended: false, businessId: false }), step: name }) })],
      });
      const port = (await gateway.listen()).port;
      try {
        const init: RequestInit = { method: recorded.request.method };
        const step = (await import('../src/camunda/conformance/scenarios.ts')).SCENARIOS.find((s) => s.id === id)?.steps.find((s) => s.name === name);
        if (step?.multipart) {
          const form = new FormData();
          for (const part of step.multipart) form.append(part.name, new Blob([part.content]), part.filename ?? part.name);
          init.body = form;
        } else if (recorded.request.rawBody !== undefined) {
          init.body = recorded.request.rawBody;
          init.headers = { 'content-type': 'application/json' };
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

test('multipart headers reject invalid UTF-8', () => {
  const body = Buffer.from('--abc\r\nContent-Disposition: form-data; name="resources"; filename="\xff"\r\n\r\n{}\r\n--abc--', 'latin1');
  assert.throws(() => parseMultipart(body, 'multipart/form-data; boundary=abc'), { status: 400 });
});
