// Instance modification and migration (plan unit U17) with Camunda 8 semantics: validation, application order, scope
// handling, triggers, joins and user task implementations.
import assert from 'node:assert/strict';
import test from 'node:test';
import { initialState, migrationProblems, modificationProblems, step, visibleVariables } from '../src/index.ts';
import { DEFAULT_KEY, DEFAULT_NOW } from './corpus/runner.mjs';
import { testEvaluator } from './support/feel.mjs';
import {
  and,
  boundary,
  catchEvent,
  chain,
  end,
  eventGateway,
  eventSubProcess,
  flow,
  inside,
  job,
  message,
  multiInstance,
  process,
  serviceTask,
  start,
  subProcess,
  task,
  timer,
  userTask,
} from './support/ir.mjs';

const env = { now: DEFAULT_NOW, feel: testEvaluator };
const PI = DEFAULT_KEY.start;

const run = (ir, variables = {}) => step(ir, initialState(), { type: 'start', variables, key: DEFAULT_KEY }, env).state;
const keyOf = (state, elementId, role = 'element') => Object.values(state.instances).find((i) => i.elementId === elementId && i.role === role)?.key;
const ids = (state) =>
  Object.values(state.instances)
    .map((i) => i.elementId)
    .sort();
const records = (result) => result.commands.filter((c) => c.type === 'project').flatMap((c) => c.records);
const target = (ir, sha256 = 'target-sha') => ({ ...ir, sha256 });

// ---- modification ----

const twoTasks = process({ elements: [start('s'), serviceTask('a'), serviceTask('b'), end('e')], flows: [...chain('s', 'a', 'e'), flow('b', 'e')] });

test('modification: activations come before terminations, so replacing the last element keeps the instance', () => {
  const state = run(twoTasks);
  const plan = { activate: [{ elementId: 'b', variables: [{ variables: { via: 'modify' } }] }], terminate: [{ elementInstanceKey: keyOf(state, 'a') }] };
  assert.deepEqual(modificationProblems(twoTasks, state, plan), []);
  const result = step(twoTasks, state, { type: 'modify', plan }, env);
  assert.equal(result.state.status, 'active');
  assert.deepEqual(ids(result.state), ['b', 'p']);
  assert.equal(visibleVariables(result.state).via, 'modify');
  assert.ok(result.commands.some((c) => c.type === 'cancelJob'));
  assert.ok(result.commands.some((c) => c.type === 'scheduleJob' && c.job.elementId === 'b'));
});

test('modification: terminating the last element terminates the process instance', () => {
  const state = run(twoTasks);
  const result = step(twoTasks, state, { type: 'modify', plan: { terminate: [{ elementId: 'a' }] } }, env);
  assert.equal(result.state.status, 'terminated');
  assert.ok(result.commands.some((c) => c.type === 'terminate'));
});

const withSub = process({
  elements: [start('s'), and('fork'), subProcess('sub'), ...inside('sub', start('ss'), serviceTask('x'), serviceTask('y'), end('se')), serviceTask('z'), end('e1'), end('e2')],
  flows: [...chain('s', 'fork', 'sub', 'e1'), flow('fork', 'z'), flow('z', 'e2'), ...chain('ss', 'x', 'se'), flow('y', 'se')],
});

test('modification: terminating the last element of a subprocess terminates the subprocess, not completes it', () => {
  const state = run(withSub);
  const result = step(withSub, state, { type: 'modify', plan: { terminate: [{ elementId: 'x' }] } }, env);
  assert.equal(result.state.status, 'active');
  assert.deepEqual(ids(result.state), ['p', 'z']);
  const sub = records(result).filter((r) => r.valueType === 'elementInstance' && r.elementId === 'sub');
  assert.deepEqual(
    sub.map((r) => r.intent),
    ['terminated'],
  );
});

test('modification: an element in a subprocess with no instance gets a new subprocess instance, without its start event', () => {
  const state = step(withSub, run(withSub), { type: 'modify', plan: { terminate: [{ elementId: 'sub' }] } }, env).state;
  assert.deepEqual(ids(state), ['p', 'z']);
  const plan = {
    activate: [
      {
        elementId: 'y',
        variables: [
          { scopeId: 'sub', variables: { local: 1 } },
          { scopeId: 'y', variables: { own: 2 } },
        ],
      },
    ],
  };
  const result = step(withSub, state, { type: 'modify', plan }, env);
  assert.deepEqual(ids(result.state), ['p', 'sub', 'y', 'z']);
  assert.equal(
    records(result).some((r) => r.elementId === 'ss'),
    false,
  );
  const subKey = keyOf(result.state, 'sub');
  assert.equal(result.state.variables[subKey].local.value, 1);
  assert.equal(result.state.variables[keyOf(result.state, 'y')].own.value, 2);
});

test('modification: an element goes into the single live flow scope instance; several are ambiguous without an ancestor', () => {
  const state = run(withSub);
  const into = step(withSub, state, { type: 'modify', plan: { activate: [{ elementId: 'y' }] } }, env).state;
  assert.equal(into.instances[keyOf(into, 'y')].parentKey, keyOf(state, 'sub'));
  // A second subprocess instance under the process instance (ancestor = process: flow scopes are created anew).
  const two = step(withSub, state, { type: 'modify', plan: { activate: [{ elementId: 'y', ancestorElementInstanceKey: PI }] } }, env).state;
  assert.equal(Object.values(two.instances).filter((i) => i.elementId === 'sub').length, 2);
  assert.match(modificationProblems(withSub, two, { activate: [{ elementId: 'x' }] })[0], /'sub' has 2 active instances/);
  const chosen = keyOf(state, 'sub');
  assert.deepEqual(modificationProblems(withSub, two, { activate: [{ elementId: 'x', ancestorElementInstanceKey: chosen }] }), []);
});

test('modification: unsupported elements, unknown ids, bad scopes and the process key are refused, and nothing changes', () => {
  const ir = process({
    elements: [start('s'), serviceTask('w'), boundary('bt', 'w', timer('duration', 'PT1H')), eventGateway('g'), catchEvent('m', message('M')), end('e'), end('e2'), end('e3')],
    flows: [...chain('s', 'w', 'g', 'm', 'e'), flow('bt', 'e2'), flow('m', 'e3', { id: 'm-e3' })],
    messages: ['M'],
  });
  const state = run(ir);
  const plan = {
    activate: [{ elementId: 's' }, { elementId: 'bt' }, { elementId: 'm' }, { elementId: 'nope' }, { elementId: 'w', variables: [{ scopeId: 'e', variables: {} }] }],
    terminate: [{ elementInstanceKey: PI }, { elementInstanceKey: '1' }, { elementId: 'e' }],
  };
  assert.deepEqual(modificationProblems(ir, state, plan), [
    "start event 's' cannot be activated",
    "boundary event 'bt' cannot be activated",
    "event 'm' belongs to an event-based gateway and cannot be activated",
    "element 'nope' does not exist in the process definition",
    "variable scope 'e' is neither 'w' nor one of its flow scopes",
    `'${PI}' is the process instance; cancel it instead`,
    "element instance '1' is not active",
    "element 'e' has no active instance",
  ]);
  const result = step(ir, state, { type: 'modify', plan }, env);
  assert.deepEqual(result.state.instances, state.instances);
  assert.deepEqual(result.commands, []);
});

const miSub = process({
  elements: [start('s'), subProcess('ms', { loop: multiInstance({ cardinality: 2 }) }), ...inside('ms', start('ms0'), serviceTask('a'), serviceTask('b'), end('ms1')), end('e')],
  flows: [...chain('s', 'ms', 'e'), ...chain('ms0', 'a', 'ms1'), flow('b', 'ms1')],
});

test('modification: activation inside a multi-instance is refused; a move to a sibling in the same inner instance is not', () => {
  const state = run(miSub);
  assert.match(modificationProblems(miSub, state, { activate: [{ elementId: 'b' }] })[0], /inside the multi-instance or loop activity 'ms'/);
  const plan = { move: [{ source: { elementId: 'a' }, targetElementId: 'b', ancestor: { kind: 'sourceParent' } }] };
  assert.deepEqual(modificationProblems(miSub, state, plan), []);
  const result = step(miSub, state, { type: 'modify', plan }, env).state;
  const bs = Object.values(result.instances).filter((i) => i.elementId === 'b');
  assert.equal(bs.length, 2);
  assert.notEqual(bs[0].parentKey, bs[1].parentKey);
  assert.equal(
    Object.values(result.instances).some((i) => i.elementId === 'a'),
    false,
  );
  // Inferred finds the same inner instances.
  const inferred = step(miSub, state, { type: 'modify', plan: { move: [{ source: { elementId: 'a' }, targetElementId: 'b', ancestor: { kind: 'inferred' } }] } }, env).state;
  assert.equal(Object.values(inferred.instances).filter((i) => i.elementId === 'b').length, 2);
});

test('modification: a move by key keeps the variables instruction and runs the target', () => {
  const state = run(twoTasks);
  const plan = { move: [{ source: { elementInstanceKey: keyOf(state, 'a') }, targetElementId: 'b', variables: [{ scopeId: 'b', variables: { moved: true } }] }] };
  const result = step(twoTasks, state, { type: 'modify', plan }, env).state;
  assert.deepEqual(ids(result), ['b', 'p']);
  assert.equal(result.variables[keyOf(result, 'b')].moved.value, true);
});

test('modification: activating an event subprocess starts it at its start event without interrupting the scope', () => {
  const ir = process({
    elements: [start('s'), serviceTask('w'), end('e'), eventSubProcess('es'), ...inside('es', start('es0', message('M'), { interrupting: true }), serviceTask('h'), end('es1'))],
    flows: [...chain('s', 'w', 'e'), ...chain('es0', 'h', 'es1')],
    messages: ['M'],
  });
  const result = step(ir, run(ir), { type: 'modify', plan: { activate: [{ elementId: 'es' }] } }, env).state;
  assert.deepEqual(ids(result), ['es', 'h', 'p', 'w']);
});

// ---- migration ----

const oneJob = process({ elements: [start('s'), serviceTask('w'), end('e')], flows: chain('s', 'w', 'e') });

test('migration: active elements take the mapped ids, keep their keys, and the instance runs on the target', () => {
  const tgt = target(process({ id: 'p2', elements: [start('s2'), serviceTask('w2', 'w'), end('e2')], flows: chain('s2', 'w2', 'e2') }));
  let state = run(oneJob);
  assert.deepEqual(migrationProblems(oneJob, state, { targetIrSha256: 'target-sha', mappings: [] }, tgt), ["active element 'w' has no mapping"]);
  const plan = { targetIrSha256: 'target-sha', mappings: [{ sourceElementId: 'w', targetElementId: 'w2' }] };
  assert.deepEqual(migrationProblems(oneJob, state, plan, tgt), []);
  const wKey = keyOf(state, 'w');
  const result = step(oneJob, state, { type: 'migrate', plan, target: tgt }, env);
  state = result.state;
  assert.equal(state.irSha256, 'target-sha');
  assert.equal(state.bpmnProcessId, 'p2');
  assert.equal(state.instances[wKey].elementId, 'w2');
  assert.equal(state.instances[PI].elementId, 'p2');
  const migrated = records(result).filter((r) => r.intent === 'migrated');
  assert.deepEqual(
    migrated.map((r) => `${r.valueType}:${r.elementId ?? ''}`),
    ['processInstance:', 'elementInstance:p2', 'elementInstance:w2', 'job:w2'],
  );
  assert.equal(
    result.commands.some((c) => c.type === 'scheduleJob'),
    false,
  );
  state = step(tgt, state, { type: 'jobCompleted', jobKey: Object.keys(state.jobs)[0], payload: {} }, env).state;
  assert.equal(state.status, 'completed');
});

test('migration: mapping rules (duplicates, unknown ids, type, multi-instance kind, flow scope, user task direction)', () => {
  const src = process({
    elements: [start('s'), and('f'), serviceTask('a'), userTask('u'), serviceTask('m', 'm', { loop: multiInstance({ cardinality: 2 }) }), end('e1'), end('e2'), end('e3')],
    flows: [...chain('s', 'f', 'a', 'e1'), flow('f', 'u'), flow('u', 'e2'), flow('f', 'm'), flow('m', 'e3')],
  });
  const tgt = target(
    process({
      elements: [
        start('s'),
        userTask('a'),
        task('u', { taskType: 'user', binding: job('approve') }),
        serviceTask('m', 'm', { loop: multiInstance({ cardinality: 2, sequential: true }) }),
        subProcess('sub'),
        ...inside('sub', start('ss'), serviceTask('inner'), end('se')),
        end('e'),
      ],
      flows: [...chain('s', 'sub', 'e'), ...chain('ss', 'inner', 'se')],
    }),
  );
  const state = run(src);
  const plan = {
    targetIrSha256: 'target-sha',
    mappings: [
      { sourceElementId: 'a', targetElementId: 'a' },
      { sourceElementId: 'a', targetElementId: 'inner' },
      { sourceElementId: 'u', targetElementId: 'u' },
      { sourceElementId: 'm', targetElementId: 'm' },
      { sourceElementId: 'ghost', targetElementId: 'nowhere' },
    ],
  };
  assert.deepEqual(migrationProblems(src, state, plan, tgt), [
    "'a' (service task) cannot be mapped to 'a' (user task)",
    "source element 'a' is mapped more than once",
    "user task 'u' cannot change from a native user task to a job worker user task",
    "'m' (service task with a parallel multi-instance) cannot be mapped to 'm' (service task with a sequential multi-instance)",
    "source element 'ghost' is not in the source definition",
    "target element 'nowhere' is not in the target definition",
    "'a' cannot change its flow scope ('p' to 'sub')",
  ]);
  assert.deepEqual(migrationProblems(src, state, { targetIrSha256: 'other', mappings: [] }, tgt).slice(0, 1), ["the target definition hash is not 'other'"]);
});

test('migration: a refused plan leaves the state untouched', () => {
  const state = run(oneJob);
  const tgt = target(process({ elements: [start('s'), userTask('w'), end('e')], flows: chain('s', 'w', 'e') }));
  const result = step(oneJob, state, { type: 'migrate', plan: { targetIrSha256: 'target-sha', mappings: [{ sourceElementId: 'w', targetElementId: 'w' }] }, target: tgt }, env);
  assert.deepEqual(result.state.instances, state.instances);
  assert.equal(result.state.irSha256, state.irSha256);
  assert.deepEqual(result.commands, []);
});

test('migration: a mapped boundary timer keeps its due date; an unmapped one closes and a new target boundary opens', () => {
  const src = process({
    elements: [start('s'), serviceTask('w'), boundary('t1', 'w', timer('duration', 'PT1H')), boundary('t2', 'w', timer('duration', 'PT2H')), end('e'), end('x1'), end('x2')],
    flows: [...chain('s', 'w', 'e'), flow('t1', 'x1'), flow('t2', 'x2')],
  });
  const tgt = target(
    process({
      elements: [
        start('s'),
        serviceTask('w'),
        boundary('t1b', 'w', timer('duration', 'PT9H'), { interrupting: false }),
        boundary('t3', 'w', timer('duration', 'PT3H')),
        end('e'),
        end('x1'),
        end('x3'),
      ],
      flows: [...chain('s', 'w', 'e'), flow('t1b', 'x1'), flow('t3', 'x3')],
    }),
  );
  const state = run(src);
  const t1 = Object.values(state.triggers).find((t) => t.elementId === 't1');
  const t2 = Object.values(state.triggers).find((t) => t.elementId === 't2');
  const plan = {
    targetIrSha256: 'target-sha',
    mappings: [
      { sourceElementId: 'w', targetElementId: 'w' },
      { sourceElementId: 't1', targetElementId: 't1b' },
    ],
  };
  const result = step(src, state, { type: 'migrate', plan, target: tgt }, env);
  const triggers = Object.values(result.state.triggers);
  assert.deepEqual(triggers.map((t) => t.elementId).sort(), ['t1b', 't3']);
  const kept = result.state.triggers[t1.id];
  assert.equal(kept.at, t1.at);
  assert.equal(kept.interrupting, false);
  assert.ok(result.commands.some((c) => c.type === 'cancelTimer' && c.timerId === t2.id));
  assert.ok(result.commands.some((c) => c.type === 'startTimer' && c.at === '2026-01-01T03:00:00.000Z'));
});

test('migration: a boundary cannot be detached, and an unmapped message subscription is not re-created under the same name', () => {
  const src = process({
    elements: [start('s'), and('f'), serviceTask('a'), serviceTask('b'), boundary('mb', 'a', message('M')), end('e1'), end('e2'), end('e3')],
    flows: [...chain('s', 'f', 'a', 'e1'), flow('f', 'b'), flow('b', 'e2'), flow('mb', 'e3')],
    messages: ['M'],
  });
  const tgt = target(
    process({
      elements: [
        start('s'),
        and('f'),
        serviceTask('a'),
        serviceTask('b'),
        boundary('mb', 'b', message('M')),
        boundary('mb2', 'a', message('M')),
        end('e1'),
        end('e2'),
        end('e3'),
        end('e4'),
      ],
      flows: [...chain('s', 'f', 'a', 'e1'), flow('f', 'b'), flow('b', 'e2'), flow('mb', 'e3'), flow('mb2', 'e4')],
      messages: ['M'],
    }),
  );
  const state = run(src);
  const base = [
    { sourceElementId: 'a', targetElementId: 'a' },
    { sourceElementId: 'b', targetElementId: 'b' },
  ];
  assert.deepEqual(migrationProblems(src, state, { targetIrSha256: 'target-sha', mappings: [...base, { sourceElementId: 'mb', targetElementId: 'mb' }] }, tgt), [
    "catch event 'mb' cannot be detached from 'a' (target 'mb')",
  ]);
  assert.deepEqual(migrationProblems(src, state, { targetIrSha256: 'target-sha', mappings: base }, tgt), [
    "a subscription for message 'M' would be closed and re-created at 'mb2'; map the source catch event to it",
  ]);
  const plan = { targetIrSha256: 'target-sha', mappings: [...base, { sourceElementId: 'mb', targetElementId: 'mb2' }] };
  assert.deepEqual(migrationProblems(src, state, plan, tgt), []);
  const result = step(src, state, { type: 'migrate', plan, target: tgt }, env);
  const subs = Object.values(result.state.triggers).map((t) => `${t.elementId}@${result.state.instances[t.ownerKey].elementId}`);
  assert.deepEqual(subs.sort(), ['mb2@a', 'mb@b']);
});

test('migration: tokens waiting at a joining gateway need the gateway mapped and arrive at the target gateway', () => {
  const src = process({
    elements: [start('s'), and('f'), serviceTask('a'), serviceTask('b'), and('j'), end('e')],
    flows: [...chain('s', 'f'), flow('f', 'a'), flow('f', 'b'), flow('a', 'j', { id: 'a-j' }), flow('b', 'j', { id: 'b-j' }), flow('j', 'e')],
  });
  const tgt = target(
    process({
      elements: [start('s'), and('f'), serviceTask('a'), serviceTask('b'), and('j2'), end('e')],
      flows: [...chain('s', 'f'), flow('f', 'a'), flow('f', 'b'), flow('a', 'j2', { id: 'a-j' }), flow('b', 'j2', { id: 'b-j' }), flow('j2', 'e')],
    }),
  );
  let state = run(src);
  state = step(src, state, { type: 'jobCompleted', jobKey: Object.keys(state.jobs).find((k) => state.instances[state.jobs[k]].elementId === 'a'), payload: {} }, env).state;
  assert.deepEqual(state.instances[PI].joins, { j: { 'a-j': 1 } });
  const base = [{ sourceElementId: 'b', targetElementId: 'b' }];
  assert.deepEqual(migrationProblems(src, state, { targetIrSha256: 'target-sha', mappings: base }, tgt), ["joining gateway 'j' has waiting tokens and needs a mapping"]);
  const plan = { targetIrSha256: 'target-sha', mappings: [...base, { sourceElementId: 'j', targetElementId: 'j2' }] };
  state = step(src, state, { type: 'migrate', plan, target: tgt }, env).state;
  assert.deepEqual(state.instances[PI].joins, { j2: { 'a-j': 1 } });
  state = step(tgt, state, { type: 'jobCompleted', jobKey: Object.keys(state.jobs)[0], payload: {} }, env).state;
  assert.equal(state.status, 'completed');
});

test('migration: a job worker user task becomes a native user task; its job ends', () => {
  const src = process({ elements: [start('s'), task('u', { taskType: 'user', binding: job('approve') }), end('e')], flows: chain('s', 'u', 'e') });
  const tgt = target(process({ elements: [start('s'), userTask('u'), end('e')], flows: chain('s', 'u', 'e') }));
  const state = run(src);
  const jobKey = Object.keys(state.jobs)[0];
  const result = step(src, state, { type: 'migrate', plan: { targetIrSha256: 'target-sha', mappings: [{ sourceElementId: 'u', targetElementId: 'u' }] }, target: tgt }, env);
  assert.ok(result.commands.some((c) => c.type === 'cancelJob' && c.jobKey === jobKey));
  assert.ok(result.commands.some((c) => c.type === 'createUserTask' && c.task.elementId === 'u'));
  assert.deepEqual(result.state.jobs, {});
  assert.equal(Object.keys(result.state.userTasks).length, 1);
});

test('migration: an event subprocess added in the target opens its start subscription on the scope', () => {
  const tgt = target(
    process({
      elements: [start('s'), serviceTask('w'), end('e'), eventSubProcess('es'), ...inside('es', start('es0', message('M'), { interrupting: false }), end('es1'))],
      flows: [...chain('s', 'w', 'e'), ...chain('es0', 'es1')],
      messages: ['M'],
    }),
  );
  const result = step(
    oneJob,
    run(oneJob),
    { type: 'migrate', plan: { targetIrSha256: 'target-sha', mappings: [{ sourceElementId: 'w', targetElementId: 'w' }] }, target: tgt },
    env,
  );
  const opened = result.commands.filter((c) => c.type === 'openSubscription').map((c) => `${c.subscription.elementId}@${c.subscription.elementInstanceKey}`);
  assert.deepEqual(opened, [`es0@${PI}`]);
});

test('migration and modification of a finished instance are refused', () => {
  const state = step(oneJob, run(oneJob), { type: 'cancel' }, env).state;
  assert.deepEqual(modificationProblems(oneJob, state, { activate: [{ elementId: 'w' }] }), ['the process instance is not active']);
  assert.deepEqual(migrationProblems(oneJob, state, { targetIrSha256: oneJob.sha256, mappings: [] }, oneJob), ['the process instance is not active']);
});
