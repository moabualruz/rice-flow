// Test-only stand-in for the token engine (plan unit U07): a sequential process of the element kinds the adapter must
// carry, written against contract C4 so the adapter is proven before the real reducer lands. Every transition is
// emitted as a projection record, which the fake `rf.project` activity collects as the execution trace.
import { ApplicationFailure } from '@temporalio/workflow';
import type { BpmnIr, EngineCommand, EngineEvent, EngineState, Json, Step } from '../../dist/workflows.js';

export type LinearElement =
  | { kind: 'job'; id: string; type: string; mode?: 'job' | 'native'; taskQueue?: string; retries?: number }
  | { kind: 'userTask'; id: string }
  | { kind: 'timer'; id: string; ms: number }
  | { kind: 'receive'; id: string; messageName: string; correlationKey: string }
  | { kind: 'signal'; id: string; name: string; times?: number }
  | { kind: 'call'; id: string; bpmnProcessId: string }
  | { kind: 'decision'; id: string; decision: string }
  | { kind: 'repeat'; id: string; times: number; type: string }
  | { kind: 'publish'; id: string; messageName: string }
  | { kind: 'fail'; id: string };

/** The stand-in reads its own element list; only the IR identity fields are real. */
export type LinearIr = Pick<BpmnIr, 'schema' | 'sha256' | 'bpmnProcessId'> & { readonly elements: readonly LinearElement[] };

interface State {
  [key: string]: Json;
  index: number;
  iteration: number;
  variables: { [key: string]: Json };
  nextKey: number;
  base: string;
  waitingFor: string | null;
  record: number;
}

const key = (state: State) => (BigInt(state.base) + BigInt(state.nextKey++)).toString();

export const step: Step = (ir, prior, event, env) => {
  const elements = (ir as unknown as LinearIr).elements;
  const commands: EngineCommand[] = [];
  const trace: Json[] = [];
  let state: State;
  const mark = (element: string, transition: string) => trace.push({ element, transition, at: env.now, n: state.record++ });

  if (event.type === 'start') {
    state = { index: -1, iteration: 0, variables: { ...(event.variables as object) }, nextKey: 0, base: event.key.start, waitingFor: null, record: 0 };
    mark('start', 'completed');
    advance();
  } else {
    state = JSON.parse(JSON.stringify(prior)) as State;
    handle(event);
  }
  if (trace.length > 0) commands.push({ type: 'project', records: trace });
  return { state: state as EngineState, commands };

  function merge(variables: Json) {
    if (variables && typeof variables === 'object' && !Array.isArray(variables)) Object.assign(state.variables, variables);
  }

  function handle(e: EngineEvent) {
    const current = elements[state.index];
    switch (e.type) {
      case 'cancel':
        mark(current?.id ?? 'process', 'terminated');
        commands.push({ type: 'terminate' });
        return;
      case 'migrate':
        mark('process', 'migrated');
        return;
      case 'setVariables':
        merge(e.variables);
        mark(e.scopeKey, 'variables');
        return;
      case 'jobCompleted':
        if (state.waitingFor !== e.jobKey) return;
        merge(e.payload);
        if (current.kind === 'repeat' && ++state.iteration < current.times) return issue(current);
        return done(current.id);
      case 'jobFailed': {
        if (state.waitingFor !== e.jobKey) return;
        const payload = e.payload as { retries: number };
        if (payload.retries > 0) return issue(current);
        mark(current.id, 'incident');
        commands.push({ type: 'raiseIncident', incident: { incidentKey: `inc-${e.jobKey}` } });
        return;
      }
      case 'jobError':
        if (state.waitingFor !== e.jobKey) return;
        mark(current.id, 'errorThrown');
        merge({ errorCode: (e.payload as { errorCode: string }).errorCode });
        return done(current.id);
      case 'resolveIncident':
        mark(current.id, 'incidentResolved');
        return issue(current);
      case 'userTaskCompleted':
        if (state.waitingFor !== e.userTaskKey) return;
        merge(e.variables);
        return done(current.id);
      case 'timerFired':
        if (state.waitingFor !== e.timerId) return;
        return done(current.id);
      case 'message':
        if (state.waitingFor !== e.subscriptionId || current.kind !== 'receive') return;
        merge(e.variables);
        commands.push({
          type: 'closeSubscription',
          subscription: { id: e.subscriptionId, messageName: current.messageName, correlationKey: current.correlationKey },
        });
        return done(current.id);
      case 'signal':
        if (current?.kind !== 'signal' || current.name !== e.name) return;
        merge(e.variables);
        if (++state.iteration < (current.times ?? 1)) return;
        return done(current.id);
      case 'childCompleted':
        if (state.waitingFor !== e.childKey) return;
        merge(e.payload);
        return done(current.id);
      case 'childFailed':
        if (state.waitingFor !== e.childKey) return;
        mark(current.id, 'childFailed');
        return;
      case 'decisionEvaluated':
        if (state.waitingFor !== e.requestId) return;
        merge(e.result);
        return done(current.id);
      default:
        return;
    }
  }

  function done(id: string) {
    mark(id, 'completed');
    state.waitingFor = null;
    advance();
  }

  function advance() {
    state.index++;
    state.iteration = 0;
    const next = elements[state.index];
    if (!next) {
      mark('end', 'completed');
      commands.push({ type: 'complete', variables: state.variables });
      return;
    }
    mark(next.id, 'activated');
    issue(next);
  }

  function issue(element: LinearElement) {
    const k = key(state);
    state.waitingFor = k;
    switch (element.kind) {
      case 'job':
      case 'repeat':
        commands.push({
          type: 'scheduleJob',
          job: {
            jobKey: k,
            elementId: element.id,
            mode: element.kind === 'job' ? (element.mode ?? 'job') : 'native',
            type: element.type,
            retries: element.kind === 'job' ? (element.retries ?? 3) : 1,
            headers: {},
            variables: element.kind === 'repeat' ? { iteration: state.iteration } : state.variables,
            ...(element.kind === 'job' && element.taskQueue ? { taskQueue: element.taskQueue } : {}),
          },
        });
        return;
      case 'userTask':
        commands.push({ type: 'createUserTask', task: { userTaskKey: k, elementId: element.id } });
        return;
      case 'timer':
        commands.push({ type: 'startTimer', timerId: k, at: new Date(Date.parse(env.now) + element.ms).toISOString() });
        return;
      case 'receive':
        commands.push({ type: 'openSubscription', subscription: { id: k, messageName: element.messageName, correlationKey: element.correlationKey } });
        return;
      case 'signal':
        state.waitingFor = null;
        return;
      case 'call':
        commands.push({ type: 'startChild', child: { childKey: k, bpmnProcessId: element.bpmnProcessId, binding: 'latest', variables: state.variables } });
        return;
      case 'decision':
        commands.push({ type: 'evaluateDecision', request: { requestId: k, decision: element.decision } });
        return;
      case 'publish':
        commands.push({ type: 'publishMessage', payload: { name: element.messageName, variables: state.variables } });
        return done(element.id);
      case 'fail':
        throw ApplicationFailure.nonRetryable(`element ${element.id} fails on purpose`, 'TestFailure');
    }
  }
};
