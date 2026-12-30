// Killable evaluation boundary. A warm pool of worker_threads isolates with V8 resourceLimits from
// the profile heap bound. decision.evaluation.maxTimeMs is checked against the evaluation time the
// worker measures itself (its message handler: release cache install and evaluation; transfer and
// release deserialization happen before it), so caller-thread stalls and cold release transfer cannot
// fail an evaluation that met its bound. The caller thread keeps a generous wall-clock safety kill per
// request after which the worker is terminated (a synchronous evaluator cannot be interrupted any other
// way) and replaced; an answer that already arrived is always taken before that kill. Facts are
// sanitized on the caller thread before cloning. Every failure maps to an error outcome: the boundary
// never returns a permit it did not compute, and never falls back to another engine. The caller-side
// admission boundary, release validation and worker implementation all belong to the identity digest.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { isActivatableEvaluator } from '@moabualruz/rice-flow-model';
import type { RawInput, RawOutcome } from '../engines/floken.js';
import { sanitizeFacts } from '../facts.js';
import { ADAPTER_BOUNDS, BOUNDS, FLOKEN_EVALUATOR, OWNED_EVALUATOR, PROFILE } from '../profile.js';
import type { BoundedRelease, DecisionResult, Diagnostic, EvaluatorIdentity } from '../types.js';
import { ENGINE_KINDS, type EngineKind, type WorkerData, type WorkerRequest, type WorkerResponse } from './protocol.js';

/**
 * Default margin for release transfer/IPC and caller-thread scheduling beyond the evaluation bound.
 * Queue wait is excluded before posting. Release cache installation and evaluation remain subject to
 * the worker-measured bound; this safety kill can never make an over-bound result admissible.
 */
export const DEFAULT_SAFETY_MARGIN_MS = 3000;

export interface PoolOptions {
  readonly engine: EngineKind;
  /**
   * Explicit purpose. 'activation' requires the profile's activatable identity; 'evidence' (conformance,
   * differential and raw candidate runs) admits the other identities and never serves active releases.
   */
  readonly purpose: 'activation' | 'evidence';
  /** Concurrent workers (default 2). */
  readonly size?: number;
  /**
   * Evaluation bound (default decision.evaluation.maxTimeMs), checked against the evaluation time the
   * worker reports. For raw and probe evidence runs it stays a caller-thread kill deadline.
   */
  readonly deadlineMs?: number;
  /**
   * Caller-thread wall-clock safety kill per evaluation, from posting to answer (default deadlineMs +
   * DEFAULT_SAFETY_MARGIN_MS). Bounds a worker that never answers.
   */
  readonly hardKillMs?: number;
  /** Old-generation heap limit per worker (default decision.evaluation.maxHeapMiB). */
  readonly heapMiB?: number;
  /** Worker stack limit; bounds deep recursion inside third-party parsers. */
  readonly stackMiB?: number;
  /** Test hook: alternative worker entry (hostile fixtures). Production callers never set it. */
  readonly workerUrl?: URL;
  /** Worker startup bound (module loading is excluded from the evaluation deadline). */
  readonly startupTimeoutMs?: number;
  /** Test-only: enables resource probes inside the real evaluation worker. Production callers never set it. */
  readonly testHooks?: boolean;
}

export interface PoolStats {
  readonly live: number;
  readonly started: number;
  readonly terminated: number;
  /** Safety kills of a worker that did not answer in time (raw and probe deadlines included). */
  readonly timeouts: number;
  /** Answers whose worker-measured evaluation time exceeded the evaluation bound (error outcome; worker kept). */
  readonly overruns: number;
  readonly crashes: number;
  /** Requests resent because a worker had evicted their release (expected 0: the pool mirrors eviction). */
  readonly releaseResends: number;
  /** Measurements of live, ready workers in slot order. Counters include past workers. */
  readonly startupMs: ReadonlyArray<number>;
  readonly timeZones: ReadonlyArray<string>;
  readonly heapLimitMiB: ReadonlyArray<number>;
}

type Pending =
  | {
      kind: 'evaluate';
      request: WorkerRequest & { type: 'evaluate' };
      key: string;
      release: BoundedRelease;
      resolve: (r: DecisionResult) => void;
      startedAt?: number;
      resent?: boolean;
    }
  | {
      kind: 'raw';
      request: WorkerRequest & { type: 'raw' | 'probe' };
      deadlineMs: number;
      resolve: (r: RawOutcome & { readonly observedMs: number; readonly killed?: string }) => void;
      startedAt?: number;
    };

interface Slot {
  worker: Worker;
  ready: { startupMs: number; timeZone: string; heapLimitMiB: number } | null;
  current: Pending | null;
  timer: { kind: 'deadline'; handle: NodeJS.Timeout } | { kind: 'grace'; handle: NodeJS.Immediate } | null;
  loaded: Set<string>;
  dead: boolean;
}

/** Cancels a slot's pending safety kill, whether still on its deadline timer or on its final grace turn. */
function clearTimer(slot: Slot): void {
  const timer = slot.timer;
  slot.timer = null;
  if (timer?.kind === 'deadline') clearTimeout(timer.handle);
  else if (timer?.kind === 'grace') clearImmediate(timer.handle);
}

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

/** Directory holding the workspace packages (<checkout>/packages; this engine is packages/decision-engine). */
const workspacePackages = dirname(dirname(root));

/** Location-independent label of an implementation file, so the identity digest does not depend on where the checkout or image
 * lives (for example /Users/me/checkout on a host and /app in a container). A dependency file keeps its path below its last
 * node_modules/ segment; a workspace file is labelled by its path from the workspace packages directory ('packages/<name>/...').
 * A file outside both keeps its full path, which fails closed against a pinned digest rather than hiding a different layout. */
function fileLabel(file: string): string {
  if (/node_modules\//.test(file)) return file.replace(/^.*node_modules\//, '');
  const inside = relative(workspacePackages, file);
  if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return file;
  return `packages/${inside.split(sep).join('/')}`;
}

function digest(files: ReadonlyArray<string>): string {
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(`${fileLabel(file)}\0`);
    hash.update(readFileSync(file));
  }
  return hash.digest('hex');
}

/** Exact evaluator identity: id, version, engine and a digest of every implementation file loaded. */
function modelFiles(): string[] {
  const entry = fileURLToPath(import.meta.resolve('@moabualruz/rice-flow-model'));
  const dist = dirname(entry);
  const pkg = dirname(dist);
  const list = (dir: string) =>
    readdirSync(dir)
      .filter((f) => f.endsWith('.js'))
      .sort()
      .map((f) => join(dir, f));
  return [entry, ...list(join(dist, 'model')), ...list(join(dist, 'shared')), ...list(join(pkg, 'generated'))];
}

/** Owned evaluation and admission implementation, including caller-side resource/result fences. */
export function implementationFiles(engine: EngineKind): string[] {
  if (!ENGINE_KINDS.includes(engine)) throw new TypeError(`Unknown evaluator engine ${String(engine)}`);
  // A worker-only digest would admit changed timeout or release/result policy under an old acceptance.
  const owned = [
    ...[
      'index.js',
      'evaluator.js',
      'release.js',
      'canonical.js',
      'dmn-import.js',
      'dmn-export.js',
      'feel.js',
      'evaluate.js',
      'values.js',
      'facts.js',
      'profile.js',
      'types.js',
      'boundary/pool.js',
      'boundary/worker.js',
      'boundary/protocol.js',
    ].map((f) => join(root, f)),
    ...modelFiles(),
  ];
  if (engine === 'owned') return owned;
  const flokenFiles = ['@floken-io/dmn', '@floken-io/feel', '@floken-io/feel/temporal', '@floken-io/feel/unary-tests'].map((specifier) =>
    fileURLToPath(import.meta.resolve(specifier)),
  );
  return [...owned, join(root, 'engines/floken.js'), ...flokenFiles];
}

export function evaluatorIdentity(engine: EngineKind): EvaluatorIdentity {
  const files = implementationFiles(engine);
  if (engine === 'owned') return { ...OWNED_EVALUATOR, implementationDigest: digest(files) };
  return { ...FLOKEN_EVALUATOR, kind: engine === 'floken-raw' ? 'floken-raw' : FLOKEN_EVALUATOR.kind, implementationDigest: digest(files) };
}

export class EvaluatorPool {
  readonly identity: EvaluatorIdentity;
  private readonly slots: Slot[] = [];
  private readonly queue: Pending[] = [];
  private nextId = 1;
  private closed = false;
  private counters = { started: 0, terminated: 0, timeouts: 0, overruns: 0, crashes: 0, releaseResends: 0 };
  private readonly deadlineMs: number;
  private readonly hardKillMs: number;

  private constructor(private readonly options: PoolOptions) {
    if (!ENGINE_KINDS.includes(options.engine)) throw new TypeError(`Unknown evaluator engine ${String(options.engine)}`);
    if (options.purpose !== 'activation' && options.purpose !== 'evidence') throw new TypeError('An explicit pool purpose (activation or evidence) is required');
    this.identity = evaluatorIdentity(options.engine);
    if (options.purpose === 'activation' && !isActivatableEvaluator(this.identity))
      throw new TypeError(`Evaluator ${this.identity.id} ${this.identity.kind} is not activatable; start it with purpose evidence`);
    this.deadlineMs = options.deadlineMs ?? BOUNDS.maxTimeMs;
    this.hardKillMs = options.hardKillMs ?? this.deadlineMs + DEFAULT_SAFETY_MARGIN_MS;
    for (const [name, value] of [
      ['deadlineMs', this.deadlineMs],
      ['hardKillMs', this.hardKillMs],
    ] as const) {
      if (!Number.isFinite(value) || value <= 0) throw new TypeError(`${name} must be a positive finite number`);
    }
  }

  static async start(options: PoolOptions): Promise<EvaluatorPool> {
    const pool = new EvaluatorPool(options);
    const size = Math.max(1, options.size ?? 2);
    try {
      await Promise.all(Array.from({ length: size }, () => pool.spawn()));
    } catch (error) {
      await pool.close();
      throw error;
    }
    return pool;
  }

  private spawn(): Promise<void> {
    const data: WorkerData = {
      engine: this.options.engine,
      identity: this.identity,
      maxCachedReleases: ADAPTER_BOUNDS.maxCachedReleases,
      testHooks: this.options.testHooks === true,
    };
    const began = performance.now();
    const worker = new Worker(this.options.workerUrl ?? new URL('./worker.js', import.meta.url), {
      workerData: data,
      // Inherit no host flags (preload --import hooks, --input-type, --eval): the isolate runs only its module.
      execArgv: [],
      resourceLimits: {
        maxOldGenerationSizeMb: this.options.heapMiB ?? BOUNDS.maxHeapMiB,
        maxYoungGenerationSizeMb: 16,
        stackSizeMb: this.options.stackMiB ?? 4,
      },
      stdout: false,
      stderr: false,
    });
    this.counters.started++;
    const slot: Slot = { worker, ready: null, current: null, timer: null, loaded: new Set(), dead: false };
    this.slots.push(slot);
    return new Promise<void>((resolve, reject) => {
      const startup = setTimeout(() => {
        // Not only a kill: what already waits for this worker needs an answer when it was the last one.
        this.fail(slot, 'resource.startup', 'Evaluation worker did not start in time');
        reject(new Error('Evaluation worker did not start in time'));
      }, this.options.startupTimeoutMs ?? 10000);
      worker.on('message', (message: WorkerResponse) => {
        if (message.type === 'ready') {
          clearTimeout(startup);
          slot.ready = { startupMs: performance.now() - began, timeZone: message.timeZone, heapLimitMiB: message.heapLimitMiB };
          resolve();
          this.pump();
          return;
        }
        this.complete(slot, message);
      });
      worker.on('error', (error: Error & { code?: string }) => {
        clearTimeout(startup);
        this.counters.crashes++;
        const code = error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'resource.memory' : 'worker.crashed';
        this.fail(slot, code, `Evaluation worker failed: ${error.code ?? error.name}`);
        if (!slot.ready) reject(error);
      });
      worker.on('exit', () => {
        clearTimeout(startup);
        if (!slot.dead) this.fail(slot, 'worker.exited', 'Evaluation worker exited unexpectedly');
        if (!slot.ready) reject(new Error('Evaluation worker exited before it was ready'));
      });
    });
  }

  private kill(slot: Slot, code: string): void {
    if (slot.dead) return;
    slot.dead = true;
    clearTimer(slot);
    this.counters.terminated++;
    void slot.worker.terminate();
    this.slots.splice(this.slots.indexOf(slot), 1);
    void code;
  }

  private fail(slot: Slot, code: string, message: string): void {
    const pending = slot.current;
    slot.current = null;
    this.kill(slot, code);
    if (pending !== null) this.settleFailure(pending, code, message);
    if (this.slots.length === 0 && !slot.ready) {
      for (const queued of this.queue.splice(0)) this.settleFailure(queued, 'boundary.unavailable', 'No evaluation worker could be started');
    }
    // Replace only a worker that had started; a worker that never started is a startup failure and is
    // reported to the starter instead of being respawned in a loop.
    if (!this.closed && slot.ready) void this.spawn().catch(() => undefined);
  }

  private settleFailure(pending: Pending, code: string, message: string): void {
    const observedMs = pending.startedAt === undefined ? 0 : performance.now() - pending.startedAt;
    if (pending.kind === 'raw') pending.resolve({ ok: false, errorCode: code, diagnostics: [], observedMs, killed: code });
    else pending.resolve(this.errorResult(pending.request.decision, [{ code, severity: 'error', message, detail: { observedMs: Math.round(observedMs) } }]));
  }

  private errorResult(decision: string, diagnostics: ReadonlyArray<Diagnostic>): DecisionResult {
    return { decisionId: decision, outcome: 'error', status: 'error', value: null, trace: [], diagnostics, evaluator: this.identity, profile: PROFILE };
  }

  private complete(slot: Slot, message: WorkerResponse): void {
    const pending = slot.current;
    if (pending === null || message.type === 'ready' || message.id !== pending.request.id) return;
    clearTimer(slot);
    slot.current = null;
    const observedMs = pending.startedAt === undefined ? 0 : performance.now() - pending.startedAt;
    if (message.type === 'failure' && message.code === 'worker.release-missing' && pending.kind === 'evaluate' && pending.resent !== true) {
      slot.loaded.delete(pending.key);
      this.counters.releaseResends++;
      pending.resent = true;
      delete pending.startedAt;
      this.queue.unshift(pending);
    } else if (message.type === 'failure') {
      this.settleFailure(pending, message.code, message.message);
    } else if (pending.kind === 'raw' && message.type === 'raw') {
      pending.resolve({ ...message.outcome, observedMs });
    } else if (pending.kind === 'evaluate' && message.type === 'result') {
      const bytes = Buffer.byteLength(JSON.stringify(message.result), 'utf8');
      const evaluationMs = typeof message.evaluationMs === 'number' && Number.isFinite(message.evaluationMs) ? message.evaluationMs : Number.POSITIVE_INFINITY;
      if (evaluationMs > this.deadlineMs) {
        // The worker measured its own evaluation over the bound: the computed value is discarded, never served.
        this.counters.overruns++;
        pending.resolve(
          this.errorResult(pending.request.decision, [
            {
              code: 'resource.timeout',
              severity: 'error',
              message: `Evaluation exceeded decision.evaluation.maxTimeMs (${this.deadlineMs} ms) inside the worker`,
              detail: { evaluationMs: Math.round(evaluationMs), observedMs: Math.round(observedMs) },
            },
          ]),
        );
      } else {
        pending.resolve(
          bytes > BOUNDS.maxResultBytes
            ? this.errorResult(pending.request.decision, [{ code: 'resource.result-size', severity: 'error', message: `Decision result exceeds ${BOUNDS.maxResultBytes} bytes` }])
            : message.result,
        );
      }
    }
    this.pump();
  }

  private pump(): void {
    for (const slot of this.slots) {
      // A failed transfer leaves the same worker free to take the next request.
      while (slot.ready && !slot.dead && slot.current === null) {
        const pending = this.queue.shift();
        if (pending === undefined) return;
        this.dispatch(slot, pending);
      }
    }
  }

  private dispatch(slot: Slot, pending: Pending): void {
    let request: WorkerRequest = pending.request;
    // The pool mirrors each worker's bounded release cache (same insertion-order eviction), so it attaches the
    // release whenever that worker no longer holds it; a resent request always carries its release, whichever
    // worker takes it.
    if (pending.kind === 'evaluate' && (pending.resent === true || !slot.loaded.has(pending.key))) {
      request = { ...pending.request, release: pending.release };
      slot.loaded.delete(pending.key);
      slot.loaded.add(pending.key);
      if (slot.loaded.size > ADAPTER_BOUNDS.maxCachedReleases) slot.loaded.delete(slot.loaded.values().next().value as string);
    }
    slot.current = pending;
    // Kill semantics: the evaluation bound is enforced on the worker's own measurement (complete). This
    // caller-thread clock is the safety kill for a worker that never answers: it starts when the request
    // is posted to an idle, started worker (queue wait and worker startup are excluded) and runs for
    // hardKillMs (raw and probe evidence runs keep their own deadline). On expiry the kill waits one
    // event-loop turn: the timers phase can run before the poll phase delivers an answer that arrived
    // while this thread was stalled, and that answer must win. Otherwise the worker is terminated (a
    // synchronous evaluator cannot be interrupted otherwise), the request settles as an error outcome
    // and a replacement worker is started.
    pending.startedAt = performance.now();
    const deadline = pending.kind === 'raw' ? pending.deadlineMs : this.hardKillMs;
    slot.timer = {
      kind: 'deadline',
      handle: setTimeout(() => {
        slot.timer = {
          kind: 'grace',
          handle: setImmediate(() => {
            slot.timer = null;
            if (slot.dead || slot.current !== pending) return;
            this.counters.timeouts++;
            this.fail(slot, 'resource.timeout', `Evaluation exceeded the hard deadline of ${deadline} ms; the worker was terminated`);
          }),
        };
      }, deadline),
    };
    try {
      slot.worker.postMessage(request);
    } catch {
      clearTimer(slot);
      slot.current = null;
      this.settleFailure(pending, 'boundary.clone', 'Request could not be transferred to the evaluation worker');
    }
  }

  /** Evaluates a decision of a validated release. Never throws; failures are error outcomes. */
  evaluate(release: BoundedRelease, key: string, decision: string, facts: unknown): Promise<DecisionResult> {
    if (this.closed) return Promise.resolve(this.errorResult(decision, [{ code: 'boundary.closed', severity: 'error', message: 'Evaluator pool is closed' }]));
    if (this.slots.length === 0) {
      void this.spawn().catch(() => undefined);
      return Promise.resolve(
        this.errorResult(decision, [{ code: 'boundary.unavailable', severity: 'error', message: 'No evaluation worker is running; a replacement was requested' }]),
      );
    }
    const sanitized = sanitizeFacts(facts);
    if (!sanitized.ok) return Promise.resolve(this.errorResult(decision, sanitized.diagnostics));
    if (this.queue.length >= ADAPTER_BOUNDS.maxQueued)
      return Promise.resolve(this.errorResult(decision, [{ code: 'resource.queue-full', severity: 'error', message: 'Evaluation queue is full' }]));
    return new Promise((resolve) => {
      this.queue.push({ kind: 'evaluate', request: { type: 'evaluate', id: this.nextId++, key, decision, facts: sanitized.facts }, key, release, resolve });
      this.pump();
    });
  }

  /** Unguarded engine on original XML (floken-raw identity only), for conformance receipts. */
  raw(
    xml: string,
    decision: string,
    inputs: ReadonlyArray<readonly [string, RawInput]> | { readonly facts: Record<string, unknown> },
    deadlineMs = this.deadlineMs,
  ): Promise<RawOutcome & { readonly observedMs: number; readonly killed?: string }> {
    if (this.closed) return Promise.resolve({ ok: false, errorCode: 'boundary.closed', diagnostics: [], observedMs: 0 });
    return new Promise((resolve) => {
      this.queue.push({ kind: 'raw', request: { type: 'raw', id: this.nextId++, xml, decision, inputs }, deadlineMs, resolve });
      this.pump();
    });
  }

  /** Test-only resource probe inside the real evaluation worker (requires testHooks). */
  probe(kind: 'spin' | 'heap' | 'stack', deadlineMs = this.deadlineMs): Promise<RawOutcome & { readonly observedMs: number; readonly killed?: string }> {
    return new Promise((resolve) => {
      this.queue.push({ kind: 'raw', request: { type: 'probe', id: this.nextId++, kind }, deadlineMs, resolve });
      this.pump();
    });
  }

  stats(): PoolStats {
    const ready = this.slots.flatMap((slot) => (slot.dead || !slot.ready ? [] : [slot.ready]));
    return {
      live: this.slots.length,
      ...this.counters,
      startupMs: ready.map((worker) => worker.startupMs),
      timeZones: ready.map((worker) => worker.timeZone),
      heapLimitMiB: ready.map((worker) => worker.heapLimitMiB),
    };
  }

  /** Terminates every worker; queued and running requests settle as errors. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.queue.splice(0)) this.settleFailure(pending, 'boundary.closed', 'Evaluator pool closed');
    const slots = [...this.slots];
    await Promise.all(
      slots.map(async (slot) => {
        const pending = slot.current;
        slot.current = null;
        slot.dead = true;
        clearTimer(slot);
        this.counters.terminated++;
        await slot.worker.terminate();
        if (pending !== null) this.settleFailure(pending, 'boundary.closed', 'Evaluator pool closed');
      }),
    );
    this.slots.length = 0;
  }
}
