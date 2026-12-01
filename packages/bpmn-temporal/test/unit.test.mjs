import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BPMN_PATCH_IDS,
  bpmnWorkerDeploymentOptions,
  fixedDurationMs,
  PATCH_ID_PREFIX,
  processInstanceStartOptions,
  processInstanceWorkflowId,
  SEARCH_ATTRIBUTES,
  timerStartScheduleId,
  timerStartScheduleOptions,
  timerStartSpec,
} from '../dist/index.js';

const src = resolve(dirname(fileURLToPath(import.meta.url)), '../src');

test('patch ids are unique and live under rice-flow.bpmn.', () => {
  const ids = Object.values(BPMN_PATCH_IDS);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.ok(id.startsWith(PATCH_ID_PREFIX), id);
  assert.equal(PATCH_ID_PREFIX, 'rice-flow.bpmn.');
});

test('no source file calls patched() or deprecatePatch() with an id outside the registry', () => {
  for (const file of ['workflow/process-instance.ts', 'workflow/timer-start.ts']) {
    const text = readFileSync(resolve(src, file), 'utf8');
    assert.doesNotMatch(text, /\b(patched|deprecatePatch)\(\s*['"]/, `${file} must take patch ids from BPMN_PATCH_IDS`);
  }
});

test('process instance workflow ids are pi-<decimal key>', () => {
  assert.equal(processInstanceWorkflowId('2251799813685249'), 'pi-2251799813685249');
  assert.throws(() => processInstanceWorkflowId('abc'), /decimal/);
});

test('start options carry the Rf search attributes within the self-hosted Keyword limit', () => {
  assert.ok(SEARCH_ATTRIBUTES.length <= 10);
  const options = processInstanceStartOptions(
    { definitionKey: '3', irSha256: 'x', processDefinitionVersion: 1, variables: {}, keyBlock: { start: '7', end: '17' }, tenantId: 't1' },
    { taskQueue: 'q', bpmnProcessId: 'order' },
  );
  assert.equal(options.workflowId, 'pi-7');
  assert.deepEqual(options.searchAttributes, { RfProcessDefinitionKey: ['3'], RfBpmnProcessId: ['order'], RfTenantId: ['t1'] });
});

test('worker deployment options pin every workflow to its build', () => {
  assert.deepEqual(bpmnWorkerDeploymentOptions({ deploymentName: 'bpmn', buildId: 'b1' }), {
    useWorkerVersioning: true,
    version: { deploymentName: 'bpmn', buildId: 'b1' },
    defaultVersioningBehavior: 'PINNED',
  });
});

test('timer start definitions map to schedule specs', () => {
  assert.equal(fixedDurationMs('PT1H30M'), 5_400_000);
  assert.equal(fixedDurationMs('P1W'), 604_800_000);
  assert.throws(() => fixedDurationMs('P1M'), /fixed length/);
  assert.throws(() => fixedDurationMs('PT'), /fixed length/);

  const deployed = new Date('2030-01-01T10:59:00Z');
  const relative = timerStartSpec({ timeCycle: 'R3/PT1H' }, deployed);
  assert.deepEqual(relative.spec.intervals, [{ every: 3_600_000, offset: deployed.getTime() % 3_600_000 }], 'anchored at deployment, so 11:59 first');
  assert.equal(relative.spec.startAt.getTime(), deployed.getTime() + 1);
  assert.equal(relative.remainingActions, 3);
  const bounded = timerStartSpec({ timeCycle: 'R3/2030-01-01T00:00:05Z/PT1M' });
  assert.equal(bounded.remainingActions, 3);
  assert.deepEqual(bounded.spec.intervals, [{ every: 60_000, offset: 5_000 }]);
  assert.deepEqual(timerStartSpec({ timeCycle: '0 0 9 * * MON-FRI' }).spec.cronExpressions, ['0 0 9 * * MON-FRI *']);
  assert.deepEqual(timerStartSpec({ timeCycle: '*/5 * * * ?' }).spec.cronExpressions, ['*/5 * * * *']);
  const once = timerStartSpec({ timeDate: '2030-02-03T04:05:06Z' }, deployed);
  assert.equal(once.remainingActions, 1);
  assert.equal(once.triggerImmediately, undefined);
  assert.deepEqual(once.spec.calendars, [{ year: 2030, month: 'FEBRUARY', dayOfMonth: 3, hour: 4, minute: 5, second: 6, dayOfWeek: '*' }]);
  assert.equal(timerStartSpec({ timeDate: '2030-02-03T04:05:06.900Z' }, deployed).spec.calendars[0].second, 7, 'fractional dates fire at the next second, never early');
  assert.equal(timerStartSpec({ timeDate: '2020-01-01T00:00:00Z' }, deployed).triggerImmediately, true, 'an overdue date fires at once');
  const quarterly = timerStartSpec({ timeCycle: 'R/2030-02-15T09:00:00Z/P3M' }, deployed);
  assert.deepEqual(quarterly.spec.calendars[0].month, { start: 'FEBRUARY', end: 'DECEMBER', step: 3 });
  assert.equal(quarterly.spec.calendars[0].year, '*');
  assert.equal(timerStartSpec({ timeCycle: 'R/P1Y' }, deployed).spec.calendars[0].month, 'JANUARY');
  assert.throws(() => timerStartSpec({ timeCycle: 'R/P5M' }), /divide the year/);
  assert.throws(() => timerStartSpec({ timeDate: '2030-02-03T04:05:06' }), /offset/);
  assert.throws(() => timerStartSpec({ timeCycle: 'whenever' }), /unsupported/);
});

test('timer start schedules start the launcher under a stable id', () => {
  const input = {
    definitionKey: '5',
    irSha256: 'h',
    processDefinitionVersion: 1,
    bpmnProcessId: 'order',
    startEvent: 'every-hour',
    taskQueue: 'q',
    timer: { timeCycle: 'R/PT1H' },
  };
  const options = timerStartScheduleOptions(input);
  assert.equal(options.scheduleId, timerStartScheduleId(input));
  assert.equal(options.scheduleId, 'ts:<default>:order:every-hour');
  assert.equal(options.action.workflowType, 'bpmnTimerStart');
  assert.deepEqual(options.action.args, [{ definitionKey: '5', irSha256: 'h', processDefinitionVersion: 1, bpmnProcessId: 'order', startEvent: 'every-hour' }]);
});
