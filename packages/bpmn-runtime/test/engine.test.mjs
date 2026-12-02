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
import { catchEvent, chain, end, eventGateway, flow, io, message, process, serviceTask, start, timer } from './support/ir.mjs';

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

test('an invalid timer raises an incident instead of failing the step', () => {
  const ir = process({ elements: [start('s'), catchEvent('t', timer('cycle', '0 0 * * *')), end('e')], flows: chain('s', 't', 'e') });
  const { commands } = step(ir, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY }, env);
  const incident = commands.find((c) => c.type === 'raiseIncident');
  assert.equal(incident.incident.errorType, 'EXTRACT_VALUE_ERROR');
  assert.match(incident.incident.errorMessage, /unsupported timer cycle/);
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

test('a send task with a message and no binding publishes the message and completes (plan C5)', () => {
  const sendTask = { kind: 'task', id: 'send', scope: 'p', taskType: 'send', io: { inputs: [], outputs: [] }, message: 'm' };
  const ir = process({ elements: [start('s'), sendTask, end('e')], flows: chain('s', 'send', 'e'), messages: [{ id: 'm', name: 'orderShipped' }] });
  const { commands } = step(ir, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY }, env);
  assert.equal(commands.find((c) => c.type === 'publishMessage')?.payload.name, 'orderShipped');
  assert.ok(commands.some((c) => c.type === 'complete'));
});
