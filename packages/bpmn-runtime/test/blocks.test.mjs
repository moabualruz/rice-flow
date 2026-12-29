// Random processes of nested blocks: sequences, gateways, loops, subprocesses and multi-instance. The generator counts how
// often each task has to run, so the engine is compared with an answer that does not come from the engine.
import assert from 'node:assert/strict';
import test from 'node:test';
import { initialState, step } from '../src/index.ts';
import { DEFAULT_KEY, DEFAULT_NOW } from './corpus/runner.mjs';
import { testEvaluator } from './support/feel.mjs';
import { and, chain, end, flow, multiInstance, or, process, scriptTask, serviceTask, standardLoop, start, subProcess, xor } from './support/ir.mjs';

const env = { now: DEFAULT_NOW, feel: testEvaluator };

function random(seed) {
  let s = seed;
  return (n) => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

function randomProcess(rand) {
  const elements = [];
  const flows = [];
  const variables = {};
  const expected = {};
  let count = 0;
  const name = (prefix) => `${prefix}${count++}`;
  const put = (element, scope) => {
    elements.push({ ...element, scope });
    return element.id;
  };
  const several = (n, make) => Array.from({ length: n }, (_, i) => make(i));

  // Adds a block that runs `times` times in all and returns its first and last element. A loop counter is one variable, so
  // parallel instances may not share a loop.
  const block = (depth, scope, times, loops) => {
    const inner = (runs = times) => block(depth - 1, scope, runs, loops);
    const task = (runs, loop) => {
      const id = put(serviceTask(name('task'), 'work', loop ? { loop } : {}), scope);
      expected[id] = runs;
      return { in: id, out: id };
    };
    const choice = (gateway) => {
      const flags = several(2 + rand(3), () => rand(2) === 1);
      const fallback = rand(flags.length);
      const chosen = flags.map((flag, i) => flag && i !== fallback);
      const first = chosen.indexOf(true);
      const runs = (i) => (first < 0 ? i === fallback : gateway === or ? chosen[i] : i === first);
      const split = name('split');
      const join = put(gateway(name('join')), scope);
      const ids = flags.map(() => name('flow').padStart(12, '0'));
      put(gateway(split, { default: ids[fallback] }), scope);
      flags.forEach((flag, i) => {
        const part = inner(runs(i) ? times : 0);
        const variable = name('flag');
        variables[variable] = flag;
        flows.push(flow(split, part.in, { id: ids[i], ...(i === fallback ? { isDefault: true } : { condition: variable }) }), flow(part.out, join));
      });
      return { in: split, out: join };
    };
    const nested = (runs, extra, innerLoops) => {
      const id = put(subProcess(name('sub'), extra), scope);
      const body = block(depth - 1, id, times * runs, innerLoops);
      flows.push(...chain(put(start(name('start')), id), body.in), ...chain(body.out, put(end(name('end')), id)));
      return { in: id, out: id };
    };
    const kinds = [
      () => task(times),
      () => {
        const maximum = 1 + rand(3);
        return task(times * maximum, standardLoop({ condition: 'true', maximum }));
      },
      () => {
        const parts = several(2 + rand(2), () => inner());
        for (let i = 1; i < parts.length; i++) flows.push(flow(parts[i - 1].out, parts[i].in));
        return { in: parts[0].in, out: parts.at(-1).out };
      },
      () => choice(xor),
      () => choice(or),
      () => {
        const fork = put(and(name('fork')), scope);
        const join = put(and(name('join')), scope);
        for (const part of several(2 + rand(2), () => inner())) flows.push(flow(fork, part.in), flow(part.out, join));
        return { in: fork, out: join };
      },
      () => nested(1, {}, loops),
      () => {
        const cardinality = rand(4);
        return nested(cardinality, { loop: multiInstance({ sequential: rand(2) === 1, cardinality }) }, false);
      },
      () => {
        if (!loops) return inner();
        const rounds = 1 + rand(3);
        const counter = name('counter');
        const zero = put(scriptTask(name('zero'), '0', counter), scope);
        const merge = put(xor(name('merge')), scope);
        const body = inner(times * rounds);
        const next = put(scriptTask(name('next'), `${counter} + 1`, counter), scope);
        const again = name('again');
        const out = put(xor(name('out')), scope);
        put(xor(again, { default: `${again}->${out}` }), scope);
        flows.push(...chain(zero, merge, body.in), ...chain(body.out, next, again));
        flows.push(flow(again, merge, { condition: `${counter} < ${rounds}` }), flow(again, out, { isDefault: true }));
        return { in: zero, out };
      },
    ];
    return depth === 0 ? task(times) : kinds[rand(kinds.length)]();
  };
  const root = block(4, 'p', 1, true);
  flows.push(...chain(put(start('start'), 'p'), root.in), ...chain(root.out, put(end('end'), 'p')));
  return { ir: process({ elements, flows }), variables, expected };
}

function run(ir, variables, rand) {
  let state = initialState();
  const runs = {};
  const take = (event) => {
    const result = step(ir, state, event, env);
    state = result.state;
    assert.deepEqual(
      result.commands.filter((c) => c.type === 'raiseIncident'),
      [],
    );
  };
  take({ type: 'start', variables, key: DEFAULT_KEY });
  while (Object.keys(state.jobs).length > 0) {
    const jobs = Object.keys(state.jobs);
    const jobKey = jobs[rand(jobs.length)];
    const { elementId } = state.instances[state.jobs[jobKey]];
    runs[elementId] = (runs[elementId] ?? 0) + 1;
    take({ type: 'jobCompleted', jobKey, payload: {} });
  }
  return { status: state.status, runs };
}

test('every task of a random nested process runs exactly as often as the model says, and the process ends', () => {
  for (let seed = 1; seed <= 600; seed++) {
    const rand = random(seed);
    const { ir, variables, expected } = randomProcess(rand);
    const wanted = Object.fromEntries(Object.entries(expected).filter(([, n]) => n > 0));
    const { status, runs } = run(ir, variables, rand);
    assert.equal(status, 'completed', `seed ${seed}`);
    assert.deepEqual(runs, wanted, `seed ${seed}`);
  }
});

test('an inclusive join in a loop does not wait for a parallel branch that waits for the join', () => {
  const ir = process({
    elements: [
      start('s'),
      xor('merge'),
      and('fork'),
      serviceTask('beside'),
      or('split', { default: 'split->a' }),
      serviceTask('a'),
      serviceTask('b'),
      or('join'),
      and('both'),
      xor('again', { default: 'again->e' }),
      end('e'),
    ],
    flows: [
      ...chain('s', 'merge', 'fork', 'beside', 'both', 'again'),
      flow('fork', 'split'),
      flow('split', 'a', { isDefault: true }),
      flow('split', 'b', { condition: 'false' }),
      ...chain('a', 'join', 'both'),
      flow('b', 'join'),
      flow('again', 'merge', { condition: 'false' }),
      flow('again', 'e', { isDefault: true }),
    ],
  });
  for (let seed = 1; seed <= 4; seed++) assert.deepEqual(run(ir, {}, random(seed)).status, 'completed');
});
