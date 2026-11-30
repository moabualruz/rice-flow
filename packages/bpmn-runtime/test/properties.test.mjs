// Property tests over generated models: token conservation at parallel joins, and inclusive joins never deadlocking while
// tokens can still reach them. A seeded generator keeps every run reproducible; a failing seed is printed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { initialState, step, tokens } from '../src/index.ts';
import { DEFAULT_KEY, DEFAULT_NOW } from './corpus/runner.mjs';
import { testEvaluator } from './support/feel.mjs';
import { and, end, flow, or, process, serviceTask, start } from './support/ir.mjs';

function prng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 0x100000000;
  };
}
const pick = (rand, list) => list[Math.floor(rand() * list.length)];
const env = { now: DEFAULT_NOW, feel: testEvaluator };

function drive(ir, variables, rand, onStep) {
  let { state } = step(ir, initialState(), { type: 'start', variables, key: DEFAULT_KEY }, env);
  onStep?.(state);
  for (let guard = 0; guard < 10_000; guard++) {
    const jobs = Object.keys(state.jobs);
    if (jobs.length === 0) break;
    state = step(ir, state, { type: 'jobCompleted', jobKey: pick(rand, jobs), payload: {} }, env).state;
    onStep?.(state);
  }
  return state;
}

test('parallel join conserves tokens: one token per branch until the join fires exactly once', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const rand = prng(seed);
    const width = 2 + Math.floor(rand() * 5);
    const elements = [start('s'), and('fork'), and('join'), end('e')];
    const flows = [flow('s', 'fork'), flow('join', 'e')];
    for (let b = 0; b < width; b++) {
      const length = 1 + Math.floor(rand() * 3);
      let prev = 'fork';
      for (let i = 0; i < length; i++) {
        const id = `b${b}t${i}`;
        elements.push(serviceTask(id, 'work'));
        flows.push(flow(prev, id));
        prev = id;
      }
      flows.push(flow(prev, 'join'));
    }
    const ir = process({ id: `par${seed}`, elements, flows });
    const final = drive(ir, {}, rand, (state) => {
      if (state.status !== 'active') return;
      const live = tokens(state).reduce((n, t) => n + (t.waitingAtJoin?.count ?? 1), 0);
      assert.equal(live, width, `seed ${seed}: ${width} branches but ${live} tokens`);
    });
    assert.equal(final.status, 'completed', `seed ${seed}`);
    assert.deepEqual(final.instances, {}, `seed ${seed}`);
  }
});

test('parallel join fires exactly once per wave', () => {
  const ir = process({
    elements: [start('s'), and('fork'), serviceTask('a'), serviceTask('b'), serviceTask('c'), and('join'), serviceTask('after'), end('e')],
    flows: [
      flow('s', 'fork'),
      flow('fork', 'a'),
      flow('fork', 'b'),
      flow('fork', 'c'),
      flow('a', 'join'),
      flow('b', 'join'),
      flow('c', 'join'),
      flow('join', 'after'),
      flow('after', 'e'),
    ],
  });
  for (let seed = 1; seed <= 50; seed++) {
    let activations = 0;
    const rand = prng(seed);
    let { state, commands } = step(ir, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY }, env);
    const count = (cmds) => {
      for (const c of cmds) if (c.type === 'project') activations += c.records.filter((r) => r.elementId === 'join' && r.intent === 'activated').length;
    };
    count(commands);
    while (Object.keys(state.jobs).length > 0) {
      ({ state, commands } = step(ir, state, { type: 'jobCompleted', jobKey: pick(rand, Object.keys(state.jobs)), payload: {} }, env));
      count(commands);
    }
    assert.equal(activations, 1, `seed ${seed}`);
    assert.equal(state.status, 'completed');
  }
});

// A random acyclic graph of service tasks and inclusive gateways. Gateways split on random flags with a default flow;
// tasks with several outgoing flows fork; every node with several incoming flows that is a gateway is an inclusive join.
function randomInclusiveDag(seed) {
  const rand = prng(seed);
  const size = 4 + Math.floor(rand() * 10);
  const kinds = ['start'];
  for (let i = 1; i < size - 1; i++) kinds.push(rand() < 0.5 ? 'or' : 'task');
  kinds.push('end');
  const edges = new Set();
  for (let i = 0; i < size - 1; i++) {
    const fan = kinds[i] === 'or' ? 1 + Math.floor(rand() * 3) : rand() < 0.25 ? 2 : 1;
    for (let k = 0; k < fan; k++) edges.add(`${i}>${i + 1 + Math.floor(rand() * (size - 1 - i))}`);
  }
  for (let j = 1; j < size; j++) if (![...edges].some((e) => e.endsWith(`>${j}`))) edges.add(`${Math.floor(rand() * j)}>${j}`);
  const id = (i) => `n${i}`;
  const elements = kinds.map((k, i) => (k === 'start' ? start(id(i)) : k === 'end' ? end(id(i)) : k === 'or' ? or(id(i)) : serviceTask(id(i), 'work')));
  const flows = [];
  const variables = {};
  const bySource = new Map();
  for (const e of edges) {
    const [a, b] = e.split('>').map(Number);
    bySource.set(a, [...(bySource.get(a) ?? []), b]);
  }
  for (const [a, targets] of [...bySource.entries()].sort((x, y) => x[0] - y[0])) {
    targets.sort((x, y) => x - y);
    targets.forEach((b, index) => {
      if (kinds[a] === 'or' && targets.length > 1) {
        if (index === 0) flows.push(flow(id(a), id(b), { isDefault: true }));
        else {
          const name = `f${a}_${b}`;
          variables[name] = rand() < 0.5;
          flows.push(flow(id(a), id(b), { condition: `${name} = true` }));
        }
      } else flows.push(flow(id(a), id(b)));
    });
  }
  return { ir: process({ id: `dag${seed}`, elements, flows }), variables, rand };
}

test('inclusive joins never deadlock while a token can still reach them (random acyclic models)', () => {
  for (let seed = 1; seed <= 400; seed++) {
    const { ir, variables, rand } = randomInclusiveDag(seed);
    const final = drive(ir, variables, rand);
    assert.equal(final.status, 'completed', `seed ${seed}: stuck with ${JSON.stringify(tokens(final))}`);
    assert.deepEqual(Object.keys(final.instances), [], `seed ${seed}`);
  }
});

test('the reducer is deterministic and never mutates its input state', () => {
  for (let seed = 1; seed <= 50; seed++) {
    const { ir, variables } = randomInclusiveDag(seed);
    const runOnce = () => {
      const rand = prng(seed * 7);
      const states = [];
      drive(ir, variables, rand, (s) => states.push(JSON.stringify(s)));
      return states;
    };
    assert.deepEqual(runOnce(), runOnce(), `seed ${seed}`);
  }
  const { ir, variables } = randomInclusiveDag(3);
  const first = step(ir, initialState(), { type: 'start', variables, key: DEFAULT_KEY }, env).state;
  const frozen = JSON.stringify(first);
  const job = Object.keys(first.jobs)[0];
  if (job) step(ir, first, { type: 'jobCompleted', jobKey: job, payload: {} }, env);
  assert.equal(JSON.stringify(first), frozen);
});

test('state survives a JSON round trip at every step (continue-as-new safe)', () => {
  for (let seed = 1; seed <= 50; seed++) {
    const { ir, variables } = randomInclusiveDag(seed);
    const rand = prng(seed);
    let state = step(ir, initialState(), { type: 'start', variables, key: DEFAULT_KEY }, env).state;
    while (Object.keys(state.jobs).length > 0) {
      state = JSON.parse(JSON.stringify(state));
      state = step(ir, state, { type: 'jobCompleted', jobKey: pick(rand, Object.keys(state.jobs)), payload: {} }, env).state;
    }
    assert.equal(state.status, 'completed', `seed ${seed}`);
  }
});
