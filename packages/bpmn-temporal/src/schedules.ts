// Timer start events become Temporal Schedules (ADR 0001 section 4). The deployment service (plan unit U12) calls
// `upsertTimerStartSchedule` for each timer start event of a newly deployed version; a redeploy replaces the spec and
// action in place, so the schedule id stays stable per process and start event.
import type { Client, ScheduleOptions, ScheduleOptionsStartWorkflowAction, ScheduleSpec } from '@temporalio/client';
import { ScheduleNotFoundError, ScheduleOverlapPolicy, WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { DEFAULT_TENANT } from './activities.js';
import { TIMER_START_WORKFLOW } from './definitions.js';
import type { TimerStartInput } from './workflow/timer-start.js';

/** A timer start event definition after FEEL evaluation at deploy time. */
export type TimerStartDefinition = { readonly timeDate: string } | { readonly timeCycle: string };

export interface TimerStartScheduleInput extends TimerStartInput {
  readonly taskQueue: string;
  readonly timer: TimerStartDefinition;
}

export function timerStartScheduleId(input: { readonly tenantId?: string; readonly bpmnProcessId: string; readonly startEvent: string }): string {
  return ['ts', input.tenantId ?? DEFAULT_TENANT, input.bpmnProcessId, input.startEvent].map((part) => part.replaceAll('%', '%25').replaceAll(':', '%3A')).join(':');
}

/** Ignore ambiguous old ids and unrelated schedules. Decode each escape only once. */
export function timerStartEvent(scheduleId: string, prefix: string): string | undefined {
  if (!scheduleId.startsWith(prefix)) return undefined;
  const event = scheduleId.slice(prefix.length);
  if (/:|%(?!25|3A)/.test(event)) return undefined;
  return event.replaceAll('%3A', ':').replaceAll('%25', '%');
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

/** Schedules have whole-second resolution, so a fractional instant moves to the next second, never to an earlier one. */
const wholeSecond = (at: Date) => new Date(Math.ceil(at.getTime() / 1000) * 1000);

export interface TimerStartSpec {
  readonly spec: ScheduleSpec;
  readonly remainingActions?: number;
  /** The date is already due: take the one action now (a past calendar would never match). */
  readonly triggerImmediately?: boolean;
}

const CALENDAR_DURATION = /^P(\d+)([MY])$/;

function calendarAt(at: Date, recurrence: { readonly months?: number; readonly yearly?: boolean } = {}) {
  const month = at.getUTCMonth();
  return {
    second: at.getUTCSeconds(),
    minute: at.getUTCMinutes(),
    hour: at.getUTCHours(),
    dayOfMonth: at.getUTCDate(),
    dayOfWeek: '*' as const,
    month: recurrence.months && recurrence.months < 12 ? { start: MONTHS[month % recurrence.months], end: MONTHS[11], step: recurrence.months } : MONTHS[month],
    year: recurrence.months || recurrence.yearly ? ('*' as const) : at.getUTCFullYear(),
  };
}

/**
 * Schedule spec and action limit for a timer start event: an ISO 8601 date, an ISO 8601 repeating interval
 * (`R[n]/[start/]duration`) or a cron expression (five fields, or six with seconds first as Camunda writes them).
 * A repeating interval without a start is anchored at `now` (the deployment), so `R/PT1H` first fires an hour later.
 * Calendar durations are supported where a calendar expresses them exactly: `P<n>M` with n dividing 12, and `P1Y`.
 * Schedules have whole-second resolution: a fractional date fires at the next whole second, never early.
 */
export function timerStartSpec(timer: TimerStartDefinition, now: Date = new Date()): TimerStartSpec {
  if ('timeDate' in timer) {
    const at = wholeSecond(instant(timer.timeDate));
    return {
      spec: { calendars: [calendarAt(at)], timezone: 'UTC' },
      remainingActions: 1,
      ...(at.getTime() <= now.getTime() ? { triggerImmediately: true } : {}),
    };
  }
  const cycle = timer.timeCycle.trim();
  const repeating = /^R(\d*)\/(.+)$/.exec(cycle);
  if (repeating) {
    const [, count, rest] = repeating;
    const parts = rest.split('/');
    if (parts.length > 2) throw new RangeError(`unsupported repeating interval: ${cycle}`);
    const duration = parts.at(-1)!;
    const explicit = parts.length === 2 ? wholeSecond(instant(parts[0])) : undefined;
    // An explicit start fires at the start; an implicit one (the deployment) fires one period later.
    const startAt = explicit ?? new Date(now.getTime() + 1);
    const anchor = explicit ?? now;
    const calendar = CALENDAR_DURATION.exec(duration);
    let spec: ScheduleSpec;
    if (calendar) {
      const n = Number(calendar[1]);
      if (calendar[2] === 'M' && (n < 1 || 12 % n !== 0)) throw new RangeError(`monthly cycles must divide the year: ${cycle}`);
      if (calendar[2] === 'Y' && n !== 1) throw new RangeError(`only yearly cycles of one year are supported: ${cycle}`);
      spec = { calendars: [calendarAt(anchor, calendar[2] === 'M' ? { months: n } : { yearly: true })], startAt, timezone: 'UTC' };
    } else {
      const every = fixedDurationMs(duration);
      spec = { intervals: [{ every, offset: anchor.getTime() % every }], startAt };
    }
    return count ? { spec, remainingActions: Number(count) } : { spec };
  }
  const fields = cycle.replaceAll('?', '*').split(/\s+/);
  if (fields.length === 5) return { spec: { cronExpressions: [fields.join(' ')], timezone: 'UTC' } };
  if (fields.length === 6) return { spec: { cronExpressions: [[...fields, '*'].join(' ')], timezone: 'UTC' } };
  throw new RangeError(`unsupported timer cycle: ${cycle}`);
}

export function timerStartScheduleOptions(
  input: TimerStartScheduleInput,
  now: Date = new Date(),
): ScheduleOptions<ScheduleOptionsStartWorkflowAction<(i: TimerStartInput) => Promise<string>>> {
  const { taskQueue, timer, ...launch } = input;
  const scheduleId = timerStartScheduleId(input);
  const { spec, remainingActions, triggerImmediately } = timerStartSpec(timer, now);
  return {
    scheduleId,
    spec,
    action: { type: 'startWorkflow', workflowType: TIMER_START_WORKFLOW, workflowId: scheduleId, taskQueue, args: [launch], memo: { timer: JSON.stringify(timer) } },
    // Camunda starts one instance per tick whether or not earlier ones are still running.
    policies: { overlap: ScheduleOverlapPolicy.ALLOW_ALL },
    state: { ...(remainingActions === undefined ? {} : { remainingActions }), ...(triggerImmediately ? { triggerImmediately } : {}) },
  };
}

/** Create the schedule, or replace spec, action and action limit of the existing one (a redeploy). */
export async function upsertTimerStartSchedule(client: Client, input: TimerStartScheduleInput): Promise<'created' | 'updated'> {
  const options = timerStartScheduleOptions(input);
  const handle = client.schedule.getHandle(options.scheduleId);
  const previous = await handle.describe().catch((error) => {
    if (!(error instanceof ScheduleNotFoundError)) throw error;
    return undefined;
  });
  // Older schedules only stored the immutable definition and event in the launch arguments.
  const launch = previous?.action.args?.[0] as TimerStartInput | undefined;
  if (
    launch?.definitionKey === input.definitionKey &&
    launch.irSha256 === input.irSha256 &&
    (previous?.action.memo?.timer === undefined || previous.action.memo.timer === options.action.memo?.timer)
  ) {
    // Only the workers moved: the anchor and the remaining runs of the timer stay.
    if (previous && previous.action.taskQueue !== input.taskQueue) await handle.update((current) => ({ ...current, action: options.action }));
    return 'updated';
  }
  const { triggerImmediately, ...state } = options.state ?? {};
  if (triggerImmediately) {
    // Start before recording the new action. A lost response retries the same launcher, even after completion.
    try {
      await client.workflow.start(TIMER_START_WORKFLOW, {
        workflowId: `${options.scheduleId}:once:${input.definitionKey}`,
        workflowIdReusePolicy: 'REJECT_DUPLICATE',
        taskQueue: input.taskQueue,
        args: options.action.args,
      });
    } catch (error) {
      if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
    }
  }
  if (!previous) {
    await client.schedule.create({ ...options, state });
    return 'created';
  }
  await handle.update((previous) => ({
    ...previous,
    spec: options.spec,
    action: options.action,
    policies: { ...previous.policies, overlap: ScheduleOverlapPolicy.ALLOW_ALL },
    state: { ...previous.state, remainingActions: undefined, ...state },
  }));
  return 'updated';
}

export async function deleteTimerStartSchedule(client: Client, scheduleId: string): Promise<void> {
  await client.schedule.getHandle(scheduleId).delete();
}
