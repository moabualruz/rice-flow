import assert from 'node:assert/strict';
import test from 'node:test';
import { adHocProblems, initialState, step } from '../src/index.ts';
import { adHocCases } from './corpus/adhoc-cases.mjs';
import { DEFAULT_KEY, DEFAULT_NOW, runCase } from './corpus/runner.mjs';
import { testEvaluator } from './support/feel.mjs';
import { adHocSubProcess, chain, end, inside, process, serviceTask, start } from './support/ir.mjs';

for (const testCase of adHocCases) {
  test(`${testCase.id} (${testCase.clause})`, () => {
    const { problems } = runCase(testCase);
    assert.deepEqual(problems, []);
  });
}

const env = { now: DEFAULT_NOW, feel: testEvaluator };
const sequential = process({
  elements: [start('s'), adHocSubProcess('ah', { ordering: 'sequential', completionCondition: 'done = true' }), ...inside('ah', serviceTask('a'), serviceTask('b')), end('e')],
  flows: chain('s', 'ah', 'e'),
});

test('selections are refused when they break the ordering, name the wrong elements or come after the condition held', () => {
  let { state } = step(sequential, initialState(), { type: 'start', variables: { done: false }, key: DEFAULT_KEY }, env);
  const ah = Object.values(state.instances).find((i) => i.elementId === 'ah').key;
  assert.deepEqual(adHocProblems(sequential, state, ah, []), ['the selection is empty']);
  assert.deepEqual(adHocProblems(sequential, state, ah, ['a', 'b']), ["'ah' is sequential: select one activity at a time"]);
  assert.deepEqual(adHocProblems(sequential, state, ah, ['e']), ["'e' is not an activity of 'ah' that can be selected"]);
  assert.deepEqual(adHocProblems(sequential, state, 'nope', ['a']), ["'nope' is not a running ad hoc subprocess instance"]);
  const refused = step(sequential, state, { type: 'activateElements', elementInstanceKey: ah, elements: ['a', 'b'] }, env);
  assert.deepEqual(refused.commands, []);
  state = step(sequential, state, { type: 'activateElements', elementInstanceKey: ah, elements: ['a'], variables: { note: 1 } }, env).state;
  assert.deepEqual(adHocProblems(sequential, state, ah, ['b']), ["'ah' is sequential and an activity is still running"]);
  assert.deepEqual(adHocProblems(sequential, state, ah, ['b'], false, true), []);
  assert.equal(state.variables[ah].note.value, 1);
  const replaced = step(sequential, state, { type: 'activateElements', elementInstanceKey: ah, elements: ['b'], cancelRemainingInstances: true }, env);
  assert.ok(replaced.commands.some((c) => c.type === 'cancelJob'));
  assert.equal(Object.values(replaced.state.instances).filter((i) => i.parentKey === ah).length, 1);
  assert.equal(Object.values(replaced.state.instances).find((i) => i.parentKey === ah)?.elementId, 'b');
  state = replaced.state;
  const job = Object.keys(state.jobs)[0];
  state = step(sequential, state, { type: 'jobCompleted', jobKey: job, payload: { variables: { done: true } } }, env).state;
  assert.equal(state.status, 'completed');
  assert.deepEqual(adHocProblems(sequential, state, ah, ['b']), [`'${ah}' is not a running ad hoc subprocess instance`]);
});

test('invalid active elements on entry raise an incident', () => {
  const ir = process({
    elements: [start('s'), adHocSubProcess('ah', { activeElements: '["zzz"]' }), ...inside('ah', serviceTask('a')), end('e')],
    flows: chain('s', 'ah', 'e'),
  });
  const { commands } = step(ir, initialState(), { type: 'start', variables: {}, key: DEFAULT_KEY }, env);
  assert.equal(commands.find((c) => c.type === 'raiseIncident')?.incident.elementId, 'ah');
});
