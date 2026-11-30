// A real Temporal dev server (the Temporal CLI dev server started by @temporalio/testing), one worker running the test
// bundle, and in-memory fakes of the runtime services activities (plan unit U12). Fails closed: no server, no pass.
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CompleteAsyncError, Context } from '@temporalio/activity';
import { defineSearchAttributeKey, SearchAttributeType } from '@temporalio/common';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { DefaultLogger, Runtime, Worker } from '@temporalio/worker';
import { SEARCH_ATTRIBUTES } from '../../dist/index.js';

const here = dirname(fileURLToPath(import.meta.url));
export const workflowsPath = resolve(here, '../fixtures/workflows.ts');
export const TASK_QUEUE = 'rice-flow-bpmn-test';
export const IDENTITY = 'rice-flow-bpmn-test';

export function irOf(bpmnProcessId, elements) {
  const body = { schema: 'rice-flow.bpmn-ir/1', bpmnProcessId, elements };
  return { ...body, sha256: createHash('sha256').update(JSON.stringify(body)).digest('hex') };
}

export class FakeRuntime {
  definitions = new Map();
  latest = new Map();
  projections = new Map();
  jobs = new Map();
  tokens = new Map();
  broadcasts = [];
  children = [];
  childBlocks = new Map();
  nextKey = 1_000_000n;
  client;

  deploy(ir) {
    const definitionKey = this.allocate(1);
    this.definitions.set(definitionKey, ir);
    this.latest.set(ir.bpmnProcessId, definitionKey);
    return { definitionKey, irSha256: ir.sha256 };
  }

  allocate(count) {
    const start = this.nextKey;
    this.nextKey += BigInt(count);
    return start.toString();
  }

  keyBlock() {
    return { start: this.allocate(10_000), count: 10_000 };
  }

  trace(processInstanceKey) {
    const batches = [...(this.projections.get(processInstanceKey)?.values() ?? [])].sort((a, b) => a.sequence - b.sequence);
    return batches.flatMap((batch) => batch.records.map((r) => `${r.element}:${r.transition}`));
  }

  childrenOf(parentDefinitionKey) {
    return this.children.filter((c) => c.parentDefinitionKey === parentDefinitionKey).map((c) => c.childKey);
  }

  openJobs(type) {
    return [...this.jobs.values()].filter((job) => job.open && (!type || job.job.type === type));
  }

  async completeJob(jobKey, outcome) {
    const job = this.jobs.get(jobKey);
    job.open = false;
    await this.client.activity.complete(job.taskToken, outcome);
  }

  activities() {
    return {
      'rf.loadDefinition': async ({ definitionKey, irSha256 }) => {
        const ir = this.definitions.get(definitionKey);
        if (!ir || ir.sha256 !== irSha256) throw new Error(`unknown definition ${definitionKey}`);
        return ir;
      },
      'rf.job': async ({ processInstanceKey, job }) => {
        const { taskToken } = Context.current().info;
        const prior = this.jobs.get(job.jobKey);
        this.tokens.set(job.jobKey, [...(this.tokens.get(job.jobKey) ?? []), taskToken]);
        this.jobs.set(job.jobKey, { processInstanceKey, job, taskToken, open: true, issued: (prior?.issued ?? 0) + 1 });
        throw new CompleteAsyncError();
      },
      'rf.decision': async ({ request }) => ({ decided: request.decision }),
      'rf.project': async (batch) => {
        const byPi = this.projections.get(batch.processInstanceKey) ?? new Map();
        byPi.set(batch.sequence, batch);
        this.projections.set(batch.processInstanceKey, byPi);
      },
      'rf.prepareChild': async ({ parentDefinitionKey, child }) => {
        const definitionKey = this.latest.get(child.bpmnProcessId);
        const keyBlock = this.keyBlock();
        if (!this.childBlocks.has(child.childKey)) this.children.push({ parentDefinitionKey, childKey: child.childKey });
        this.childBlocks.set(child.childKey, keyBlock.start);
        return { definitionKey, irSha256: this.definitions.get(definitionKey).sha256, keyBlock };
      },
      'rf.allocateInstance': async () => ({ processInstanceKey: this.allocate(1), keyBlock: this.keyBlock() }),
      'rf.broadcastSignal': async (input) => {
        this.broadcasts.push(input);
      },
      'rf.publishMessage': async (input) => {
        this.broadcasts.push(input);
      },
      tick: async () => ({}),
    };
  }
}

export async function startHarness() {
  Runtime.install({ logger: new DefaultLogger('WARN') });
  const env = await TestWorkflowEnvironment.createLocal({
    server: { searchAttributes: SEARCH_ATTRIBUTES.map((name) => defineSearchAttributeKey(name, SearchAttributeType.KEYWORD)) },
    client: { identity: IDENTITY },
  });
  const runtime = new FakeRuntime();
  runtime.client = env.client;
  const worker = await Worker.create({
    connection: env.nativeConnection,
    taskQueue: TASK_QUEUE,
    workflowsPath,
    activities: runtime.activities(),
    identity: IDENTITY,
  });
  const running = worker.run();
  return {
    env,
    client: env.client,
    runtime,
    worker,
    async start(ir, variables = {}, extra = {}) {
      const { definitionKey, irSha256 } = runtime.definitions.has(extra.definitionKey) ? extra : runtime.deploy(ir);
      const processInstanceKey = runtime.allocate(1);
      const input = { processInstanceKey, definitionKey, irSha256, variables, keyBlock: runtime.keyBlock() };
      const { processInstanceStartOptions } = await import('../../dist/index.js');
      const { workflowType, ...options } = processInstanceStartOptions(input, { taskQueue: TASK_QUEUE, bpmnProcessId: ir.bpmnProcessId });
      const handle = await env.client.workflow.start(workflowType, options);
      return { handle, processInstanceKey, definitionKey };
    },
    async stop() {
      worker.shutdown();
      await running;
      await env.teardown();
    },
  };
}

/** Poll until `probe` returns a truthy value (default 20 s). */
export async function until(probe, { timeoutMs = 20_000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('until: timed out');
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/** Assert an update or call failed with a cause whose message matches. */
export async function rejectsWith(promise, pattern, message) {
  let error;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  if (!error) throw new Error(message ?? `expected a failure matching ${pattern}`);
  const text = [error.message, error.cause?.message, error.cause?.cause?.message].filter(Boolean).join(' | ');
  if (!pattern.test(text)) throw new Error(`${message ?? 'unexpected failure'}: ${text}`);
}

export const HISTORIES_DIR = resolve(here, '../histories');
const REPOSITORY_ROOT = resolve(here, '../../../..');

/**
 * With RF_RECORD_HISTORIES=1, write the history of every closed execution in the namespace to `test/histories`, the
 * replay corpus `npm test` replays on every change (ADR 0001 section 9). Names follow the workflow type, the BPMN
 * process id and the start order, so a re-recording replaces files instead of adding new ones.
 */
export async function recordHistories(client) {
  if (process.env.RF_RECORD_HISTORIES !== '1') return 0;
  const { mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const { historyToJSON } = await import('@temporalio/common/lib/proto-utils.js');
  const executions = [];
  for await (const execution of client.workflow.list({ query: 'ExecutionStatus != "Running"' })) executions.push(execution);
  executions.sort((a, b) => a.startTime - b.startTime || a.workflowId.localeCompare(b.workflowId));
  rmSync(HISTORIES_DIR, { recursive: true, force: true });
  mkdirSync(HISTORIES_DIR, { recursive: true });
  const counts = new Map();
  for (const execution of executions) {
    const label = `${execution.type}-${execution.searchAttributes?.RfBpmnProcessId?.[0] ?? 'none'}`;
    const n = (counts.get(label) ?? 0) + 1;
    counts.set(label, n);
    const history = await client.workflow.getHandle(execution.workflowId, execution.runId).fetchHistory();
    // Failure stack traces carry checkout paths; replay ignores them, so they are made relative to the repository.
    const json = historyToJSON(history).split(REPOSITORY_ROOT).join('<repository>');
    writeFileSync(resolve(HISTORIES_DIR, `${label}-${String(n).padStart(2, '0')}.json`), `${json}\n`);
  }
  return executions.length;
}
