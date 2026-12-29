import assert from 'node:assert/strict';
import { test } from 'node:test';
import { timerStartScheduleId } from '../src/ports.ts';
import { createTemporalSchedules } from '../src/temporal.ts';

test('timer cleanup lists only exact owners and removes events by their original name', async () => {
  const owner = { tenantId: 'acme:west', bpmnProcessId: 'orders' };
  const other = { tenantId: 'acme', bpmnProcessId: 'west' };
  const event = 'daily:%3A';
  const id = timerStartScheduleId({ ...owner, startEvent: event });
  assert.notEqual(id, timerStartScheduleId({ tenantId: 'acme', bpmnProcessId: 'west:orders', startEvent: event }));
  assert.notEqual(id, timerStartScheduleId({ ...owner, tenantId: 'acme%3Awest', startEvent: event }));
  assert.equal(timerStartScheduleId({ bpmnProcessId: 'order /1', startEvent: 'daily' }), 'ts:<default>:order /1:daily');
  const deleted = [];
  const schedule = {
    async *list() {
      yield { scheduleId: id };
      yield { scheduleId: 'ts:acme:west:orders:daily' };
    },
    getHandle: (key) => ({ delete: async () => deleted.push(key) }),
  };
  const schedules = createTemporalSchedules({ client: { schedule }, taskQueue: 'test' });
  assert.deepEqual(await schedules.list(other), []);
  const events = await schedules.list(owner);
  assert.deepEqual(events, [event]);
  await schedules.remove({ ...owner, startEvent: events[0] });
  assert.deepEqual(deleted, [id]);
});
