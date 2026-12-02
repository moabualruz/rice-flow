// Camunda 7 internal context functions: now(), dateTime(), currentUser(), currentUserGroups(), from a fixed `now`.
import assert from 'node:assert/strict';
import test from 'node:test';
import { camundaFunctions, createJuelLanguageEvaluator, DEFAULT_JUEL_LIMITS, juelLanguageEvaluator, toIrJuelProgram } from '../dist/index.js';
import { juel } from './support.mjs';

const NOW = '2026-01-31T10:15:30.250Z';
const evaluate = (source, { now = NOW, variables = {}, expectedType, user } = {}) => {
  const program = juel.compileExpression(source, expectedType ? { expectedType } : undefined);
  assert.equal(program.kind, 'juel', source);
  return juel.evaluate(program, { variables, functions: camundaFunctions(now, user ? { user } : {}), limits: DEFAULT_JUEL_LIMITS });
};
const value = (source, options) => {
  const result = evaluate(source, options);
  assert.equal(result.ok, true, `${source}: ${JSON.stringify(result)}`);
  return result.value;
};

test('dateTime() and now() read the evaluation time and cross the JSON boundary as ISO 8601', () => {
  assert.equal(value('${dateTime()}'), '2026-01-31T10:15:30.250Z');
  assert.equal(value('${now()}'), '2026-01-31T10:15:30.250Z');
  assert.equal(value('${dateTime()}', { now: '2026-01-31T12:15:30+02:00' }), '2026-01-31T10:15:30.000Z');
  assert.equal(value('${dateTime().plusDays(2).toDate()}'), '2026-02-02T10:15:30.250Z');
  assert.equal(value('${dateTime().plusWeeks(1).toDate()}'), '2026-02-07T10:15:30.250Z');
});

test('Joda arithmetic: months clamp to the month length, years respect leap days, every unit and its minus form', () => {
  assert.equal(value('${dateTime().plusMonths(1)}'), '2026-02-28T10:15:30.250Z');
  assert.equal(value('${dateTime().plusMonths(1)}', { now: '2028-01-31T00:00:00Z' }), '2028-02-29T00:00:00.000Z');
  assert.equal(value('${dateTime().plusYears(1)}', { now: '2028-02-29T00:00:00Z' }), '2029-02-28T00:00:00.000Z');
  assert.equal(value('${dateTime().minusMonths(2)}'), '2025-11-30T10:15:30.250Z');
  assert.equal(value('${dateTime().plusHours(14).plusMinutes(44).plusSeconds(29).plusMillis(750)}'), '2026-02-01T01:00:00.000Z');
  assert.equal(value('${dateTime().minusYears(1).minusWeeks(1).minusDays(1).minusHours(1).minusMinutes(1).minusSeconds(1).minusMillis(1)}'), '2025-01-23T09:14:29.249Z');
  assert.equal(value('${dateTime().withTime(8, 0, 0, 0)}'), '2026-01-31T08:00:00.000Z');
  assert.equal(value('${dateTime().withTimeAtStartOfDay()}'), '2026-01-31T00:00:00.000Z');
  assert.equal(evaluate('${dateTime().withTime(25, 0, 0, 0)}').failure.code, 'juel.invocation');
});

test('toString, toString(pattern), getters and comparisons', () => {
  assert.equal(value('${dateTime().toString()}'), '2026-01-31T10:15:30.250Z');
  assert.equal(value("${dateTime().toString('yyyy-MM-dd')}"), '2026-01-31');
  assert.equal(value("${dateTime().toString('dd.MM.yy HH:mm:ss.SSS')}"), '31.01.26 10:15:30.250');
  assert.equal(value("${dateTime().toString('EEEE, d MMMM yyyy h:mm a')}"), 'Saturday, 31 January 2026 10:15 AM');
  assert.equal(value("${dateTime().toString(\"yyyy-MM-dd'T'HH:mm'Z'\")}"), '2026-01-31T10:15Z');
  assert.equal(evaluate("${dateTime().toString('yyyy G')}").failure.code, 'juel.invocation');
  assert.equal(value('${now()}', { expectedType: 'string' }), 'Sat Jan 31 10:15:30 UTC 2026');
  assert.equal(value('${dateTime()}', { expectedType: 'string' }), '2026-01-31T10:15:30.250Z');
  assert.equal(value('${dateTime().getMillis()}'), 1769854530250);
  assert.equal(value('${now().getTime() == dateTime().millis}'), true);
  assert.equal(value('${dateTime().dayOfWeek}'), 6);
  assert.deepEqual(
    [value('${dateTime().year}'), value('${dateTime().monthOfYear}'), value('${dateTime().dayOfMonth}'), value('${dateTime().hourOfDay}'), value('${dateTime().dayOfYear}')],
    [2026, 1, 31, 10, 31],
  );
  assert.equal(value('${dateTime().isBefore(dateTime().plusDays(1))}'), true);
  assert.equal(value('${dateTime().isAfter(dateTime().plusDays(1))}'), false);
  assert.equal(value('${dateTime().plusDays(1).isAfterNow()}'), true);
  assert.equal(value('${dueDate != null && dateTime().isAfter(dueDate)}', { variables: { dueDate: '2026-01-01T00:00:00Z' } }), true);
  assert.equal(value('${now().before(dateTime().plusMillis(1).toDate())}'), true);
});

test('currentUser() and currentUserGroups() answer null without an authenticated user', () => {
  assert.equal(value('${currentUser()}'), null);
  assert.equal(value('${currentUserGroups()}'), null);
  const user = { id: 'demo', groups: ['management', 'sales'] };
  assert.equal(value('${currentUser()}', { user }), 'demo');
  assert.deepEqual(value('${currentUserGroups()}', { user }), ['management', 'sales']);
});

test('an invalid evaluation time fails rather than reading host time', () => {
  const result = evaluate('${dateTime()}', { now: 'yesterday' });
  assert.equal(result.ok, false);
  assert.equal(result.failure.code, 'juel.host');
  assert.equal(evaluate('${currentUser()}', { now: 'yesterday' }).ok, true, 'only the clock functions need now');
});

test('the engine language evaluator provides the Camunda functions by default, at the context now', () => {
  const program = toIrJuelProgram(juel.compileExpression('${dateTime().plusDays(3).toDate()}'));
  assert.deepEqual(juelLanguageEvaluator.evaluate(program, { variables: {}, now: NOW }), { ok: true, value: '2026-02-03T10:15:30.250Z' });
  assert.deepEqual(juelLanguageEvaluator.evaluate(program, { variables: {}, now: '2030-06-01T00:00:00Z' }), { ok: true, value: '2030-06-04T00:00:00.000Z' });
  const none = createJuelLanguageEvaluator({ functions: {} });
  assert.match(none.evaluate(program, { variables: {}, now: NOW }).message, /juel\.unknown-function/);
});
