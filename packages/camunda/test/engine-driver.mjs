// Drives the U07 token engine (rice-flow-bpmn-runtime) over a compiled IR the way the Temporal adapter would, with every
// external party answered at once: jobs, user tasks, decisions and child processes complete, and when nothing else is
// pending the oldest open timer fires or the oldest open message subscription receives a message. Test code only.
import { byLanguage, start, step } from '@moabualruz/rice-flow-bpmn-runtime';
import { createJuelLanguageEvaluator, juelLanguageEvaluator } from '@moabualruz/rice-flow-juel';
import { xpathLanguageEvaluator } from '@moabualruz/rice-flow-xpath';
import { evaluate } from 'feelin';

const plain = (value) => JSON.parse(JSON.stringify(value ?? null, (_k, v) => (v && typeof v === 'object' && typeof v.toISO === 'function' ? v.toISO() : v)));

// The engine's ExpressionEvaluator over feelin (development only), standing in for rice-flow-feel's evaluator.
export const expressions = {
  evaluate(program, { variables }) {
    try {
      const result = evaluate(program.source, variables);
      return { ok: true, value: plain(result && typeof result === 'object' && 'value' in result ? result.value : result) };
    } catch (error) {
      return { ok: false, message: String(error?.message ?? error) };
    }
  },
};

// Every IR program kind: FEEL over feelin, XPath and JUEL over their rice-flow evaluators (the engine's byLanguage dispatcher).
const languages = byLanguage({ feel: expressions, xpath: xpathLanguageEvaluator, juel: juelLanguageEvaluator });

let block = 0n;
const keys = () => {
  block += 1n;
  const startKey = 2251799813685248n + block * 1000000n;
  return { start: String(startKey), end: String(startKey + 999999n) };
};

export function run(
  ir,
  { variables = {}, job = () => ({}), userTask = () => ({}), decision = () => ({}), child = () => ({}), juelResolver, maxSteps = 500, now = '2026-12-01T00:00:00Z' } = {},
) {
  const env = {
    now,
    feel: juelResolver
      ? byLanguage({ feel: expressions, xpath: xpathLanguageEvaluator, juel: createJuelLanguageEvaluator({ resolver: juelResolver, fallbackExecution: true }) })
      : languages,
  };
  const trace = [];
  const timers = new Map();
  const subscriptions = new Map();
  const queue = [];
  let n = 0;
  let outcome;
  let result = start(ir, { type: 'start', variables, key: keys(), inputId: 'start' }, env);
  const absorb = (commands) => {
    for (const c of commands) {
      trace.push(c.type);
      switch (c.type) {
        case 'scheduleJob':
          queue.push({ type: 'jobCompleted', jobKey: c.job.jobKey, payload: job(c.job) });
          break;
        case 'createUserTask':
          queue.push({ type: 'userTaskCompleted', userTaskKey: c.task.userTaskKey, variables: userTask(c.task) });
          break;
        case 'evaluateDecision':
          queue.push({ type: 'decisionEvaluated', requestId: c.request.requestId, result: decision(c.request) });
          break;
        case 'startChild':
          queue.push({ type: 'childCompleted', childKey: c.child.childKey, payload: { variables: child(c.child) } });
          break;
        case 'startTimer':
          timers.set(c.timerId, c.at);
          break;
        case 'cancelTimer':
          timers.delete(c.timerId);
          break;
        case 'openSubscription':
          subscriptions.set(c.subscription.id, c.subscription);
          break;
        case 'closeSubscription':
          subscriptions.delete(c.subscription.id);
          break;
        case 'requestKeys':
          queue.push({ type: 'keys', key: keys() });
          break;
        case 'complete':
          outcome = { status: 'completed', variables: c.variables };
          break;
        case 'terminate':
          outcome = { status: 'terminated' };
          break;
        case 'raiseIncident':
          outcome ??= { status: 'incident', incident: c.incident };
          break;
      }
    }
  };
  absorb(result.commands);
  while (!outcome && n++ < maxSteps) {
    let event = queue.shift();
    if (!event && timers.size) {
      const [timerId] = timers.keys();
      timers.delete(timerId);
      event = { type: 'timerFired', timerId };
    }
    if (!event && subscriptions.size) {
      const [id, subscription] = subscriptions.entries().next().value;
      subscriptions.delete(id);
      event =
        subscription.kind === 'message' ? { type: 'message', subscriptionId: id, messageKey: `m${n}`, variables: {} } : { type: 'signal', name: subscription.name, variables: {} };
    }
    if (!event) return { status: 'stuck', trace, state: result.state };
    result = step(ir, result.state, { ...event, inputId: `in-${n}` }, env);
    absorb(result.commands);
  }
  return { ...(outcome ?? { status: 'step-limit' }), trace, state: result.state };
}
