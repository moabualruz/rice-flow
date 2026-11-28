// Evaluation worker. Every evaluation for every engine identity runs here, inside a worker_threads
// isolate started with resourceLimits; the pool terminates it at the hard deadline. Releases are cached
// per worker by release key (bounded; an evicted key is reported so the pool resends it). Engine modules
// are loaded once per worker for the pool's fixed, explicitly named identity.
import { parentPort, workerData } from 'node:worker_threads';
import type { BoundedRelease, EvaluatorIdentity, TableCore } from '../types.js';
import type { WorkerData, WorkerRequest, WorkerResponse } from './protocol.js';

const data = workerData as WorkerData;
const port = parentPort;
if (port === null) throw new Error('evaluation worker started without a parent port');
if (data.engine !== 'owned' && data.engine !== 'floken-guarded' && data.engine !== 'floken-raw') throw new Error('unknown evaluator engine');

const identity: EvaluatorIdentity = data.identity;
const { evaluateRelease, OWNED_CORE } = await import('../evaluate.js');
let core: TableCore = OWNED_CORE;
let raw: typeof import('../engines/floken.js')['rawDecide'] | undefined;
if (data.engine !== 'owned') {
  const floken = await import('../engines/floken.js');
  core = floken.FLOKEN_GUARDED_CORE;
  raw = floken.rawDecide;
}

const releases = new Map<string, BoundedRelease>();

/** Test-only resource probes, enabled only when the pool was started with testHooks. */
function probe(kind: string): never {
  if (kind === 'spin')
    for (;;) {
      /* never yields */
    }
  if (kind === 'heap') {
    const hold: unknown[] = [];
    for (;;) hold.push(new Array(1e6).fill(hold.length));
  }
  if (kind === 'stack') {
    const down = (n: number): number => down(n + 1) + 1;
    down(0);
  }
  throw new Error('unknown probe');
}

port.on('message', (message: WorkerRequest) => {
  const started = performance.now();
  let response: WorkerResponse;
  try {
    if (message.type === 'evaluate') {
      if (message.release !== undefined) {
        releases.delete(message.key);
        releases.set(message.key, message.release);
        if (releases.size > data.maxCachedReleases) releases.delete(releases.keys().next().value as string);
      }
      const release = releases.get(message.key);
      if (release === undefined) {
        response = { type: 'failure', id: message.id, code: 'worker.release-missing', message: 'Release is not cached in this worker' };
      } else if (data.engine === 'floken-raw') {
        throw new Error('raw engine evaluates original XML only');
      } else {
        const result = evaluateRelease({ release, decision: message.decision, facts: message.facts }, core, identity);
        response = { type: 'result', id: message.id, result, evaluationMs: performance.now() - started };
      }
    } else if (message.type === 'probe') {
      if (!data.testHooks) throw new Error('probes are disabled');
      probe(message.kind);
    } else {
      if (raw === undefined) throw new Error('raw evaluation is available only to the floken-raw identity');
      response = { type: 'raw', id: message.id, outcome: raw(message.xml, message.decision, message.inputs), evaluationMs: performance.now() - started };
    }
  } catch (error) {
    response = { type: 'failure', id: message.id, code: 'worker.exception', message: error instanceof Error ? `${error.name}: ${error.message.slice(0, 200)}` : 'thrown' };
  }
  port.postMessage(response);
});

port.postMessage({
  type: 'ready',
  engine: data.engine,
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  heapLimitMiB: Math.round((await import('node:v8')).getHeapStatistics().heap_size_limit / 1048576),
} satisfies WorkerResponse);
