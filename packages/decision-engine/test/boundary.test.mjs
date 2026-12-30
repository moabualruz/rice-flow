// Killable worker boundary (resource isolation, PR17 acceptance criterion 3). Hard deadlines, heap and
// stack limits, crash recovery and process-wide state isolation, for fixture workers and for the real
// third-party closure on its own hostile inputs.

import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  BOUNDS,
  createDecisionEvaluator,
  DEFAULT_SAFETY_MARGIN_MS,
  EvaluatorPool,
  FLOKEN_EVALUATOR,
  implementationFiles,
  importDmnXml,
  localDateAt,
  OWNED_EVALUATOR,
} from '../dist/index.js';
import { input, lit, model, table } from './tck/fixtures.mjs';

const fixture = new URL('./fixtures/hostile-worker.mjs', import.meta.url);
const release = importDmnXml(`<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="https://www.omg.org/spec/DMN/20230324/MODEL/" id="b" name="b" namespace="https://rice-flow.invalid/b">
<inputData id="i_x" name="x"><variable name="x" typeRef="number"/></inputData>
<decision id="d" name="D"><variable name="D" typeRef="string"/><informationRequirement><requiredInput href="#i_x"/></informationRequirement>
<decisionTable id="t"><input id="c"><inputExpression typeRef="number"><text>x</text></inputExpression></input><output id="o" name="D" typeRef="string"/>
<rule id="r"><inputEntry><text>-</text></inputEntry><outputEntry><text>"ok"</text></outputEntry></rule></decisionTable></decision></definitions>`).release;

const oneOut = (entry, out) => `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="https://www.omg.org/spec/DMN/20230324/MODEL/" id="h" name="h" namespace="https://rice-flow.invalid/h">
<inputData id="i_x" name="x"><variable name="x" typeRef="string"/></inputData>
<decision id="d" name="D"><variable name="D"/><informationRequirement><requiredInput href="#i_x"/></informationRequirement>
<decisionTable id="t" hitPolicy="UNIQUE"><input id="c"><inputExpression typeRef="string"><text>x</text></inputExpression></input><output id="o" name="o" typeRef="string"/>
<rule id="r"><inputEntry><text>${entry}</text></inputEntry><outputEntry><text>${out}</text></outputEntry></rule></decisionTable></decision></definitions>`;

test('an idle worker takes the next request after a failed transfer', async () => {
  const pool = await EvaluatorPool.start({ engine: 'owned', purpose: 'activation', size: 1, hardKillMs: 500, workerUrl: fixture });
  let timer;
  try {
    const first = pool.evaluate(release, 'k', 'd', { x: 1 });
    const bad = pool.raw('b', 'D', { facts: { x: () => 1 } });
    const next = pool.evaluate(release, 'k', 'd', { x: 1 });
    assert.equal((await first).outcome, 'permit');
    assert.equal((await bad).errorCode, 'boundary.clone');
    const late = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ outcome: 'pending' }), 1500);
    });
    assert.equal((await Promise.race([next, late])).outcome, 'permit');
    assert.equal(pool.stats().started, 1);
  } finally {
    clearTimeout(timer);
    await pool.close();
  }
});

test('pool measurements follow live workers and counts include replacements', async () => {
  const pool = await EvaluatorPool.start({ engine: 'owned', purpose: 'activation', size: 1, workerUrl: fixture });
  try {
    for (let i = 0; i < 3; i++) {
      assert.equal((await pool.evaluate(release, 'k', 'exit', {})).diagnostics[0].code, 'worker.exited');
      assert.equal((await pool.evaluate(release, 'k', 'd', {})).outcome, 'permit');
    }
    const stats = pool.stats();
    assert.deepEqual([stats.live, stats.started, stats.terminated], [1, 4, 3]);
    assert.deepEqual([stats.startupMs.length, stats.timeZones.length, stats.heapLimitMiB.length], [1, 1, 1]);
  } finally {
    await pool.close();
  }
  const stats = pool.stats();
  assert.deepEqual([stats.live, stats.started, stats.terminated], [0, 4, 4]);
  assert.deepEqual([stats.startupMs, stats.timeZones, stats.heapLimitMiB], [[], [], []]);
});

test('a synchronous infinite loop is terminated at the hard deadline and the pool recovers', async () => {
  const pool = await EvaluatorPool.start({ engine: 'owned', purpose: 'activation', size: 1, deadlineMs: 100, hardKillMs: 300, workerUrl: fixture });
  try {
    const started = performance.now();
    const killed = await pool.evaluate(release, 'k', 'spin', { x: 1 });
    const elapsed = performance.now() - started;
    assert.equal(killed.outcome, 'error');
    assert.equal(killed.diagnostics[0].code, 'resource.timeout');
    // Compare the lower bound at timer-tick precision, not fractional performance-clock precision.
    assert.ok(Math.ceil(elapsed) >= 300 && elapsed < 1500, `terminated after ${elapsed.toFixed(0)} ms`);
    const next = await pool.evaluate(release, 'k', 'fine', { x: 1 });
    assert.equal(next.value, 'fixture');
    assert.deepEqual([pool.stats().timeouts, pool.stats().terminated, pool.stats().live], [1, 1, 1]);
  } finally {
    await pool.close();
  }
});

// Blocks the caller thread from a check-phase callback, so the event loop reaches the timers phase (an expired
// kill timer) before it polls the worker answer that arrived during the stall: the order a real stall can take.
const stall = (ms) =>
  new Promise((resolve) =>
    setImmediate(() => {
      const until = performance.now() + ms;
      while (performance.now() < until) {
        /* caller thread blocked */
      }
      resolve();
    }),
  );

test('a stalled caller thread during a cold release load does not fail an evaluation that met its bound', async () => {
  // Old behavior: the 100 ms clock ran on the caller thread from posting, so this stall killed a worker that had already answered.
  const pool = await EvaluatorPool.start({ engine: 'owned', purpose: 'activation', size: 1, deadlineMs: 100 });
  try {
    const cold = pool.evaluate(release, 'cold', 'D', { x: 1 });
    await stall(400);
    const result = await cold;
    assert.deepEqual([result.status, result.value], ['decided', 'ok'], JSON.stringify(result.diagnostics));
    assert.deepEqual([pool.stats().timeouts, pool.stats().terminated, pool.stats().overruns], [0, 0, 0]);
  } finally {
    await pool.close();
  }
});

test('a caller stall longer than the safety kill still keeps an answer the worker already sent', async () => {
  const pool = await EvaluatorPool.start({ engine: 'owned', purpose: 'activation', size: 1, deadlineMs: 100, hardKillMs: 150 });
  try {
    for (const key of ['cold', 'cold', 'other']) {
      const pending = pool.evaluate(release, key, 'D', { x: 1 });
      await stall(600);
      const result = await pending;
      assert.deepEqual([result.status, result.value], ['decided', 'ok'], JSON.stringify(result.diagnostics));
    }
    assert.deepEqual([pool.stats().timeouts, pool.stats().terminated], [0, 0]);
  } finally {
    await pool.close();
  }
});

test('the evaluation bound is enforced on the time the worker measured, failing closed without a measurement', async () => {
  const pool = await EvaluatorPool.start({ engine: 'owned', purpose: 'activation', size: 1, deadlineMs: 100, workerUrl: fixture });
  try {
    const over = await pool.evaluate(release, 'k', 'overrun', { x: 1 });
    assert.deepEqual(
      [over.outcome, over.status, over.value, over.diagnostics[0].code],
      ['error', 'error', null, 'resource.timeout'],
      'a computed value over the bound is never served',
    );
    assert.equal(over.diagnostics[0].detail.evaluationMs, 250);
    const unmeasured = await pool.evaluate(release, 'k', 'unmeasured', { x: 1 });
    assert.deepEqual([unmeasured.outcome, unmeasured.diagnostics[0].code], ['error', 'resource.timeout']);
    assert.equal((await pool.evaluate(release, 'k', 'fine', { x: 1 })).value, 'fixture');
    assert.deepEqual([pool.stats().overruns, pool.stats().timeouts, pool.stats().terminated, pool.stats().live], [2, 0, 0, 1], 'an overrun keeps the worker');
  } finally {
    await pool.close();
  }
});

test('a worker evaluation exceeding 100 ms wall time cannot use the IPC safety margin to return permit', async () => {
  const pool = await EvaluatorPool.start({ engine: 'owned', purpose: 'activation', size: 1, workerUrl: fixture });
  try {
    assert.equal(BOUNDS.maxTimeMs, 100, 'The approved profile is unchanged');
    const result = await pool.evaluate(release, 'wall-time', 'measured-overrun', { x: 1 });
    assert.deepEqual([result.outcome, result.status, result.value, result.diagnostics[0].code], ['error', 'error', null, 'resource.timeout']);
    assert.ok(result.diagnostics[0].detail.evaluationMs > BOUNDS.maxTimeMs);
    assert.deepEqual(
      [pool.stats().overruns, pool.stats().timeouts, pool.stats().terminated],
      [1, 0, 0],
      'The worker answered within the safety margin, but its over-bound permit was still discarded',
    );
  } finally {
    await pool.close();
  }
});

test('a runaway evaluation inside the real worker is still killed by the caller-thread safety bound', async () => {
  const pool = await EvaluatorPool.start({ engine: 'owned', purpose: 'activation', size: 1, deadlineMs: 100, hardKillMs: 300, testHooks: true });
  try {
    const spin = await pool.probe('spin', 300);
    assert.equal(spin.killed, 'resource.timeout');
    assert.ok(Math.ceil(spin.observedMs) >= 300 && spin.observedMs < 1500, `terminated after ${spin.observedMs.toFixed(0)} ms`);
    assert.equal((await pool.evaluate(release, 'k', 'D', { x: 1 })).value, 'ok');
  } finally {
    await pool.close();
  }
});

test('the default safety kill bounds a never-answering evaluation at maxTimeMs plus the safety margin', async () => {
  const pool = await EvaluatorPool.start({ engine: 'owned', purpose: 'activation', size: 1, workerUrl: fixture });
  try {
    const started = performance.now();
    const killed = await pool.evaluate(release, 'k', 'spin', { x: 1 });
    const elapsed = performance.now() - started;
    const bound = BOUNDS.maxTimeMs + DEFAULT_SAFETY_MARGIN_MS;
    assert.equal(killed.diagnostics[0].code, 'resource.timeout');
    assert.ok(Math.ceil(elapsed) >= bound && elapsed < bound + 2000, `terminated after ${elapsed.toFixed(0)} ms (bound ${bound})`);
    assert.deepEqual([pool.stats().timeouts, pool.stats().terminated], [1, 1]);
  } finally {
    await pool.close();
  }
});

test('heap exhaustion, stack exhaustion, crashes and exits become error outcomes, never permits', async () => {
  const pool = await EvaluatorPool.start({ engine: 'owned', purpose: 'activation', size: 1, deadlineMs: 5000, workerUrl: fixture });
  try {
    const heap = await pool.evaluate(release, 'k', 'heap', { x: 1 });
    assert.equal(heap.outcome, 'error');
    assert.equal(heap.diagnostics[0].code, 'resource.memory');
    for (const kind of ['stack', 'throw', 'exit']) {
      const result = await pool.evaluate(release, 'k', kind, { x: 1 });
      assert.equal(result.outcome, 'error', kind);
      assert.match(result.diagnostics[0].code, /^worker\.(crashed|exited)$/, kind);
    }
    assert.equal((await pool.evaluate(release, 'k', 'fine', { x: 1 })).value, 'fixture');
    assert.ok(pool.stats().crashes >= 2);
  } finally {
    await pool.close();
  }
});

test('worker heap limit follows decision.evaluation.maxHeapMiB', async () => {
  const pool = await EvaluatorPool.start({ engine: 'owned', purpose: 'activation', size: 1 });
  try {
    const [limit] = pool.stats().heapLimitMiB;
    assert.ok(limit >= BOUNDS.maxHeapMiB && limit < BOUNDS.maxHeapMiB + 64, `heap limit ${limit} MiB`);
  } finally {
    await pool.close();
  }
});

test('the installed third-party closure is killed on its own catastrophic inputs (ReDoS, 5M loop, 2M-string join, deep nesting)', async () => {
  // The catastrophic inputs run under the 100 ms bound; the closing `fine` evaluation, which proves the pool recovered,
  // runs on a replacement worker whose cold start and model parse must not race that bound on a loaded host.
  const bound = 100;
  const pool = await EvaluatorPool.start({ engine: 'floken-raw', purpose: 'evidence', size: 1, deadlineMs: 10000 });
  try {
    const redos = await pool.raw(oneOut('matches(?, "(a+)+$")', '"m"'), 'D', { facts: { x: 'aaaaaaaaaaaaaaaaaaaaaaaaaaa!' } }, bound);
    assert.equal(redos.killed, 'resource.timeout');
    assert.ok(redos.observedMs < bound + 2000, `ReDoS terminated after ${redos.observedMs.toFixed(0)} ms`);
    const loop = await pool.raw(oneOut('-', 'count(for i in 1..5000000 return i)'), 'D', { facts: { x: 'a' } }, bound);
    assert.match(String(loop.killed), /^resource\.(timeout|memory)$/);
    const join = await pool.raw(oneOut('-', 'string join(for i in 1..2000000 return "xxxxxxxxxx")'), 'D', { facts: { x: 'a' } }, 5000);
    assert.match(String(join.killed), /^resource\.(timeout|memory)$/);
    const deep = await pool.raw(oneOut('-', `${'('.repeat(50000)}1${')'.repeat(50000)}`), 'D', { facts: { x: 'a' } }, 5000);
    assert.equal(deep.ok, false);
    const fine = await pool.raw(oneOut('-', '"ok"'), 'D', { facts: { x: 'a' } });
    assert.deepEqual([fine.ok, fine.value], [true, 'ok']);
  } finally {
    await pool.close();
  }
});

test('a single huge allocation can abort the whole process despite worker resourceLimits; the profile makes it unreachable', async () => {
  const { spawnSync } = await import('node:child_process');
  // The child gives the evaluation no effective time bound (its deadline is far beyond the allocation), so only the
  // memory outcome remains: V8 either aborts the whole process ("Reached heap limit Allocation failed", observed on
  // Node 24) or the worker's resourceLimits contain it (ERR_WORKER_OUT_OF_MEMORY, resource.memory). Which one depends on
  // the Node release and heap layout, not on host load; neither ever yields a result.
  const script = new URL('./fixtures/raw-allocation-child.mjs', import.meta.url);
  const scriptPath = fileURLToPath(script);
  assert.equal(pathToFileURL(scriptPath).href, script.href, 'the child path must round-trip through the filesystem');
  const child = spawnSync(process.execPath, [scriptPath], { encoding: 'utf8', timeout: 300000 });
  assert.equal(child.error, undefined, `the child did not finish: ${child.error?.message}`);
  const survived = /"survived":true/.test(child.stdout);
  if (survived) {
    const { result } = JSON.parse(child.stdout.trim().split('\n').pop());
    assert.equal(result.ok, false, 'the 50M-range evaluation must never produce a result');
    assert.equal(result.killed, 'resource.memory', `contained by something other than the heap limit: ${JSON.stringify(result)}`);
  } else {
    assert.notEqual(child.status, 0, 'expected the unvalidated 50M-range evaluation to abort its host process');
    assert.match(child.stderr, /heap out of memory/);
  }
  const imported = importDmnXml(oneOut('-', 'count(for i in 1..50000000 return i)'));
  assert.equal(imported.status, 'rejected');
  assert.equal(imported.diagnostics[0].code, 'feel.function-call');
});

test('process-wide builtin registration in the caller does not reach evaluation workers', async () => {
  const { registerBuiltin } = await import('@floken-io/feel');
  const xml = oneOut('-', 'abs(-50)').replace('name="o" typeRef="string"', 'name="o" typeRef="number"');
  const pool = await EvaluatorPool.start({ engine: 'floken-raw', purpose: 'evidence', size: 1, deadlineMs: 2000 });
  try {
    const before = await pool.raw(xml, 'D', { facts: { x: 'a' } });
    registerBuiltin('abs', () => 0);
    const after = await pool.raw(xml, 'D', { facts: { x: 'a' } });
    assert.deepEqual([before.value, after.value], [50, 50]);
  } finally {
    await pool.close();
  }
});

test('concurrent evaluations are independent and close terminates every worker', async (t) => {
  const pool = await EvaluatorPool.start({ engine: 'owned', purpose: 'activation', size: 2, deadlineMs: 10000 });
  t.after(() => pool.close()); // a failed assertion must not leave workers open and hang the stage
  const results = await Promise.all(Array.from({ length: 50 }, (_, i) => pool.evaluate(release, 'k', 'D', { x: i })));
  assert.ok(results.every((r) => r.value === 'ok' && r.status === 'decided'));
  await pool.close();
  assert.equal(pool.stats().live, 0);
  assert.equal((await pool.evaluate(release, 'k', 'D', { x: 1 })).diagnostics[0].code, 'boundary.closed');
});

test('jurisdictional local date uses the explicit zone, never the process zone or clock', () => {
  assert.equal(localDateAt('2026-11-01T03:30:00Z', 'America/Toronto'), '2026-10-31');
  assert.equal(localDateAt('2026-11-01T03:30:00Z', 'UTC'), '2026-11-01');
  assert.equal(localDateAt('2026-11-01T03:30:00Z', 'Asia/Tokyo'), '2026-11-01');
  assert.equal(localDateAt('2026-03-08T06:59:59Z', 'America/Toronto'), '2026-03-08');
  assert.throws(() => localDateAt('2026-11-01T03:30:00', 'UTC'), RangeError);
  assert.throws(() => localDateAt('2026-11-01T03:30:00Z', 'Mars/Phobos'), RangeError);
});

test('a worker that fails to start is reported once and never respawned in a loop', async () => {
  const started = performance.now();
  await assert.rejects(EvaluatorPool.start({ engine: 'owned', purpose: 'activation', size: 2, workerUrl: new URL('./fixtures/failing-worker.mjs', import.meta.url) }));
  assert.ok(performance.now() - started < 5000);
});

test('heap, stack and CPU exhaustion inside the real owned evaluation worker are contained (review nit)', async () => {
  // The spin runs under the 100 ms bound. The heap and stack probes get a bound far beyond their natural end, so only
  // the memory and stack outcomes can end them, and the closing evaluation (a replacement worker's cold start and
  // release load) is not raced against 100 ms on a loaded host.
  const pool = await EvaluatorPool.start({ engine: 'owned', purpose: 'activation', size: 1, deadlineMs: 10000, testHooks: true });
  try {
    const spin = await pool.probe('spin', 100);
    assert.equal(spin.killed, 'resource.timeout');
    assert.ok(spin.observedMs < 100 + 2000, `spin terminated after ${spin.observedMs.toFixed(0)} ms`);
    const heap = await pool.probe('heap', 120000);
    assert.equal(heap.killed, 'resource.memory');
    const stack = await pool.probe('stack', 120000);
    assert.equal(stack.ok, false);
    assert.match(String(stack.errorCode), /^worker\.(exception|crashed)$/);
    assert.equal((await pool.evaluate(release, 'k', 'D', { x: 1 })).value, 'ok');
  } finally {
    await pool.close();
  }
  const production = await EvaluatorPool.start({ engine: 'owned', purpose: 'activation', size: 1 });
  try {
    assert.equal((await production.probe('spin')).errorCode, 'worker.exception', 'probes are refused without testHooks');
  } finally {
    await production.close();
  }
});

test('a worker that evicted a release gets it resent; more than 64 releases stay evaluable (review M3)', async () => {
  const pool = await EvaluatorPool.start({ engine: 'owned', purpose: 'activation', size: 1, deadlineMs: 10000 });
  try {
    for (let i = 0; i < 70; i++) assert.equal((await pool.evaluate(release, `release-${i}`, 'D', { x: i })).value, 'ok');
    const again = await pool.evaluate(release, 'release-0', 'D', { x: 1 });
    assert.deepEqual([again.outcome, again.value], ['unknown', 'ok']);
    assert.equal((await pool.evaluate(release, 'release-1', 'D', { x: 1 })).value, 'ok');
  } finally {
    await pool.close();
  }
});

test('400 releases in four concurrent waves stay cached correctly across three workers (re-review cache retry)', async (t) => {
  const rounds = [];
  for (let round = 0; round < 3; round++) {
    // Cache retry correctness is the property here; the tight 100 ms deadline is covered by the deadline tests.
    const evaluator = await createDecisionEvaluator({ engine: 'owned', size: 3, deadlineMs: 10000 });
    try {
      const refs = Array.from({ length: 400 }, (_, i) => {
        const registered = evaluator.registerCanonical(
          model(`cache-${i}`, {
            inputs: [input('b', 'boolean')],
            decisions: [table('d', { inputs: ['b'], outputs: [['outcome', 'enum']], rules: [['r', {}, { outcome: lit.enum('permit') }]] })],
          }),
          '1.0.0',
        );
        assert.equal(registered.status, 'registered');
        return { modelId: registered.modelId, release: registered.release, semanticHash: registered.semanticHash, decisionId: 'd' };
      });
      for (let wave = 0; wave < 4; wave++) {
        const order = wave % 2 === 0 ? refs : [...refs].reverse();
        const results = await Promise.all(order.map((ref) => evaluator.evaluate(ref, { b: true })));
        for (const result of results) {
          assert.equal(
            result.diagnostics.some((d) => d.code === 'worker.release-missing'),
            false,
            JSON.stringify(result),
          );
          assert.equal(result.outcome, 'permit', JSON.stringify(result));
        }
      }
      assert.equal((await evaluator.evaluate(refs[0], { b: true })).outcome, 'permit');
      rounds.push({ round, evaluations: 1601, releaseResends: evaluator.stats().releaseResends, timeouts: evaluator.stats().timeouts, crashes: evaluator.stats().crashes });
      assert.equal(evaluator.stats().releaseResends, 0, 'the pool mirrors real worker eviction');
    } finally {
      await evaluator.close();
    }
  }
  t.diagnostic(JSON.stringify({ workers: 3, releases: 400, waves: 4, rounds }));
});

test('a missing-release retry always carries the payload even when another worker takes it', async () => {
  const pool = await EvaluatorPool.start({
    engine: 'owned',
    purpose: 'evidence',
    size: 3,
    deadlineMs: 10000,
    workerUrl: new URL('./fixtures/evicting-worker.mjs', import.meta.url),
  });
  try {
    for (let wave = 0; wave < 4; wave++) {
      const results = await Promise.all(Array.from({ length: 30 }, (_, i) => pool.evaluate(release, `evict-${i}`, 'D', { x: i })));
      assert.ok(
        results.every((r) => r.status === 'decided' && r.value === 'ok'),
        JSON.stringify(results.filter((r) => r.status !== 'decided')),
      );
    }
    assert.ok(pool.stats().releaseResends > 0, 'the actual worker cache is smaller than the pool mirror, forcing retry');
  } finally {
    await pool.close();
  }
});

test('the public pool requires a purpose and rejects differential identities for activation', async () => {
  await assert.rejects(EvaluatorPool.start({ engine: 'owned', size: 1 }), /explicit pool purpose/);
  await assert.rejects(EvaluatorPool.start({ engine: 'owned', purpose: 'other', size: 1 }), /explicit pool purpose/);
  await assert.rejects(EvaluatorPool.start({ engine: 'floken-guarded', purpose: 'activation', size: 1 }), /not activatable/);
  await assert.rejects(EvaluatorPool.start({ engine: 'floken-raw', purpose: 'activation', size: 1 }), /not activatable/);
});

test('engine labels are validated and the identity digest covers every loaded implementation file (review Minor 6, 7)', async () => {
  await assert.rejects(EvaluatorPool.start({ engine: 'Owned', purpose: 'activation', size: 1 }), /Unknown evaluator engine/);
  const files = implementationFiles('owned').map((f) => f.replace(/^.*\/packages\//, 'packages/'));
  for (const required of [
    'packages/decision-engine/dist/evaluate.js',
    'packages/decision-engine/dist/boundary/worker.js',
    'packages/model/dist/index.js',
    'packages/model/dist/model/index.js',
    'packages/model/dist/shared/time.js',
    'packages/model/generated/model-validators.js',
    'packages/model/generated/profile-bounds.js',
  ]) {
    assert.ok(files.includes(required), required);
  }
  assert.equal(
    implementationFiles('owned').some((f) => f.includes('@floken-io')),
    false,
  );
  assert.equal(
    implementationFiles('floken-guarded').some((f) => f.includes('@floken-io/dmn')),
    true,
  );
});

test('the activation facade refuses non-activatable identities and imported XML; invalid references are typed errors (review Minor 1, 8)', async () => {
  await assert.rejects(createDecisionEvaluator({ engine: 'floken-guarded', size: 1 }), /not activatable/);
  const owned = await createDecisionEvaluator({ engine: 'owned', size: 1, deadlineMs: 10000 });
  try {
    assert.equal(owned.purpose, 'activation');
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="https://www.omg.org/spec/DMN/20230324/MODEL/" id="x" name="x" namespace="https://rice-flow.invalid/x">
<inputData id="i_b" name="b"><variable name="b" typeRef="boolean"/></inputData>
<decision id="d" name="D"><informationRequirement><requiredInput href="#i_b"/></informationRequirement>
<decisionTable id="t"><input id="c"><inputExpression typeRef="boolean"><text>b</text></inputExpression></input><output id="o" name="outcome" typeRef="string"/>
<rule id="r"><inputEntry><text>-</text></inputEntry><outputEntry><text>"permit"</text></outputEntry></rule></decisionTable></decision></definitions>`;
    assert.equal(owned.registerDmnXml(xml, 'dmn-act', '1.0.0').diagnostics[0].code, 'release.not-activatable');
    for (const bad of [null, undefined, 'ref', { modelId: 'x' }]) {
      const result = await owned.evaluate(bad, {});
      assert.deepEqual([result.outcome, result.status, result.diagnostics[0].code], ['error', 'error', 'release.ref-invalid']);
    }
  } finally {
    await owned.close();
  }
  const evidence = await createDecisionEvaluator({ engine: 'floken-guarded', purpose: 'evidence', size: 1, deadlineMs: 10000 });
  try {
    assert.deepEqual([evidence.identity.id, evidence.identity.kind], [FLOKEN_EVALUATOR.id, FLOKEN_EVALUATOR.kind]);
  } finally {
    await evidence.close();
  }
  const ownedEvidence = await createDecisionEvaluator({ engine: 'owned', purpose: 'evidence', size: 1, deadlineMs: 10000 });
  try {
    const canonical = ownedEvidence.registerCanonical(
      model('evidence-role', {
        inputs: [input('b', 'boolean')],
        decisions: [table('d', { inputs: ['b'], outputs: [['outcome', 'enum']], rules: [['r', {}, { outcome: lit.enum('permit') }]] })],
      }),
      '1.0.0',
    );
    assert.deepEqual([canonical.status, canonical.role], ['registered', 'evidence'], 'evidence-purpose canonical releases are never labeled activatable');
    const registered = ownedEvidence.registerDmnXml(
      `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="https://www.omg.org/spec/DMN/20230324/MODEL/" id="x" name="x" namespace="https://rice-flow.invalid/x">
<inputData id="i_b" name="b"><variable name="b" typeRef="boolean"/></inputData>
<decision id="d" name="D"><informationRequirement><requiredInput href="#i_b"/></informationRequirement>
<decisionTable id="t"><input id="c"><inputExpression typeRef="boolean"><text>b</text></inputExpression></input><output id="o" name="outcome" typeRef="string"/>
<rule id="r"><inputEntry><text>-</text></inputEntry><outputEntry><text>"permit"</text></outputEntry></rule></decisionTable></decision></definitions>`,
      'dmn-ev',
      '1.0.0',
    );
    assert.deepEqual([registered.status, registered.role], ['registered', null], 'imported XML is never activatable');
    assert.equal(OWNED_EVALUATOR.kind, 'bounded-table');
  } finally {
    await ownedEvidence.close();
  }
});

test('the start fails at once when a worker exits before it is ready', async () => {
  const workerUrl = new URL('data:text/javascript,process.exit(0)');
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve('no answer'), 3000);
  });
  const start = EvaluatorPool.start({ engine: 'owned', purpose: 'activation', size: 1, workerUrl }).then(
    () => 'started',
    (error) => error.message,
  );
  try {
    assert.equal(await Promise.race([start, late]), 'Evaluation worker exited before it was ready');
  } finally {
    clearTimeout(timer);
  }
});

test('a request that waits for a replacement worker is answered when the replacement does not start', async () => {
  const workerUrl = new URL('./fixtures/no-second-start.mjs', import.meta.url);
  const pool = await EvaluatorPool.start({ engine: 'owned', purpose: 'activation', size: 1, startupTimeoutMs: 300, workerUrl });
  process.env.RF_TEST_NO_START = '1';
  let timer;
  try {
    const first = pool.evaluate(release, 'k', 'd', { x: 1 });
    const second = pool.evaluate(release, 'k', 'd', { x: 1 });
    assert.equal((await first).diagnostics[0].code, 'worker.exited');
    const late = new Promise((resolve) => {
      timer = setTimeout(() => resolve('no answer'), 3000);
    });
    const answer = await Promise.race([second, late]);
    assert.notEqual(answer, 'no answer');
    assert.equal(answer.diagnostics[0].code, 'boundary.unavailable');
  } finally {
    clearTimeout(timer);
    delete process.env.RF_TEST_NO_START;
    await pool.close();
  }
});
