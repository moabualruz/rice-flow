// Reducer behavior outside the trace corpus: dedupe, key blocks, variables, timers, views.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canDeliver,
  EngineFault,
  elementInstances,
  initialState,
  KEY_REQUEST_COUNT,
  nextCycle,
  parseDuration,
  scheduleTimer,
  step,
  tokens,
  visibleVariables,
} from '../src/index.ts';
import { DEFAULT_KEY, DEFAULT_NOW, execute } from './corpus/runner.mjs';
import { testEvaluator } from './support/feel.mjs';
import {
  and,
  boundary,
  callActivity,
  catchEvent,
  chain,
  end,
  eventGateway,
  feel,
  flow,
  io,
  message,
  multiInstance,
  process,
  receiveTask,
  serviceTask,
  start,
  task,
  throwEvent,
  timer,
} from './support/ir.mjs';

const env = { now: DEFAULT_NOW, feel: testEvaluator };
const PI = DEFAULT_KEY.start;
const oneJob = process({ elements: [start('s'), serviceTask('w'), end('e')], flows: chain('s', 'w', 'e') });

test('an input id seen before is ignored, so redelivered inputs are idempotent', () => {
  const started = step(oneJob, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY, inputId: 'in-1' }, env);
  const again = step(oneJob, started.state, { type: 'start', variables: {}, key: DEFAULT_KEY, inputId: 'in-1' }, env);
  assert.equal(again.state, started.state);
  assert.deepEqual(again.commands, []);
  const jobKey = Object.keys(started.state.jobs)[0];
  const done = step(oneJob, started.state, { type: 'jobCompleted', jobKey, payload: {}, inputId: 'in-2' }, env);
  assert.equal(done.state.status, 'completed');
  assert.deepEqual(done.state.dedupe, ['in-1', 'in-2']);
  const twice = step(oneJob, done.state, { type: 'jobCompleted', jobKey, payload: {}, inputId: 'in-2' }, env);
  assert.deepEqual(twice.commands, []);
});

test('keys come from the block; a low block requests more and an exhausted block faults', () => {
  const small = { start: '100', end: '110' };
  const { state, commands } = step(oneJob, initialState(), { type: 'start', variables: {}, key: small }, env);
  assert.equal(state.processInstanceKey, '100');
  assert.ok(commands.some((c) => c.type === 'requestKeys' && c.count === KEY_REQUEST_COUNT));
  assert.ok(Object.keys(state.instances).every((k) => BigInt(k) >= 100n && BigInt(k) < 110n));
  const refilled = step(oneJob, state, { type: 'keys', key: { start: '5000', end: '9000' } }, env).state;
  assert.equal(refilled.keys.next, '5000');
  assert.equal(refilled.keys.requested, false);
  assert.throws(() => step(oneJob, initialState(), { type: 'start', variables: { a: 1, b: 2 }, key: { start: '1', end: '4' } }, env), EngineFault);
});

test('element instance keys, job keys and projection sequences are strictly increasing', () => {
  const first = step(oneJob, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY }, env);
  const second = step(oneJob, first.state, { type: 'jobCompleted', jobKey: Object.keys(first.state.jobs)[0], payload: {} }, env);
  assert.equal(second.state.status, 'completed');
  const records = [...first.commands, ...second.commands].filter((c) => c.type === 'project').flatMap((c) => c.records);
  const sequences = records.map((r) => r.sequence);
  assert.deepEqual(
    sequences,
    sequences.map((_, i) => i + 1),
  );
  const activated = records.filter((r) => r.valueType === 'elementInstance' && r.intent === 'activated').map((r) => BigInt(r.key));
  assert.deepEqual(
    activated,
    [...activated].sort((a, b) => (a < b ? -1 : 1)),
  );
  assert.ok(execute(oneJob, [{ type: 'start', variables: {} }]).state.status === 'active');
});

test('setVariables propagates to the defining scope, or writes locally when asked', () => {
  const ir = process({ elements: [start('s'), serviceTask('w', 'w', { io: io({ inputs: { local: '1' } }) }), end('e')], flows: chain('s', 'w', 'e') });
  let { state } = step(ir, initialState(), { type: 'start', variables: { a: 1 }, key: DEFAULT_KEY }, env);
  const wKey = Object.values(state.instances).find((i) => i.elementId === 'w').key;
  state = step(ir, state, { type: 'setVariables', scopeKey: wKey, variables: { a: 2, local: 5, fresh: 3 } }, env).state;
  assert.deepEqual(visibleVariables(state), { a: 2, fresh: 3 });
  assert.deepEqual(visibleVariables(state, wKey), { a: 2, fresh: 3, local: 5 });
  state = step(ir, state, { type: 'setVariables', scopeKey: wKey, variables: { a: 9 }, local: true }, env).state;
  assert.equal(visibleVariables(state).a, 2);
  assert.equal(visibleVariables(state, wKey).a, 9);
});

test('prototype names are variables with stable keys across steps and scope propagation', () => {
  const variables = { constructor: 'builder', amount: 42, ['__proto__']: { x: 1 }, toString: 'text' };
  const ir = process({ elements: [start('s'), serviceTask('w', 'w', { io: io({ inputs: { local: '1' } }) }), end('e')], flows: chain('s', 'w', 'e') });
  const first = step(ir, initialState(), { type: 'start', variables, key: DEFAULT_KEY }, env);
  const job = first.commands.find((c) => c.type === 'scheduleJob').job;
  assert.deepEqual(job.variables, { ...variables, local: 1 });
  assert.deepEqual(Object.keys(job.variables), [...Object.keys(variables), 'local']);
  const records = (result) =>
    result.commands
      .filter((c) => c.type === 'project')
      .flatMap((c) => c.records)
      .filter((r) => r.valueType === 'variable' && r.scopeKey === PI);
  const created = records(first);
  assert.deepEqual(
    created.map((r) => r.value.name),
    Object.keys(variables),
  );
  assert.ok(created.every((r) => r.intent === 'created' && BigInt(r.key) > 0n));
  assert.equal(new Set(created.map((r) => r.key)).size, created.length);
  const changed = { constructor: 'other', amount: 7, ['__proto__']: null, toString: 'new' };
  const next = step(ir, first.state, { type: 'setVariables', scopeKey: job.elementInstanceKey, variables: changed }, env);
  assert.deepEqual(
    records(next).map((r) => [r.intent, r.key]),
    created.map((r) => ['updated', r.key]),
  );
  assert.deepEqual(visibleVariables(first.state), variables);
  assert.deepEqual(visibleVariables(next.state), changed);
  const local = step(ir, next.state, { type: 'setVariables', scopeKey: job.elementInstanceKey, variables, local: true }, env);
  assert.deepEqual(visibleVariables(local.state, job.elementInstanceKey), { ...variables, local: 1 });
  assert.deepEqual(visibleVariables(local.state), changed);
});

test('data objects and dotted mappings keep prototype names as own values', () => {
  const mapping = io({ inputs: { '__proto__.next': '2' }, outputs: { ['__proto__']: '3' } });
  const ir = process({
    elements: [start('s'), serviceTask('w', 'w', { io: mapping }), end('e')],
    flows: chain('s', 'w', 'e'),
    dataObjects: [{ id: 'd', variable: 'constructor', isCollection: true }],
  });
  const first = step(ir, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY }, env);
  const job = first.commands.find((c) => c.type === 'scheduleJob').job;
  assert.deepEqual(job.variables, { constructor: [], ['__proto__']: { next: 2 } });
  const done = step(ir, first.state, { type: 'jobCompleted', jobKey: job.jobKey, payload: {} }, env);
  assert.deepEqual(done.commands.find((c) => c.type === 'complete').variables, { constructor: [], ['__proto__']: 3 });
});

test('data objects of a scope become variables of that scope, keeping a value the start supplies', () => {
  const ir = process({
    elements: [start('s'), end('e')],
    flows: chain('s', 'e'),
    dataObjects: [
      { id: 'd1', variable: 'order' },
      { id: 'd2', variable: 'items', isCollection: true },
    ],
  });
  const { commands } = step(ir, initialState(), { type: 'start', variables: { order: { status: 'new' } }, key: DEFAULT_KEY }, env);
  const done = commands.find((c) => c.type === 'complete');
  assert.deepEqual(done.variables, { order: { status: 'new' }, items: [] });
});

test('a cron timer cycle fires at its next occurrence; an invalid one raises an incident instead of failing the step', () => {
  const ir = process({ elements: [start('s'), catchEvent('t', timer('cycle', '0 0 * * *')), end('e')], flows: chain('s', 't', 'e') });
  const started = step(ir, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY }, env);
  assert.equal(started.commands.find((c) => c.type === 'startTimer')?.at, '2026-01-02T00:00:00.000Z');
  const timerId = Object.keys(started.state.triggers)[0];
  assert.equal(step(ir, started.state, { type: 'timerFired', timerId }, env).state.status, 'completed');
  const bad = process({ elements: [start('s'), catchEvent('t', timer('cycle', '0 0 32 * *')), end('e')], flows: chain('s', 't', 'e') });
  const incident = step(bad, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY }, env).commands.find((c) => c.type === 'raiseIncident');
  assert.equal(incident.incident.errorType, 'EXTRACT_VALUE_ERROR');
});

test('a non-interrupting cron boundary re-arms at each next occurrence until its activity ends', () => {
  const ir = process({
    elements: [
      start('s'),
      serviceTask('w'),
      boundary('tick', 'w', { type: 'timer', timer: { kind: 'cycle', value: '0 9 * * MON-FRI', syntax: 'cron' } }, { interrupting: false }),
      end('e'),
      end('te'),
    ],
    flows: [...chain('s', 'w', 'e'), flow('tick', 'te')],
  });
  let { state, commands } = step(ir, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY }, env);
  assert.equal(commands.find((c) => c.type === 'startTimer')?.at, '2026-01-01T09:00:00.000Z');
  const first = Object.values(state.triggers).find((t) => t.kind === 'timer').id;
  ({ state, commands } = step(ir, state, { type: 'timerFired', timerId: first }, { ...env, now: '2026-01-01T09:00:00.000Z' }));
  assert.equal(commands.find((c) => c.type === 'startTimer')?.at, '2026-01-02T09:00:00.000Z');
  assert.deepEqual(scheduleTimer('cycle', '0 0 * * *', DEFAULT_NOW), { ok: true, schedule: { at: '2026-01-02T00:00:00.000Z', cycle: { remaining: -1, period: '0 0 * * *' } } });
  assert.deepEqual(nextCycle('2026-01-02T00:00:00.000Z', { remaining: -1, period: '0 0 * * *' }), {
    at: '2026-01-03T00:00:00.000Z',
    cycle: { remaining: -1, period: '0 0 * * *' },
  });
});

test('canDeliver rejects a message whose subscription closed (event gateway lost to its timer)', () => {
  const ir = process({
    elements: [start('s'), eventGateway('g'), catchEvent('m', message('M')), catchEvent('t', timer('duration', 'PT1S')), end('e1'), end('e2')],
    flows: [flow('s', 'g'), flow('g', 'm'), flow('g', 't'), flow('m', 'e1'), flow('t', 'e2')],
    messages: ['M'],
  });
  let { state } = step(ir, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY }, env);
  const sub = Object.values(state.triggers).find((t) => t.kind === 'message');
  const tim = Object.values(state.triggers).find((t) => t.kind === 'timer');
  assert.equal(canDeliver(state, sub.id), true);
  state = step(ir, state, { type: 'timerFired', timerId: tim.id }, env).state;
  assert.equal(canDeliver(state, sub.id), false);
  const late = step(ir, state, { type: 'message', subscriptionId: sub.id, messageKey: '1', variables: {} }, env);
  assert.deepEqual(late.commands, []);
});

test('views: tokens and element instances', () => {
  const { state } = step(oneJob, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY }, env);
  assert.deepEqual(
    tokens(state).map((t) => t.elementId),
    ['w'],
  );
  assert.deepEqual(
    elementInstances(state).map((i) => [i.elementId, i.parentKey]),
    [
      ['p', null],
      ['w', PI],
    ],
  );
});

test('ISO 8601 durations, dates and cycles', () => {
  assert.deepEqual(parseDuration('P1Y2M3DT4H5M6.5S'), { negative: false, years: 1, months: 2, days: 3, milliseconds: 14_706_500 });
  assert.deepEqual(parseDuration('P2W'), { negative: false, years: 0, months: 0, days: 14, milliseconds: 0 });
  assert.equal(parseDuration('P'), undefined);
  assert.equal(parseDuration('PT'), undefined);
  assert.equal(parseDuration('1H'), undefined);
  const at = (type, value, now = DEFAULT_NOW) => scheduleTimer(type, value, now);
  assert.deepEqual(at('duration', 'P1M', '2026-01-31T00:00:00Z'), { ok: true, schedule: { at: '2026-02-28T00:00:00.000Z' } });
  assert.deepEqual(at('date', '2026-05-01T12:00:00'), { ok: true, schedule: { at: '2026-05-01T12:00:00.000Z' } });
  assert.deepEqual(at('cycle', 'R3/PT10M'), { ok: true, schedule: { at: '2026-01-01T00:10:00.000Z', cycle: { remaining: 2, period: 'PT10M' } } });
  assert.deepEqual(at('cycle', 'R/2026-02-01T00:00:00Z/P1D'), { ok: true, schedule: { at: '2026-02-01T00:00:00.000Z', cycle: { remaining: -1, period: 'P1D' } } });
  assert.equal(at('cycle', 'R0/PT1M').ok, false);
  assert.equal(at('duration', 5).ok, false);
  assert.deepEqual(nextCycle('2026-01-01T00:10:00.000Z', { remaining: 2, period: 'PT10M' }), { at: '2026-01-01T00:20:00.000Z', cycle: { remaining: 1, period: 'PT10M' } });
  assert.equal(nextCycle('2026-01-01T00:10:00.000Z', { remaining: 0, period: 'PT10M' }), undefined);
});

test('a child instance keeps the process instance key its parent allocated', () => {
  const { state } = step(oneJob, initialState(), { type: 'start', variables: {}, key: { start: '500', end: '600' }, processInstanceKey: '42' }, env);
  assert.equal(state.processInstanceKey, '42');
  assert.equal(state.instances['42'].role, 'process');
  assert.ok(Object.keys(state.jobs).every((k) => BigInt(k) >= 500n && BigInt(k) < 600n));
});

test('engine options are fixed at start: a later start cannot change them', () => {
  const first = step(oneJob, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY, options: { terminateEndEvent: 'terminate' } }, env).state;
  assert.deepEqual(first.options, { terminateEndEvent: 'terminate' });
  const again = step(oneJob, first, { type: 'start', variables: {}, key: DEFAULT_KEY, options: { terminateEndEvent: 'complete' } }, env).state;
  assert.deepEqual(again.options, { terminateEndEvent: 'terminate' });
  assert.deepEqual(initialState().options, {});
});

test('expression evaluators see the evaluating scope local variables apart from the visible ones', () => {
  const seen = [];
  const spy = {
    evaluate(program, context) {
      if (program.source === 'probe') seen.push({ variables: context.variables, local: context.local });
      return testEvaluator.evaluate(program, context);
    },
  };
  const ir = process({
    elements: [start('s'), serviceTask('w', 'w', { io: io({ inputs: { mine: '1', probed: 'probe' }, outputs: { after: 'probe' } }) }), end('e')],
    flows: chain('s', 'w', 'e'),
  });
  const started = step(ir, initialState(), { type: 'start', variables: { outer: 2, probe: 'x' }, key: DEFAULT_KEY }, { now: DEFAULT_NOW, feel: spy }).state;
  step(ir, started, { type: 'jobCompleted', jobKey: Object.keys(started.jobs)[0], payload: {} }, { now: DEFAULT_NOW, feel: spy });
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0].local, {});
  assert.deepEqual(seen[0].variables, { outer: 2, probe: 'x', mine: 1 });
  // At completion the task's own scope holds its input mappings; the process variables stay outside `local`.
  assert.deepEqual(seen[1].local, { mine: 1, probed: 'x' });
  assert.equal(seen[1].variables.outer, 2);
});

test('a send task with a message and no binding publishes the message and completes (plan C5)', () => {
  const sendTask = { kind: 'task', id: 'send', scope: 'p', taskType: 'send', io: { inputs: [], outputs: [] }, message: 'm' };
  const ir = process({ elements: [start('s'), sendTask, end('e')], flows: chain('s', 'send', 'e'), messages: [{ id: 'm', name: 'orderShipped' }] });
  const { commands } = step(ir, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY }, env);
  assert.equal(commands.find((c) => c.type === 'publishMessage')?.payload.name, 'orderShipped');
  assert.ok(commands.some((c) => c.type === 'complete'));
});

test('byLanguage resolves a variable reference by name, null when unset, without any language (#57)', async () => {
  const { byLanguage } = await import('../src/index.ts');
  const evaluator = byLanguage({ feel: { evaluate: () => ({ ok: false, message: 'not FEEL' }) } });
  const program = { kind: 'variable', source: 'DataOutput_ID-ee74' };
  assert.deepEqual(evaluator.evaluate(program, { variables: { 'DataOutput_ID-ee74': { x: 1 } }, now: DEFAULT_NOW }), { ok: true, value: { x: 1 } });
  assert.deepEqual(evaluator.evaluate(program, { variables: {}, now: DEFAULT_NOW }), { ok: true, value: null });
});

test('every taken sequence flow is projected with its flow id, source instance, scope and time', () => {
  const first = step(oneJob, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY }, env);
  const second = step(oneJob, first.state, { type: 'jobCompleted', jobKey: Object.keys(first.state.jobs)[0], payload: {} }, env);
  const flows = [...first.commands, ...second.commands]
    .filter((c) => c.type === 'project')
    .flatMap((c) => c.records)
    .filter((r) => r.valueType === 'sequenceFlow');
  assert.deepEqual(
    flows.map((r) => [r.intent, r.elementId, r.scopeKey, r.value]),
    [
      ['taken', 's->w', PI, { sourceElementId: 's', targetElementId: 'w', takenAt: DEFAULT_NOW }],
      ['taken', 'w->e', PI, { sourceElementId: 'w', targetElementId: 'e', takenAt: DEFAULT_NOW }],
    ],
  );
  assert.equal(new Set(flows.map((r) => r.key)).size, 2);
  assert.ok(flows.every((r) => /^\d+$/.test(r.key) && /^\d+$/.test(r.elementInstanceKey)));
});

test('IoParameter scope local reads only local on inputs and writes only local on outputs (#88)', () => {
  const ir = process({
    elements: [
      start('s'),
      callActivity('c', 'child', {
        loop: multiInstance({ inputCollection: '[2]', inputElement: 'item' }),
        propagate: {
          inputs: [{ target: 'inVal', source: feel('item * 10'), scope: 'local' }],
          outputs: [
            { target: 'temp', source: feel('outVal'), scope: 'local' },
            { target: 'final', source: feel('temp + 1') },
          ],
          propagateAll: { toChild: false, toParent: false },
        },
      }),
      end('e'),
    ],
    flows: chain('s', 'c', 'e'),
  });
  const started = step(ir, initialState(), { type: 'start', variables: { outer: 5 }, key: DEFAULT_KEY }, env);
  const startChild = started.commands.find((c) => c.type === 'startChild');
  assert.deepEqual(startChild.child.variables, { inVal: 20 });
  const done = step(ir, started.state, { type: 'childCompleted', childKey: startChild.child.childKey, payload: { variables: { outVal: 100 } } }, env);
  assert.equal(done.state.status, 'completed');
  const complete = done.commands.find((c) => c.type === 'complete');
  assert.deepEqual(complete.variables, { outer: 5, final: 101 });

  // An input with scope: 'local' cannot read an outer variable.
  const blocked = process({
    elements: [
      start('s'),
      callActivity('c', 'child', {
        propagate: {
          inputs: [{ target: 'inVal', source: feel('outer'), scope: 'local' }],
          outputs: [],
          propagateAll: { toChild: false, toParent: false },
        },
      }),
      end('e'),
    ],
    flows: chain('s', 'c', 'e'),
  });
  const failed = step(
    blocked,
    initialState(),
    { type: 'start', variables: { outer: 5 }, key: DEFAULT_KEY },
    {
      now: DEFAULT_NOW,
      feel: {
        evaluate(program, context) {
          if (!Object.hasOwn(context.variables, program.source)) return { ok: false, message: `missing ${program.source}` };
          return testEvaluator.evaluate(program, context);
        },
      },
    },
  );
  assert.equal(failed.commands.find((c) => c.type === 'raiseIncident')?.incident.errorType, 'IO_MAPPING_ERROR');
});

test('message and signal catch events with no reference arm no subscription and never trigger (#48, #61)', () => {
  const emptyCatch = process({
    elements: [
      start('s'),
      eventGateway('g'),
      catchEvent('mc', { type: 'message' }),
      catchEvent('sc', { type: 'signal' }),
      catchEvent('t', timer('duration', 'PT1S')),
      end('e1'),
      end('e2'),
      end('e3'),
    ],
    flows: [flow('s', 'g'), flow('g', 'mc'), flow('g', 'sc'), flow('g', 't'), flow('mc', 'e1'), flow('sc', 'e2'), flow('t', 'e3')],
  });
  const started = step(emptyCatch, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY }, env);
  assert.equal(
    started.commands.some((c) => c.type === 'raiseIncident'),
    false,
  );
  assert.equal(
    started.commands.some((c) => c.type === 'openSubscription'),
    false,
  );
  const timerId = Object.values(started.state.triggers).find((t) => t.kind === 'timer').id;
  const done = step(emptyCatch, started.state, { type: 'timerFired', timerId }, env);
  assert.equal(done.state.status, 'completed');

  const standaloneSignal = process({ elements: [start('s'), catchEvent('sc', { type: 'signal' }), end('e')], flows: chain('s', 'sc', 'e') });
  const waiting = step(standaloneSignal, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY }, env);
  assert.equal(
    waiting.commands.some((c) => c.type === 'raiseIncident'),
    false,
  );
  assert.deepEqual(Object.keys(waiting.state.triggers), []);
  assert.equal(waiting.state.status, 'active');
});

test('message and signal throw events with no reference complete without publishing or throwing (#48, #61)', () => {
  const ir = process({
    elements: [start('s'), throwEvent('mt', { type: 'message' }), throwEvent('st', { type: 'signal' }), end('e', { type: 'message' })],
    flows: chain('s', 'mt', 'st', 'e'),
  });
  const res = step(ir, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY }, env);
  assert.equal(res.state.status, 'completed');
  assert.equal(
    res.commands.some((c) => c.type === 'raiseIncident' || c.type === 'publishMessage' || c.type === 'throwSignal'),
    false,
  );

  const signalEnd = process({ elements: [start('s'), end('e', { type: 'signal' })], flows: chain('s', 'e') });
  const res2 = step(signalEnd, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY }, env);
  assert.equal(res2.state.status, 'completed');
  assert.equal(
    res2.commands.some((c) => c.type === 'raiseIncident' || c.type === 'throwSignal'),
    false,
  );

  const badMsgBase = process({
    elements: [start('s'), throwEvent('mt', { type: 'message', message: 'missing' }), end('e')],
    flows: chain('s', 'mt', 'e'),
    messages: ['missing'],
  });
  const badMsg = { ...badMsgBase, messages: [] };
  const incMsg = step(badMsg, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY }, env).commands.find((c) => c.type === 'raiseIncident');
  assert.equal(incMsg?.incident.errorType, 'EXTRACT_VALUE_ERROR');

  const badSigBase = process({
    elements: [start('s'), catchEvent('sc', { type: 'signal', signal: 'missing' }), end('e')],
    flows: chain('s', 'sc', 'e'),
    signals: ['missing'],
  });
  const badSig = { ...badSigBase, signals: [] };
  const incSig = step(badSig, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY }, env).commands.find((c) => c.type === 'raiseIncident');
  assert.equal(incSig?.incident.errorType, 'EXTRACT_VALUE_ERROR');
});

test('receive task without messageRef waits without subscription, allows boundary and parallel completion, and preserves unknown message error (#48, #61)', () => {
  const standalone = process({
    elements: [start('s'), receiveTask('wait'), end('e')],
    flows: chain('s', 'wait', 'e'),
  });
  const waiting = step(standalone, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY }, env);
  assert.equal(
    waiting.commands.some((c) => c.type === 'raiseIncident' || c.type === 'openSubscription'),
    false,
  );
  assert.deepEqual(Object.keys(waiting.state.triggers), []);
  assert.equal(waiting.state.status, 'active');
  const waitInstance = Object.values(waiting.state.instances).find((i) => i.elementId === 'wait');
  assert.equal(waitInstance?.status, 'waiting');
  assert.deepEqual(waitInstance?.wait, { kind: 'event' });

  const withBoundary = process({
    elements: [start('s'), receiveTask('wait'), boundary('bt', 'wait', timer('duration', 'PT1S')), end('e1'), end('e2')],
    flows: [flow('s', 'wait'), flow('wait', 'e1'), flow('bt', 'e2')],
  });
  const armedBoundary = step(withBoundary, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY }, env);
  assert.equal(
    armedBoundary.commands.some((c) => c.type === 'raiseIncident' || c.type === 'openSubscription'),
    false,
  );
  const timerId = Object.values(armedBoundary.state.triggers).find((t) => t.kind === 'timer').id;
  const timedOut = step(withBoundary, armedBoundary.state, { type: 'timerFired', timerId }, env);
  assert.equal(timedOut.state.status, 'completed');

  const withSibling = process({
    elements: [start('s'), and('fork'), receiveTask('wait'), task('sibling'), end('e1'), end('e2')],
    flows: [flow('s', 'fork'), flow('fork', 'wait'), flow('fork', 'sibling'), flow('wait', 'e1'), flow('sibling', 'e2')],
  });
  const parallel = step(withSibling, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY }, env);
  assert.equal(
    parallel.commands.some((c) => c.type === 'raiseIncident' || c.type === 'openSubscription'),
    false,
  );
  const parallelRecords = parallel.commands.filter((c) => c.type === 'project').flatMap((c) => c.records);
  assert.equal(
    parallelRecords.some((r) => r.valueType === 'elementInstance' && r.elementId === 'sibling' && r.intent === 'completed'),
    true,
  );
  assert.equal(
    parallelRecords.some((r) => r.valueType === 'elementInstance' && r.elementId === 'e2' && r.intent === 'completed'),
    true,
  );
  const parallelWait = Object.values(parallel.state.instances).find((i) => i.elementId === 'wait');
  assert.equal(parallelWait?.status, 'waiting');
  assert.equal(parallel.state.status, 'active');

  const badReceiveBase = process({
    elements: [start('s'), receiveTask('wait', 'missing'), end('e')],
    flows: chain('s', 'wait', 'e'),
    messages: ['missing'],
  });
  const badReceive = { ...badReceiveBase, messages: [] };
  const incReceive = step(badReceive, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY }, env).commands.find((c) => c.type === 'raiseIncident');
  assert.equal(incReceive?.incident.errorType, 'EXTRACT_VALUE_ERROR');
});
