// Timer start events become Temporal Schedules (ADR 0001 section 4). The deployment service (plan unit U12) calls
// `upsertTimerStartSchedule` for each timer start event of a newly deployed version; a redeploy replaces the spec and
// action in place, so the schedule id stays stable per process and start event.
import type { Client, ScheduleOptions, ScheduleOptionsStartWorkflowAction, ScheduleSpec } from '@temporalio/client';
import { ScheduleAlreadyRunning, ScheduleOverlapPolicy } from '@temporalio/client';
import { TIMER_START_WORKFLOW } from './definitions.js';
import type { TimerStartInput } from './workflow/timer-start.js';

/** A timer start event definition after FEEL evaluation at deploy time. */
export type TimerStartDefinition = { readonly timeDate: string } | { readonly timeCycle: string };

export interface TimerStartScheduleInput extends TimerStartInput {
  readonly taskQueue: string;
  readonly timer: TimerStartDefinition;
}

export function timerStartScheduleId(input: { readonly tenantId?: string; readonly bpmnProcessId: string; readonly startEvent: string }): string {
  return ['ts', input.tenantId ?? '', input.bpmnProcessId, input.startEvent].join(':');
}

const MONTHS = ['JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE', 'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER'] as const;
const DURATION = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/;

/** An ISO 8601 duration with fixed length (weeks, days, hours, minutes, seconds) in milliseconds. */
export function fixedDurationMs(duration: string): number {
  const match = DURATION.exec(duration);
  if (!match || duration === 'P' || duration.endsWith('T')) throw new RangeError(`not a fixed length ISO 8601 duration: ${duration}`);
  const [, w, d, h, m, s] = match;
  const ms = ((Number(w ?? 0) * 7 + Number(d ?? 0)) * 24 * 3600 + Number(h ?? 0) * 3600 + Number(m ?? 0) * 60 + Number(s ?? 0)) * 1000;
  if (ms <= 0) throw new RangeError(`timer duration must be positive: ${duration}`);
  return ms;
}

function instant(text: string): Date {
  const date = new Date(text);
  if (Number.isNaN(date.getTime()) || !/(Z|[+-]\d{2}:?\d{2})$/.test(text)) throw new RangeError(`timer date needs an explicit offset: ${text}`);
  return date;
}

/**
 * Schedule spec and action limit for a timer start event: an ISO 8601 date, an ISO 8601 repeating interval
 * (`R[n]/[start/]duration`) or a cron expression (five fields, or six with seconds first as Camunda writes them).
 */
export function timerStartSpec(timer: TimerStartDefinition): { spec: ScheduleSpec; remainingActions?: number } {
  if ('timeDate' in timer) {
    const at = instant(timer.timeDate);
    return {
      spec: {
        calendars: [
          {
            year: at.getUTCFullYear(),
            month: MONTHS[at.getUTCMonth()],
            dayOfMonth: at.getUTCDate(),
            hour: at.getUTCHours(),
            minute: at.getUTCMinutes(),
            second: at.getUTCSeconds(),
            dayOfWeek: '*',
          },
        ],
        timezone: 'UTC',
      },
      remainingActions: 1,
    };
  }
  const cycle = timer.timeCycle.trim();
  const repeating = /^R(\d*)\/(.+)$/.exec(cycle);
  if (repeating) {
    const [, count, rest] = repeating;
    const parts = rest.split('/');
    if (parts.length > 2) throw new RangeError(`unsupported repeating interval: ${cycle}`);
    const every = fixedDurationMs(parts.at(-1)!);
    const start = parts.length === 2 ? instant(parts[0]) : undefined;
    const spec: ScheduleSpec = start ? { intervals: [{ every, offset: start.getTime() % every }], startAt: start } : { intervals: [{ every }] };
    return count ? { spec, remainingActions: Number(count) } : { spec };
  }
  const fields = cycle.replaceAll('?', '*').split(/\s+/);
  if (fields.length === 5) return { spec: { cronExpressions: [fields.join(' ')], timezone: 'UTC' } };
  if (fields.length === 6) return { spec: { cronExpressions: [[...fields, '*'].join(' ')], timezone: 'UTC' } };
  throw new RangeError(`unsupported timer cycle: ${cycle}`);
}

export function timerStartScheduleOptions(input: TimerStartScheduleInput): ScheduleOptions<ScheduleOptionsStartWorkflowAction<(i: TimerStartInput) => Promise<string>>> {
  const { taskQueue, timer, ...launch } = input;
  const scheduleId = timerStartScheduleId(input);
  const { spec, remainingActions } = timerStartSpec(timer);
  return {
    scheduleId,
    spec,
    action: { type: 'startWorkflow', workflowType: TIMER_START_WORKFLOW, workflowId: scheduleId, taskQueue, args: [launch] },
    // Camunda starts one instance per tick whether or not earlier ones are still running.
    policies: { overlap: ScheduleOverlapPolicy.ALLOW_ALL },
    ...(remainingActions === undefined ? {} : { state: { remainingActions } }),
  };
}

/** Create the schedule, or replace spec, action and action limit of the existing one (a redeploy). */
export async function upsertTimerStartSchedule(client: Client, input: TimerStartScheduleInput): Promise<'created' | 'updated'> {
  const options = timerStartScheduleOptions(input);
  try {
    await client.schedule.create(options);
    return 'created';
  } catch (error) {
    if (!(error instanceof ScheduleAlreadyRunning)) throw error;
  }
  await client.schedule.getHandle(options.scheduleId).update((previous) => ({
    ...previous,
    spec: options.spec,
    action: options.action,
    policies: { ...previous.policies, overlap: ScheduleOverlapPolicy.ALLOW_ALL },
    state: { ...previous.state, ...(options.state ?? { remainingActions: undefined }) },
  }));
  return 'updated';
}

export async function deleteTimerStartSchedule(client: Client, scheduleId: string): Promise<void> {
  await client.schedule.getHandle(scheduleId).delete();
}
