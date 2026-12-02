// Gate G5: the Apache-2.0 Camunda 8 client (@camunda8/orchestration-cluster-api, the SDK line for Camunda 8.10) runs
// real BPMN and DMN models through /v2. The client validates every request and response against its own schemas
// (CAMUNDA_SDK_VALIDATION strict), so a response shape that differs from Camunda fails the scenario.
import createCamundaClient from '@camunda8/orchestration-cluster-api';
import { check, eventually, field, fixture, type Scenario, type ScenarioContext, unique } from './scenario.js';

type Call = (input?: unknown, options?: unknown) => Promise<unknown>;
/** The client methods the scenarios use, typed loosely: the scenarios assert on wire values, not on branded SDK types. */
export interface LooseCamunda {
  readonly [method: string]: Call | unknown;
}

export function camundaClient(ctx: ScenarioContext, key: string = ctx.keys.admin): LooseCamunda {
  return createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: ctx.httpUrl,
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_SDK_VALIDATION: 'req:strict,res:strict',
      CAMUNDA_SDK_LOG_LEVEL: 'error',
    },
    fetch: (input, init) => {
      const headers = new Headers(input instanceof Request ? input.headers : undefined);
      if (init?.headers) {
        new Headers(init.headers).forEach((value, name) => {
          headers.set(name, value);
        });
      }
      headers.set('authorization', `Bearer ${key}`);
      return fetch(input, { ...init, headers });
    },
  }) as unknown as LooseCamunda;
}

export const invoke = (client: LooseCamunda, method: string, ...args: unknown[]): Promise<unknown> => {
  const fn = client[method];
  if (typeof fn !== 'function') throw new Error(`the Camunda client has no ${method}`);
  return (fn as (...a: unknown[]) => Promise<unknown>).apply(client, args);
};

const wait = (ms = 20_000) => ({ consistency: { waitUpToMs: ms, pollIntervalMs: 250 } });

export async function deploy(client: LooseCamunda, ...models: string[]): Promise<unknown> {
  const result = await invoke(
    client,
    'deployResourcesFromFiles',
    models.map((model) => fixture(`models/${model}`)),
  );
  check(typeof field(result, 'deploymentKey') === 'string', `deployment returned no deploymentKey: ${JSON.stringify(result).slice(0, 300)}`);
  return result;
}

export async function start(client: LooseCamunda, processDefinitionId: string, variables: Record<string, unknown> = {}): Promise<string> {
  const created = await invoke(client, 'createProcessInstance', { processDefinitionId, variables });
  const key = field(created, 'processInstanceKey');
  check(typeof key === 'string' && /^-?[0-9]+$/.test(key), `createProcessInstance returned no decimal processInstanceKey: ${JSON.stringify(created)}`);
  return key;
}

export async function instanceState(client: LooseCamunda, processInstanceKey: string, state: 'ACTIVE' | 'COMPLETED' | 'TERMINATED', timeoutMs = 20_000): Promise<unknown> {
  return eventually(
    `process instance ${processInstanceKey} ${state}`,
    async () => {
      const instance = await invoke(client, 'getProcessInstance', { processInstanceKey }, wait(2000));
      return field(instance, 'state') === state ? instance : undefined;
    },
    timeoutMs,
  );
}

export async function activateOne(client: LooseCamunda, type: string, processInstanceKey?: string): Promise<Record<string, unknown>> {
  return eventually(`a ${type} job`, async () => {
    const result = await invoke(client, 'activateJobs', { type, maxJobsToActivate: 10, timeout: 30_000, worker: 'rice-flow-e2e', requestTimeout: 2000 });
    const jobs = (field(result, 'jobs') as Record<string, unknown>[] | undefined) ?? [];
    return jobs.find((job) => processInstanceKey === undefined || job.processInstanceKey === processInstanceKey);
  });
}

async function variablesOf(client: LooseCamunda, processInstanceKey: string, names: readonly string[]): Promise<Record<string, unknown>> {
  return eventually(`variables ${names.join(', ')} of ${processInstanceKey}`, async () => {
    const page = await invoke(client, 'searchVariables', { filter: { processInstanceKey } }, wait(2000));
    const items = (field(page, 'items') as { name: string; value: string }[] | undefined) ?? [];
    const found = Object.fromEntries(items.filter((item) => names.includes(item.name)).map((item) => [item.name, JSON.parse(item.value)]));
    return names.every((name) => name in found) ? found : undefined;
  });
}

const G5 = (id: string, title: string, needs: Scenario['needs'], run: (client: LooseCamunda, ctx: ScenarioContext) => Promise<void>, extra: Partial<Scenario> = {}): Scenario => ({
  id: `c8.${id}`,
  gate: 'G5',
  title,
  needs,
  run: (ctx) => run(camundaClient(ctx), ctx),
  ...extra,
});

const CORE = ['U11', 'U12', 'U13', 'U15'] as const;

export const camundaScenarios: readonly Scenario[] = [
  G5('topology', 'GET /v2/topology answers with brokers and partitions', ['U15'], async (client) => {
    const topology = await invoke(client, 'getTopology');
    check(Array.isArray(field(topology, 'brokers')), 'topology has no brokers array');
    check(typeof field(topology, 'gatewayVersion') === 'string', 'topology has no gatewayVersion');
  }),
  G5('deploy', 'Multipart deployment of BPMN and DMN returns process and decision definitions', ['U12', 'U13', 'U15'], async (client) => {
    const result = await deploy(client, 'service-task.bpmn', 'discount.dmn');
    const processes = field(result, 'processes') as { processDefinitionId: string; processDefinitionVersion?: number; version?: number }[];
    const decisions = field(result, 'decisions') as { decisionDefinitionId: string }[];
    check(
      processes?.some((p) => p.processDefinitionId === 'e2e-service-task' && (p.processDefinitionVersion ?? p.version ?? 0) >= 1),
      'process definition missing from the deployment',
    );
    check(
      decisions?.some((d) => d.decisionDefinitionId === 'e2e-discount'),
      'decision definition missing from the deployment',
    );
  }),
  G5('service-task', 'Activate and complete a job; the instance completes with the job variables', [...CORE], async (client) => {
    await deploy(client, 'service-task.bpmn');
    const key = await start(client, 'e2e-service-task', { input: 21 });
    const job = await activateOne(client, 'e2e-work', key);
    check(field(job, 'customHeaders.purpose') === 'e2e', 'job custom headers were not delivered');
    check(field(job, 'variables.input') === 21, 'job variables were not delivered');
    await invoke(client, 'completeJob', { jobKey: job.jobKey, variables: { output: 42 } });
    await instanceState(client, key, 'COMPLETED');
    check((await variablesOf(client, key, ['output'])).output === 42, 'job result variable missing');
  }),
  G5('job-worker', 'The SDK polling job worker completes jobs end to end', [...CORE], async (client) => {
    await deploy(client, 'service-task.bpmn');
    const key = await start(client, 'e2e-service-task', { input: 1 });
    const create = client.createJobWorker as (config: unknown) => { stop(): unknown };
    const worker = create.call(client, {
      jobType: 'e2e-work',
      jobTimeoutMs: 30_000,
      maxParallelJobs: 4,
      pollIntervalMs: 200,
      workerName: 'rice-flow-e2e-worker',
      jobHandler: (job: { complete(variables: unknown): Promise<unknown> }) => job.complete({ byWorker: true }),
    });
    try {
      await instanceState(client, key, 'COMPLETED');
    } finally {
      await worker.stop();
    }
  }),
  G5('incident', 'A failed job with no retries raises an incident; resolving it after a retry update completes the instance', [...CORE], async (client) => {
    await deploy(client, 'incident.bpmn');
    const key = await start(client, 'e2e-incident');
    const job = await activateOne(client, 'e2e-incident', key);
    await invoke(client, 'failJob', { jobKey: job.jobKey, retries: 0, errorMessage: 'e2e induced failure' });
    const incident = await eventually('an incident', async () => {
      const page = await invoke(client, 'searchIncidents', { filter: { processInstanceKey: key } }, wait(2000));
      return ((field(page, 'items') as Record<string, unknown>[] | undefined) ?? []).find((item) => item.state === 'ACTIVE');
    });
    check(incident.errorType === 'JOB_NO_RETRIES', `incident errorType ${String(incident.errorType)}, expected JOB_NO_RETRIES`);
    check(incident.errorMessage === 'e2e induced failure', 'incident does not carry the job error message');
    await invoke(client, 'updateJob', { jobKey: job.jobKey, changeset: { retries: 1 } });
    await invoke(client, 'resolveIncident', { incidentKey: incident.incidentKey });
    const retried = await activateOne(client, 'e2e-incident', key);
    await invoke(client, 'completeJob', { jobKey: retried.jobKey });
    await instanceState(client, key, 'COMPLETED');
  }),
  G5('bpmn-error', 'A BPMN error thrown by a job is caught by the error boundary event', [...CORE], async (client) => {
    await deploy(client, 'error-boundary.bpmn');
    const key = await start(client, 'e2e-error-boundary');
    const job = await activateOne(client, 'e2e-error', key);
    await invoke(client, 'throwJobError', { jobKey: job.jobKey, errorCode: 'E2E_FAIL', errorMessage: 'business failure' });
    await instanceState(client, key, 'COMPLETED');
    const elements = await eventually('the boundary path', async () => {
      const page = await invoke(client, 'searchElementInstances', { filter: { processInstanceKey: key } }, wait(2000));
      const ids = ((field(page, 'items') as { elementId: string }[] | undefined) ?? []).map((item) => item.elementId);
      return ids.includes('handled-end') ? ids : undefined;
    });
    check(!elements.includes('normal-end'), 'the normal path ran after the error');
  }),
  G5('message-correlation', 'A published message correlates to a waiting subscription by correlation key', [...CORE], async (client) => {
    await deploy(client, 'message-catch.bpmn');
    const orderId = unique('order');
    const key = await start(client, 'e2e-message-catch', { orderId });
    await eventually('the message subscription', async () => {
      const page = await invoke(client, 'searchMessageSubscriptions', { filter: { processInstanceKey: key } }, wait(2000));
      return ((field(page, 'items') as unknown[] | undefined) ?? []).length > 0 ? true : undefined;
    });
    await invoke(client, 'publishMessage', { name: 'e2e-message', correlationKey: orderId, timeToLive: 0, variables: { paid: true } });
    await instanceState(client, key, 'COMPLETED');
    check((await variablesOf(client, key, ['paid'])).paid === true, 'message variables were not merged');
  }),
  G5('message-buffered', 'A message published before the subscription opens is buffered for its time to live and then correlates', [...CORE], async (client) => {
    await deploy(client, 'message-catch.bpmn');
    const orderId = unique('early');
    await invoke(client, 'publishMessage', { name: 'e2e-message', correlationKey: orderId, timeToLive: 60_000, variables: { early: true } });
    const key = await start(client, 'e2e-message-catch', { orderId });
    await instanceState(client, key, 'COMPLETED');
  }),
  G5('message-correlate', 'POST /v2/messages/correlation returns the correlated process instance', [...CORE], async (client) => {
    await deploy(client, 'message-catch.bpmn');
    const orderId = unique('sync');
    const key = await start(client, 'e2e-message-catch', { orderId });
    const result = await eventually('a correlation', async () => {
      try {
        return await invoke(client, 'correlateMessage', { name: 'e2e-message', correlationKey: orderId, variables: {} });
      } catch {
        return undefined; // the subscription may not be open yet
      }
    });
    check(field(result, 'processInstanceKey') === key, 'correlation reported another process instance');
  }),
  G5('message-start', 'A message start event creates an instance carrying the message variables', [...CORE], async (client) => {
    await deploy(client, 'message-start.bpmn');
    const token = unique('start');
    await invoke(client, 'publishMessage', { name: 'e2e-start-message', correlationKey: token, timeToLive: 0, variables: { token } });
    const job = await eventually('the started instance job', async () => {
      const found = await activateOne(client, 'e2e-after-start');
      return field(found, 'variables.token') === token ? found : undefined;
    });
    await invoke(client, 'completeJob', { jobKey: job.jobKey });
    await instanceState(client, String(job.processInstanceKey), 'COMPLETED');
  }),
  G5('signal-broadcast', 'A broadcast signal resumes every waiting instance', [...CORE], async (client) => {
    await deploy(client, 'signal-catch.bpmn');
    const keys = [await start(client, 'e2e-signal-catch'), await start(client, 'e2e-signal-catch')];
    await eventually('both signal subscriptions', async () => {
      const page = await invoke(client, 'searchElementInstances', { filter: { elementId: 'wait', state: 'ACTIVE' } }, wait(2000));
      const waiting = new Set(((field(page, 'items') as { processInstanceKey: string }[] | undefined) ?? []).map((item) => item.processInstanceKey));
      return keys.every((key) => waiting.has(key)) ? true : undefined;
    });
    await invoke(client, 'broadcastSignal', { signalName: 'e2e-signal', variables: {} });
    for (const key of keys) await instanceState(client, key, 'COMPLETED');
  }),
  G5('user-task', 'A Camunda user task is searchable and completes through /v2/user-tasks', [...CORE], async (client) => {
    await deploy(client, 'user-task.bpmn');
    const key = await start(client, 'e2e-user-task');
    const task = await eventually('a created user task', async () => {
      const page = await invoke(client, 'searchUserTasks', { filter: { processInstanceKey: key, state: 'CREATED' } }, wait(2000));
      return ((field(page, 'items') as Record<string, unknown>[] | undefined) ?? [])[0];
    });
    check((task.candidateGroups as string[] | undefined)?.includes('e2e-reviewers'), 'candidate groups missing on the user task');
    await invoke(client, 'completeUserTask', { userTaskKey: task.userTaskKey, variables: { approved: true } });
    await instanceState(client, key, 'COMPLETED');
  }),
  G5('timer', 'A timer intermediate event fires after its duration', [...CORE], async (client) => {
    await deploy(client, 'timer.bpmn');
    const key = await start(client, 'e2e-timer');
    await instanceState(client, key, 'COMPLETED', 30_000);
  }),
  G5('gateways', 'Parallel fork and join, then an exclusive gateway with a FEEL condition and a default flow', [...CORE], async (client) => {
    await deploy(client, 'gateways.bpmn');
    const big = await start(client, 'e2e-gateways', { amount: 500 });
    const small = await start(client, 'e2e-gateways', { amount: 5 });
    for (const key of [big, small]) await instanceState(client, key, 'COMPLETED');
    const ended = async (key: string) => {
      const page = await invoke(client, 'searchElementInstances', { filter: { processInstanceKey: key, type: 'END_EVENT' } }, wait(5000));
      return ((field(page, 'items') as { elementId: string }[] | undefined) ?? []).map((item) => item.elementId);
    };
    check((await ended(big)).includes('big-end'), 'the FEEL condition did not route amount 500 to big-end');
    check((await ended(small)).includes('small-end'), 'the default flow did not route amount 5 to small-end');
    check((await variablesOf(client, big, ['leftDone', 'rightDone'])).rightDone === 'right', 'parallel branch outputs missing');
  }),
  G5('call-activity', 'A call activity starts the child process and propagates its variables', [...CORE], async (client) => {
    await deploy(client, 'call-activity.bpmn');
    const key = await start(client, 'e2e-call-parent');
    await instanceState(client, key, 'COMPLETED');
    check((await variablesOf(client, key, ['childResult'])).childResult === 'from-child', 'child variables were not propagated');
    const children = await invoke(client, 'searchProcessInstances', { filter: { parentProcessInstanceKey: key } }, wait(5000));
    check(((field(children, 'items') as unknown[] | undefined) ?? []).length === 1, 'the child instance is not linked to its parent');
  }),
  G5('decision-evaluate', 'POST /v2/decision-definitions/evaluation evaluates a deployed DMN table', ['U12', 'U15'], async (client) => {
    await deploy(client, 'discount.dmn');
    const result = await invoke(client, 'evaluateDecision', { decisionDefinitionId: 'e2e-discount', variables: { customerType: 'gold', amount: 150 } });
    check(field(result, 'output') === '0.15', `decision output ${JSON.stringify(field(result, 'output'))}, expected "0.15"`);
    const matched = field(result, 'evaluatedDecisions') as { matchedRules: { ruleId: string }[] }[] | undefined;
    check(matched?.[0]?.matchedRules?.[0]?.ruleId === 'r1', 'matched rule r1 not reported');
  }),
  G5('business-rule-task', 'A business rule task evaluates the decision and stores the result variable', [...CORE], async (client) => {
    await deploy(client, 'discount.dmn', 'business-rule.bpmn');
    const key = await start(client, 'e2e-business-rule', { customerType: 'gold', amount: 50 });
    await instanceState(client, key, 'COMPLETED');
    check((await variablesOf(client, key, ['discount'])).discount === 0.1, 'business rule result variable missing or wrong');
  }),
  G5('cancel', 'Cancelling a waiting instance terminates it', [...CORE], async (client) => {
    await deploy(client, 'user-task.bpmn');
    const key = await start(client, 'e2e-user-task');
    await instanceState(client, key, 'ACTIVE');
    await invoke(client, 'cancelProcessInstance', { processInstanceKey: key });
    await instanceState(client, key, 'TERMINATED');
  }),
  G5('camunda7-model', 'A Camunda 7 model (external task topic, JUEL input mapping) deploys and runs through /v2 jobs', ['U11', 'U12', 'U14', 'U15'], async (client) => {
    await deploy(client, 'camunda7-external.bpmn');
    const key = await start(client, 'e2e-camunda7-external', { amount: 4 });
    const job = await activateOne(client, 'e2e-c7-topic', key);
    check(field(job, 'variables.total') === 8, `JUEL input mapping \${amount * 2} gave ${JSON.stringify(field(job, 'variables.total'))}`);
    await invoke(client, 'completeJob', { jobKey: job.jobKey });
    await instanceState(client, key, 'COMPLETED');
  }),
  G5('problem-detail', 'An unknown process definition answers 404 as an RFC 9457 problem detail', ['U15'], async (_client, ctx) => {
    const response = await fetch(`${ctx.httpUrl}/v2/process-instances`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.keys.admin}`, 'content-type': 'application/json' },
      body: JSON.stringify({ processDefinitionId: unique('missing-process') }),
    });
    check(response.status === 404, `status ${response.status}, expected 404`);
    check(response.headers.get('content-type')?.startsWith('application/problem+json'), 'not application/problem+json');
    const body = (await response.json()) as Record<string, unknown>;
    for (const name of ['type', 'title', 'status', 'detail', 'instance']) check(name in body, `problem detail lacks ${name}`);
    check(!/^no route for /.test(String(body.detail)), 'the 404 came from the gateway router (no /v2 route), not from process definition lookup');
  }),
];
