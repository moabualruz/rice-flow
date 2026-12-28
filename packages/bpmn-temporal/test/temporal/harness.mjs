// A real Temporal server started by @temporalio/testing (the Temporal CLI dev server, or the time-skipping test server
// for case-clock runs), one worker running the test bundle over the real token engine, and in-memory fakes of the
// runtime services activities (plan unit U12). Fails closed: no server, no pass.
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CompleteAsyncError, Context } from '@temporalio/activity';
import { defineSearchAttributeKey, SearchAttributeType } from '@temporalio/common';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { DefaultLogger, Runtime, Worker } from '@temporalio/worker';
import { processInstanceStartOptions, SEARCH_ATTRIBUTES } from '../../dist/index.js';

const here = dirname(fileURLToPath(import.meta.url));
export const workflowsPath = resolve(here, '../fixtures/workflows.ts');
export const TASK_QUEUE = 'rice-flow-bpmn-test';
export const IDENTITY = 'rice-flow-bpmn-test';
const TRANSITIONS = new Set(['activated', 'completed', 'terminated', 'compensated', 'errorThrown', 'escalated']);

export class FakeRuntime {
  definitions = new Map();
  definitionOptions = new Map();
  latest = new Map();
  /** processInstanceKey -> every projection batch, in arrival order. */
  projections = new Map();
  seenSequences = new Map();
  jobs = new Map();
  tokens = new Map();
  broadcasts = [];
  /** Messages published before a subscription opened: `{ name, correlationKey, messageKey, variables }`. */
  buffered = [];
  /** With `manualDecisions`, decisions wait for `completeDecision` (the corpus answers them as inputs). */
  manualDecisions = false;
  decisions = new Map();
  /** Children by the parent's childKey: { parentDefinitionKey, processInstanceKey }. */
  children = new Map();
  nextKey = 2_251_799_813_685_249n;
  client;
  /** Time-skipping TestService when running on the Java test server: async activities hold a lock until answered. */
  testService;

  deploy(ir, { options } = {}) {
    const definitionKey = this.allocate(1).start;
    this.definitions.set(definitionKey, ir);
    if (options) this.definitionOptions.set(definitionKey, options);
    this.latest.set(ir.bpmnProcessId, definitionKey);
    return { definitionKey, irSha256: ir.sha256 };
  }

  allocate(count) {
    const start = this.nextKey;
    this.nextKey += BigInt(count);
    return { start: start.toString(), end: this.nextKey.toString() };
  }

  records(processInstanceKey) {
    return (this.projections.get(processInstanceKey) ?? []).flatMap((batch) => batch.records);
  }

  /** Element transitions as `<elementId>:<transition>`, in record order. */
  trace(processInstanceKey) {
    return this.records(processInstanceKey)
      .filter((r) => r.valueType === 'elementInstance' && TRANSITIONS.has(r.intent))
      .map((r) => `${r.elementId}:${r.intent}`);
  }

  /** The newest record key of a value type for an element, e.g. a user task or incident to answer. */
  keyOf(processInstanceKey, valueType, elementId, intent = 'created') {
    return this.records(processInstanceKey)
      .filter((r) => r.valueType === valueType && r.elementId === elementId && r.intent === intent)
      .at(-1)?.key;
  }

  childrenOf(parentDefinitionKey) {
    return [...this.children.values()].filter((c) => c.parentDefinitionKey === parentDefinitionKey).map((c) => c.processInstanceKey);
  }

  openJobs(processInstanceKey, elementId) {
    return [...this.jobs.values()].filter((job) => job.open && job.processInstanceKey === processInstanceKey && (!elementId || job.job.elementId === elementId));
  }

  async completeDecision(requestId, result) {
    await this.testService?.lockTimeSkipping({});
    await this.client.activity.complete(this.decisions.get(requestId), { decisionEvaluationKey: requestId, output: result?.value ?? null });
  }

  async completeJob(jobKey, outcome) {
    const job = this.jobs.get(jobKey);
    job.open = false;
    await this.testService?.lockTimeSkipping({});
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
        // Polling the activity incremented the test server's time-skipping lock; CompleteAsync leaves it open without
        // responding, so release that lock while the external worker holds the job and restore it on completion.
        await this.testService?.unlockTimeSkipping({});
        throw new CompleteAsyncError();
      },
      'rf.decision': async ({ decisionId, requestId }) => {
        if (!this.manualDecisions) return { decisionEvaluationKey: requestId, output: { decided: decisionId } };
        this.decisions.set(requestId, Context.current().info.taskToken);
        await this.testService?.unlockTimeSkipping({});
        throw new CompleteAsyncError();
      },
      'rf.project': async (batch) => {
        const key = batch.records[0]?.processInstanceKey ?? batch.opened?.[0]?.processInstanceKey;
        let applied = 0;
        let skipped = 0;
        if (key) {
          let seen = this.seenSequences.get(key);
          if (!seen) {
            seen = new Set();
            this.seenSequences.set(key, seen);
          }
          const fresh = [];
          for (const record of batch.records) {
            if (seen.has(record.sequence)) skipped++;
            else {
              seen.add(record.sequence);
              fresh.push(record);
              applied++;
            }
          }
          if (fresh.length > 0 || (batch.opened?.length ?? 0) > 0 || (batch.closed?.length ?? 0) > 0) {
            this.projections.set(key, [...(this.projections.get(key) ?? []), { ...batch, records: fresh }]);
          }
        }
        const drained = (batch.opened ?? []).flatMap((sub) => {
          const buffered = this.buffered.findIndex((m) => m.name === sub.name && (m.correlationKey ?? null) === (sub.correlationKey ?? null));
          return buffered < 0 ? [] : [{ subscriptionId: sub.id, message: this.buffered.splice(buffered, 1)[0] }];
        });
        return { applied, skipped, drained };
      },
      'rf.prepareChild': async ({ parentDefinitionKey, child }) => {
        const definitionKey = this.latest.get(child.bpmnProcessId);
        if (!definitionKey) throw new Error(`no definition deployed for ${child.bpmnProcessId}`);
        const prior = this.children.get(child.childKey);
        const keyBlock = prior?.keyBlock ?? this.allocate(10_000);
        this.children.set(child.childKey, { parentDefinitionKey, processInstanceKey: keyBlock.start, keyBlock });
        const ir = this.definitions.get(definitionKey);
        const opts = this.definitionOptions.get(definitionKey);
        return { definitionKey, irSha256: ir.sha256, bpmnProcessId: ir.bpmnProcessId, processDefinitionVersion: 1, keyBlock, ...(opts ? { options: opts } : {}) };
      },
      'rf.allocateInstance': async () => {
        const keyBlock = this.allocate(10_000);
        return { processInstanceKey: keyBlock.start, keyBlock, processDefinitionVersion: 1 };
      },
      'rf.allocateKeys': async ({ count }) => this.allocate(count),
      'rf.broadcastSignal': async (input) => {
        this.broadcasts.push(input);
      },
      'rf.publishMessage': async (input) => {
        this.broadcasts.push(input);
      },
      tick: async () => ({ ticked: true }),
    };
  }
}

/** `timeSkipping`: the time-skipping test server, where workflow time jumps to the next timer when nothing runs. */
export async function startHarness({ timeSkipping = false } = {}) {
  Runtime.install({ logger: new DefaultLogger('WARN') });
  const env = timeSkipping
    ? await TestWorkflowEnvironment.createTimeSkipping({ client: { identity: IDENTITY } })
    : await TestWorkflowEnvironment.createLocal({
        server: { searchAttributes: SEARCH_ATTRIBUTES.map((name) => defineSearchAttributeKey(name, SearchAttributeType.KEYWORD)) },
        client: { identity: IDENTITY },
      });
  const runtime = new FakeRuntime();
  runtime.client = env.client;
  if (timeSkipping) runtime.testService = env.connection.testService;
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
    /** Deploy `ir` (or reuse `deployed`), allocate a key block and start the instance. */
    async start(ir, variables = {}, { deployed, startEvent, startInstructions, options: engineOptions, clock, keys = 10_000, searchAttributes = !timeSkipping } = {}) {
      const { definitionKey, irSha256 } = deployed ?? runtime.deploy(ir, { options: engineOptions });
      const keyBlock = runtime.allocate(keys);
      const input = {
        definitionKey,
        irSha256,
        processDefinitionVersion: 1,
        variables,
        keyBlock,
        ...(startEvent ? { startEvent } : {}),
        ...(startInstructions?.length ? { startInstructions } : {}),
        ...(engineOptions ? { options: engineOptions } : {}),
        ...(clock ? { clock } : {}),
        ...(searchAttributes ? {} : { searchAttributes: false }),
      };
      const { workflowType, ...options } = processInstanceStartOptions(input, { taskQueue: TASK_QUEUE, bpmnProcessId: ir.bpmnProcessId, searchAttributes });
      const handle = await env.client.workflow.start(workflowType, options);
      return { handle, processInstanceKey: keyBlock.start, definitionKey };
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
 * With RF_RECORD_HISTORIES=1, append the history of every closed execution in the namespace to `test/histories` (or
 * `dir`), the append-only replay corpus `npm test` replays on every change (ADR 0001 section 9, G7). Existing histories
 * are never deleted or overwritten: new files take the next unused ordinal (optionally prefixed with RF_HISTORY_RELEASE).
 */
export async function recordHistories(client, { dir = HISTORIES_DIR, prefix = process.env.RF_HISTORY_RELEASE ?? '', force = false } = {}) {
  if (!force && process.env.RF_RECORD_HISTORIES !== '1') return 0;
  const { existsSync, mkdirSync, readdirSync, writeFileSync } = await import('node:fs');
  const { historyToJSON } = await import('@temporalio/common/lib/proto-utils.js');
  const executions = [];
  for await (const execution of client.workflow.list({ query: 'ExecutionStatus != "Running"' })) executions.push(execution);
  executions.sort((a, b) => a.startTime - b.startTime || a.workflowId.localeCompare(b.workflowId));
  mkdirSync(dir, { recursive: true });
  const counts = new Map();
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      const m = /^(.*)-([0-9]+)\.json$/.exec(name);
      if (!m) continue;
      const n = Number.parseInt(m[2], 10);
      if (n > (counts.get(m[1]) ?? 0)) counts.set(m[1], n);
    }
  }
  const tag = prefix ? `${prefix}-` : '';
  for (const execution of executions) {
    const label = `${tag}${execution.type}-${execution.searchAttributes?.RfBpmnProcessId?.[0] ?? 'none'}`;
    const n = (counts.get(label) ?? 0) + 1;
    counts.set(label, n);
    const history = await client.workflow.getHandle(execution.workflowId, execution.runId).fetchHistory();
    // Failure stack traces carry checkout paths; replay ignores them, so they are made relative to the repository.
    const json = historyToJSON(history).split(REPOSITORY_ROOT).join('<repository>');
    writeFileSync(resolve(dir, `${label}-${String(n).padStart(2, '0')}.json`), `${json}\n`);
  }
  return executions.length;
}
