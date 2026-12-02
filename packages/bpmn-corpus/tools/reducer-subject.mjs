// A corpus subject for the pure reducer (rice-flow-bpmn-runtime) through the BPMN compiler (rice-flow-bpmn). It parses
// each case's model with bpmn-moddle, compiles it with the feelin-parser stand-in the compiler tests use, evaluates
// expressions with feelin, feeds the case inputs through `step`, and reports element transitions (from elementInstance
// projection records) and normalized commands. It runs from source, so no build is needed. Until rice-flow-feel ships
// its compiler and evaluator, FEEL here is feelin's, not the pinned engine's.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { BpmnModdle } from 'bpmn-moddle';
import { evaluate as feelinEvaluate } from 'feelin';
import { compileBpmn, FEEL_LANGUAGE } from '../../bpmn/src/index.ts';
import { standInFeel } from '../../bpmn/test/support/feelin-compiler.mjs';
import { adHocProblems, initialState, step } from '../../bpmn-runtime/src/index.ts';
import { compileCamunda, compileIngest, ingestCamunda8 } from '../../camunda/src/index.ts';

const KEY_BLOCK = { start: '2251799813685248', end: '2251799813785248' };
const TRANSITIONS = new Set(['activated', 'completed', 'terminated', 'compensated', 'errorThrown', 'escalated']);
const moddle = new BpmnModdle();

// feelin returns its own temporal objects; the reducer needs JSON. Booleans, numbers, strings, lists and contexts pass.
const toJson = (value) => (value === undefined ? null : JSON.parse(JSON.stringify(value, (_, v) => (typeof v === 'object' && v?.toISO ? v.toISO() : v))));
export const feelinEvaluator = {
  evaluate(program, { variables }) {
    try {
      const result = feelinEvaluate(program.source, { ...variables });
      const value = result && typeof result === 'object' && 'value' in result && 'warnings' in result ? result.value : result;
      return { ok: true, value: toJson(value) };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  },
};

const byKey = (a, b) => (a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0);
const normalizeAt = (at) => new Date(at).toISOString().replace('.000Z', 'Z');

export class Unresolvable extends Error {}
export class Unsupported extends Error {}

function openKeys(state, kind, elementId) {
  const owned = (index) =>
    Object.entries(index)
      .filter(([, instanceKey]) => state.instances[instanceKey]?.elementId === elementId)
      .map(([key]) => key);
  switch (kind) {
    case 'job':
      return owned(state.jobs).sort(byKey);
    case 'userTask':
      return owned(state.userTasks).sort(byKey);
    case 'decision':
      return owned(state.decisions).sort(byKey);
    case 'child':
      return owned(state.children).sort(byKey);
    case 'timer':
      return Object.values(state.triggers)
        .filter((t) => t.kind === 'timer' && t.elementId === elementId)
        .map((t) => t.id)
        .sort(byKey);
    case 'incident':
      return Object.values(state.incidents)
        .filter((i) => i.elementId === elementId)
        .map((i) => i.incidentKey)
        .sort(byKey);
    case 'instance':
      return Object.values(state.instances)
        .filter((i) => i.elementId === elementId)
        .map((i) => i.key)
        .sort(byKey);
  }
  throw new Error(`unknown kind ${kind}`);
}

function pick(state, kind, input) {
  const keys = openKeys(state, kind, input.element);
  const key = keys[(input.instance ?? 1) - 1];
  if (key === undefined) throw new Unresolvable(`${input.type}: no open ${kind} for ${input.element}`);
  return key;
}

// Shared with other subjects (the U11 Temporal subject): `toEvent` resolves a corpus input against engine state to a C4
// event (undefined for a message the case expects nobody to receive; throws Unresolvable or Unsupported), `normalize` turns a
// C4 command into a corpus observation given `known = { jobs: Map<jobKey, elementId>, timers: Map<timerId, elementId> }`
// kept from earlier commands and state, and `withDefaultBindings` adds the plan C5 plain-task bindings to an IR.
export function toEvent(state, input, index, options = undefined, ir = undefined) {
  switch (input.type) {
    case 'start':
      return { type: 'start', variables: input.variables ?? {}, ...(input.startEvent ? { startEvent: input.startEvent } : {}), ...(options ? { options } : {}), key: KEY_BLOCK };
    case 'jobCompleted':
      return { type: 'jobCompleted', jobKey: pick(state, 'job', input), payload: { variables: input.variables ?? {} } };
    case 'jobFailed':
      return { type: 'jobFailed', jobKey: pick(state, 'job', input), payload: { retries: input.retries, errorMessage: input.errorMessage ?? 'failed' } };
    case 'jobError':
      return { type: 'jobError', jobKey: pick(state, 'job', input), payload: { errorCode: input.errorCode, variables: input.variables ?? {} } };
    case 'timerFired':
      return { type: 'timerFired', timerId: pick(state, 'timer', input) };
    case 'message': {
      const matching = Object.values(state.triggers)
        .filter(
          (t) => t.kind === 'message' && t.subscription?.name === input.name && (input.correlationKey === undefined || t.subscription?.correlationKey === input.correlationKey),
        )
        .sort((a, b) => byKey(a.id, b.id));
      if (input.expectDelivery === false) {
        if (matching.length) throw new Unresolvable(`message ${input.name}: expected no subscriber, found ${matching[0].elementId}`);
        return undefined;
      }
      if (!matching.length) throw new Unresolvable(`message ${input.name}: no open subscription`);
      return { type: 'message', subscriptionId: matching[0].id, messageKey: `message-${index}`, variables: input.variables ?? {} };
    }
    case 'signal':
      return { type: 'signal', name: input.name, variables: input.variables ?? {} };
    case 'userTaskCompleted':
      return { type: 'userTaskCompleted', userTaskKey: pick(state, 'userTask', input), variables: input.variables ?? {} };
    case 'decisionEvaluated':
      return { type: 'decisionEvaluated', requestId: pick(state, 'decision', input), result: { value: input.result } };
    case 'childCompleted':
      return { type: 'childCompleted', childKey: pick(state, 'child', input), payload: { variables: input.variables ?? {} } };
    case 'childFailed':
      return { type: 'childFailed', childKey: pick(state, 'child', input), payload: input.errorCode ? { errorCode: input.errorCode } : {} };
    case 'setVariables':
      return { type: 'setVariables', scopeKey: input.element ? pick(state, 'instance', input) : (state.processInstanceKey ?? KEY_BLOCK.start), variables: input.variables };
    case 'resolveIncident':
      return { type: 'resolveIncident', incidentKey: pick(state, 'incident', input) };
    case 'cancel':
      return { type: 'cancel' };
    case 'activateElements': {
      // Selects activities of a running ad hoc subprocess; `expectRejected` asserts the engine refuses the selection.
      const keys = Object.values(state.instances)
        .filter((i) => i.elementId === input.element)
        .map((i) => i.key)
        .sort((a, b) => (a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0));
      const key = keys[(input.instance ?? 1) - 1];
      if (key === undefined) throw new Unresolvable(`activateElements: no live instance of ${input.element}`);
      if (!ir) throw new Unsupported('activateElements: the subject was given no IR to validate the selection');
      const problems = adHocProblems(ir, state, key, input.elements);
      if (input.expectRejected === true) {
        if (problems.length === 0) throw new Unresolvable(`activateElements ${JSON.stringify(input.elements)} was expected to be refused`);
        return undefined;
      }
      if (problems.length > 0) throw new Unresolvable(`activateElements refused: ${problems.join('; ')}`);
      return { type: 'activateElements', elementInstanceKey: key, elements: input.elements, ...(input.variables ? { variables: input.variables } : {}) };
    }
  }
  throw new Error(`unknown input ${input.type}`);
}

export function normalize(command, known) {
  switch (command.type) {
    case 'scheduleJob':
      known.jobs.set(command.job.jobKey, command.job.elementId);
      return {
        command: 'scheduleJob',
        element: command.job.elementId,
        jobType: command.job.type,
        retries: command.job.retries,
        headers: command.job.headers,
        variables: command.job.variables,
      };
    case 'cancelJob':
      return { command: 'cancelJob', element: known.jobs.get(command.jobKey) ?? null };
    case 'startTimer':
      return { command: 'startTimer', element: known.timers.get(command.timerId) ?? null, at: normalizeAt(command.at) };
    case 'cancelTimer':
      return { command: 'cancelTimer', element: known.timers.get(command.timerId) ?? null };
    case 'openSubscription':
    case 'closeSubscription': {
      const { elementId, kind, name, correlationKey } = command.subscription;
      return { command: command.type, element: elementId, kind, name, ...(correlationKey === undefined ? {} : { correlationKey }) };
    }
    case 'startChild':
    case 'cancelChild':
      return { command: command.type, element: command.child.elementId, processId: command.child.bpmnProcessId ?? null };
    case 'evaluateDecision':
      return { command: 'evaluateDecision', element: command.request.elementId, decisionId: command.request.decisionId };
    case 'createUserTask':
    case 'cancelUserTask':
      return { command: command.type, element: command.task.elementId };
    case 'throwSignal':
    case 'publishMessage':
      return { command: command.type, ...command.payload, ...(command.payload?.elementId ? { element: command.payload.elementId } : {}) };
    case 'raiseIncident':
      return { command: 'raiseIncident', element: command.incident.elementId, errorType: command.incident.errorType };
    case 'complete':
      return { command: 'complete', variables: command.variables };
    case 'terminate':
      return { command: 'terminate' };
  }
  return undefined;
}

// Plain BPMN compiles directly; a Camunda 8 case goes through ingest, then the compiler plus the fragment overlay (U13).
async function compile(path, format = 'bpmn') {
  const xml = readFileSync(path, 'utf8');
  if (format === 'camunda8') {
    const ingest = await ingestCamunda8(xml, { feel: standInFeel });
    const { irs, diagnostics } = await compileIngest(xml, ingest, standInFeel, compileCamunda);
    return irs.length ? irs.map((ir) => ({ ir, diagnostics: [] })) : [{ diagnostics: diagnostics.filter((d) => d.severity === 'error') }];
  }
  const { rootElement } = await moddle.fromXML(xml);
  const resourceSha256 = createHash('sha256').update(xml).digest('hex');
  return compileBpmn(rootElement, { feel: standInFeel, resourceSha256, defaultExpressionLanguage: FEEL_LANGUAGE });
}

// The corpus convention (plan C5) runs plain service and business rule tasks as jobs and plain user tasks as user tasks.
// The compiler does not apply it yet (it binds only script tasks), so `defaultBindings` adds those bindings to the
// compiled IR here, to show what the engine does beyond the missing bindings. Job type: the element id.
export function withDefaultBindings(ir) {
  const elements = ir.elements.map((element) => {
    if (element.kind !== 'task' || element.binding) return element;
    if (element.taskType === 'service' || element.taskType === 'businessRule')
      return { ...element, binding: { kind: 'job', mode: 'job', type: element.id, retries: 3, headers: {} } };
    if (element.taskType === 'user') return { ...element, binding: { kind: 'userTask' } };
    return element;
  });
  return { ...ir, elements };
}

export const reducerSubject = {
  name: 'bpmn-runtime reducer (feelin stand-in FEEL)',
  defaultBindings: false,
  async run(testCase) {
    const results = await compile(testCase.bpmnPath, testCase.format);
    const compiled = results.find((result) => result.ir) ?? results[0];
    if (!compiled?.ir) {
      const codes = [...new Set((compiled?.diagnostics ?? []).map((d) => d.code))].join(', ');
      return { status: 'unsupported', reason: `compile: ${codes || 'no process'}` };
    }
    for (const calledPath of testCase.calledBpmnPaths) {
      const calledResults = await compile(calledPath, testCase.format);
      const calledCompiled = calledResults.find((result) => result.ir) ?? calledResults[0];
      if (!calledCompiled?.ir) {
        const codes = [...new Set((calledCompiled?.diagnostics ?? []).map((d) => d.code))].join(', ');
        return { status: 'unsupported', reason: `compile ${calledPath}: ${codes || 'no process'}` };
      }
    }
    const ir = this.defaultBindings ? withDefaultBindings(compiled.ir) : compiled.ir;
    let state = initialState();
    let now = testCase.clock;
    const observations = [];
    const ordinals = new Map();
    const known = { jobs: new Map(), timers: new Map() };
    try {
      for (const [index, input] of testCase.inputs.entries()) {
        if (input.now) now = input.now;
        const event = toEvent(state, input, index, testCase.options, ir);
        if (!event) continue;
        const result = step(ir, state, event, { now: new Date(Date.parse(now)).toISOString(), feel: feelinEvaluator });
        for (const trigger of Object.values(result.state.triggers)) if (trigger.kind === 'timer') known.timers.set(trigger.id, trigger.elementId);
        state = result.state;
        for (const command of result.commands) {
          if (command.type === 'project') {
            for (const record of command.records) {
              if (record.valueType !== 'elementInstance' || !TRANSITIONS.has(record.intent)) continue;
              const perElement = ordinals.get(record.elementId) ?? new Map();
              ordinals.set(record.elementId, perElement);
              if (!perElement.has(record.key)) perElement.set(record.key, perElement.size + 1);
              observations.push({ element: record.elementId, transition: record.intent, instance: perElement.get(record.key) });
            }
            continue;
          }
          const observation = normalize(command, known);
          if (observation) observations.push(observation);
        }
      }
    } catch (error) {
      if (error instanceof Unsupported) return { status: 'unsupported', reason: error.message };
      return { status: 'error', reason: error instanceof Error ? error.message : String(error) };
    }
    return { status: 'ran', observations };
  },
};
