import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { testEvaluator } from '../../bpmn-runtime/test/support/feel.mjs';
import { chain, end, job, process, serviceTask, start, userTask } from '../../bpmn-runtime/test/support/ir.mjs';
import { handlers, jobOptions, prepare } from './support/workflow.mjs';

const hook = registerHooks({
  resolve(name, context, next) {
    if (name === '@temporalio/workflow' && context.parentURL.endsWith('/workflow/process-instance.js')) return next(new URL('./support/workflow.mjs', import.meta.url).href);
    return next(name);
  },
});
const { createBpmnProcessInstance } = await import('../dist/workflow/process-instance.js');
hook.deregister();

const model = (sha256, ...tasks) => ({
  ...process({ elements: [start('s'), ...tasks, end('e')], flows: chain('s', ...tasks.map((t) => t.id), 'e') }),
  sha256,
});
const run = (maxUpdatesPerRun, jobTimeout) =>
  createBpmnProcessInstance({ feel: testEvaluator, limits: { maxUpdatesPerRun }, jobTimeout })({
    definitionKey: '1',
    irSha256: 'v1',
    processDefinitionVersion: 1,
    variables: {},
    keyBlock: { start: '100', end: '100000' },
  }).catch((next) => {
    if (!next.resumed) throw next;
    return next.resumed;
  });

for (const [mode, activity, attempts] of [
  ['native', 'pay', 3],
  ['job', 'rf.job', 1],
]) {
  test(`jobTimeout bounds the entire ${activity} activity and each attempt`, async () => {
    const task = serviceTask('task', 'pay', { binding: job('pay', { mode, retries: 3 }) });
    prepare({ 1: model('v1', task) }, [() => handlers.get('setVariables').run({ inputId: 'update', scopeKey: '100', variables: {} })]);
    await run(1, '10 seconds');
    const options = jobOptions.get(activity);
    assert.equal(options.retry.maximumAttempts, attempts);
    assert.equal(options.startToCloseTimeout, '10 seconds');
    assert.equal(options.scheduleToCloseTimeout, '10 seconds');
  });
}

test('migration carries the renamed job into the next run', async () => {
  prepare({ 1: model('v1', serviceTask('old', 'pay')), 2: model('v2', serviceTask('new', 'pay')) }, [
    () =>
      handlers.get('migrate').run({
        inputId: 'move',
        targetDefinitionKey: '2',
        targetIrSha256: 'v2',
        targetProcessDefinitionVersion: 2,
        plan: { targetIrSha256: 'v2', mappings: [{ sourceElementId: 'old', targetElementId: 'new' }] },
      }),
  ]);
  const { jobs, engine } = await run(1);
  assert.equal(jobs[0].elementId, 'new');
  assert.equal(jobs[0].elementInstanceKey, engine.jobs[jobs[0].jobKey]);
});

for (const [name, reason] of [
  ['assignUserTask', 'UserTaskAlreadyAssigned'],
  ['completeUserTask', 'UserTaskNotOpen'],
]) {
  test(`only the first queued ${name} succeeds`, async () => {
    let results;
    prepare({ 1: model('v1', userTask('first'), userTask('next')) }, [
      () => {
        const [userTaskKey] = Object.keys(handlers.get('state').run().engine.userTasks);
        const handler = handlers.get(name);
        results = Promise.allSettled(
          ['one', 'two'].map((inputId) => {
            const input = { inputId, userTaskKey, assignee: inputId, allowOverride: false, variables: {} };
            handler.validator(input);
            return handler.run(input);
          }),
        );
      },
    ]);
    const { engine } = await run(2);
    const [first, second] = await results;
    assert.equal(first.value.accepted, true);
    assert.equal(second.status, 'rejected');
    assert.equal(second.reason.type, reason);
    assert.ok(!engine.dedupe.includes('two'));
  });
}
