// The pure reducer as a `CorpusSubject` of the owned BPMN execution corpus (rice-flow-bpmn-corpus, contract C5).
// Models are parsed with bpmn-moddle and compiled with the rice-flow-bpmn compiler; FEEL runs on feelin behind the
// engine's ExpressionEvaluator until rice-flow-feel ships its evaluator (the compile half is the same feelin stand-in the
// bpmn package tests use).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { compileBpmn, FEEL_LANGUAGE } from '@moabualruz/rice-flow-bpmn';
import { BpmnModdle } from 'bpmn-moddle';
import { evaluate as feelEvaluate } from 'feelin';
import { standInFeel } from '../../../bpmn/test/support/feelin-compiler.mjs';
import { compileCamunda, compileIngest, ingestCamunda8 } from '../../../camunda/src/index.ts';
import { adHocProblems, initialState, step } from '../../src/index.ts';

const KEY = { start: '2251799813685248', end: '2251799814685248' };

// feelin evaluates FEEL source; temporal and other FEEL values are rendered to JSON by their string form.
function toJson(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map(toJson);
  if (typeof value === 'object' && value.constructor === Object) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toJson(v)]));
  return typeof value.toString === 'function' ? String(value) : null;
}

export const feelinEvaluator = {
  evaluate(program, { variables }) {
    try {
      const result = feelEvaluate(program.source, { ...variables });
      const value = result && typeof result === 'object' && 'value' in result && 'warnings' in result ? result.value : result;
      return { ok: true, value: toJson(value) };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  },
};

const moddle = new BpmnModdle();

// Plain BPMN compiles directly; a Camunda 8 case goes through the Camunda ingest and the compiler with its fragment overlay
// (rice-flow-camunda, U13). Relative imports: rice-flow-camunda depends on this package, so it is no dev dependency here.
export async function compileFile(path, format = 'bpmn') {
  const xml = readFileSync(path, 'utf8');
  if (format === 'camunda8') {
    const ingest = await ingestCamunda8(xml, { feel: standInFeel });
    const { irs, diagnostics } = await compileIngest(xml, ingest, standInFeel, compileCamunda);
    const errors = diagnostics.filter((d) => d.severity === 'error');
    if (irs.length === 0 || errors.length > 0) throw new Error(`${path}: ${errors.map((d) => `${d.code} ${d.message}`).join('; ')}`);
    return [...irs];
  }
  const { rootElement, warnings } = await moddle.fromXML(xml);
  if (warnings.length > 0) throw new Error(`${path}: ${warnings.map((w) => w.message).join('; ')}`);
  const resourceSha256 = createHash('sha256').update(xml).digest('hex');
  const results = compileBpmn(rootElement, { feel: standInFeel, resourceSha256, defaultExpressionLanguage: FEEL_LANGUAGE });
  const failed = results.filter((r) => !r.ir);
  if (failed.length > 0) throw new Error(`${path}: ${failed.flatMap((r) => r.diagnostics.map((d) => `${d.code} ${d.element ?? ''} ${d.message}`)).join('; ')}`);
  return results.map((r) => r.ir);
}

const byKey = (a, b) => (a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0);

// Normalize an engine command into corpus terms (README "Observations").
function normalize(command, state, elementOf) {
  switch (command.type) {
    case 'scheduleJob':
      return {
        command: 'scheduleJob',
        element: command.job.elementId,
        jobType: command.job.type,
        retries: command.job.retries,
        headers: command.job.headers,
        variables: command.job.variables,
      };
    case 'cancelJob':
      return { command: 'cancelJob', element: elementOf.get(`job:${command.jobKey}`) ?? null };
    case 'startTimer':
      return {
        command: 'startTimer',
        element: state.triggers[command.timerId]?.elementId ?? elementOf.get(`timer:${command.timerId}`) ?? null,
        at: command.at.replace(/\.000Z$/, 'Z'),
      };
    case 'cancelTimer':
      return { command: 'cancelTimer', element: elementOf.get(`timer:${command.timerId}`) ?? null };
    case 'openSubscription':
    case 'closeSubscription': {
      const s = command.subscription;
      return { command: command.type, element: s.elementId, kind: s.kind, name: s.name, ...(s.correlationKey !== undefined ? { correlationKey: s.correlationKey } : {}) };
    }
    case 'startChild':
    case 'cancelChild':
      return { command: command.type, element: command.child.elementId, ...(command.child.bpmnProcessId ? { processId: command.child.bpmnProcessId } : {}) };
    case 'evaluateDecision':
      return { command: 'evaluateDecision', element: command.request.elementId, decisionId: command.request.decisionId };
    case 'createUserTask':
    case 'cancelUserTask':
      return { command: command.type, element: command.task.elementId };
    case 'throwSignal':
      return { command: 'throwSignal', element: command.payload.elementId ?? null, name: command.payload.name };
    case 'publishMessage':
      return {
        command: 'publishMessage',
        element: command.payload.elementId ?? null,
        name: command.payload.name,
        ...(command.payload.correlationKey !== undefined ? { correlationKey: command.payload.correlationKey } : {}),
      };
    case 'raiseIncident':
      return { command: 'raiseIncident', element: command.incident.elementId, errorType: command.incident.errorType };
    case 'complete':
      return { command: 'complete', variables: command.variables };
    case 'terminate':
      return { command: 'terminate' };
    default:
      return undefined;
  }
}

// Open items of one element, oldest first.
function openItems(state, kind, element) {
  const owned = (index) =>
    Object.entries(index)
      .filter(([, instanceKey]) => state.instances[instanceKey]?.elementId === element)
      .map(([k]) => k)
      .sort(byKey);
  switch (kind) {
    case 'job':
      return owned(state.jobs);
    case 'userTask':
      return owned(state.userTasks);
    case 'decision':
      return owned(state.decisions);
    case 'child':
      return owned(state.children);
    case 'timer':
      return Object.values(state.triggers)
        .filter((t) => t.kind === 'timer' && t.elementId === element)
        .map((t) => t.id)
        .sort(byKey);
    case 'incident':
      return Object.values(state.incidents)
        .filter((i) => i.elementId === element)
        .map((i) => i.incidentKey)
        .sort(byKey);
  }
  return [];
}

export function toEngineEvent(state, input, options = {}, ir = undefined) {
  const pick = (kind) => {
    const items = openItems(state, kind, input.element);
    const key = items[(input.instance ?? 1) - 1];
    if (key === undefined) throw new Error(`input ${input.type} names ${input.element} #${input.instance ?? 1}, which has no open ${kind}`);
    return key;
  };
  switch (input.type) {
    case 'start':
      return { type: 'start', variables: input.variables ?? {}, key: KEY, options, ...(input.startEvent ? { startEvent: input.startEvent } : {}) };
    case 'jobCompleted':
      return { type: 'jobCompleted', jobKey: pick('job'), payload: { variables: input.variables ?? {} } };
    case 'jobFailed':
      return { type: 'jobFailed', jobKey: pick('job'), payload: { retries: input.retries, ...(input.errorMessage ? { errorMessage: input.errorMessage } : {}) } };
    case 'jobError':
      return { type: 'jobError', jobKey: pick('job'), payload: { errorCode: input.errorCode, variables: input.variables ?? {} } };
    case 'timerFired':
      return { type: 'timerFired', timerId: pick('timer') };
    case 'message': {
      const subs = Object.values(state.triggers)
        .filter(
          (t) => t.kind === 'message' && t.subscription?.name === input.name && (input.correlationKey === undefined || t.subscription?.correlationKey === input.correlationKey),
        )
        .sort((a, b) => byKey(a.id, b.id));
      if (input.expectDelivery === false) {
        if (subs.length > 0) throw new Error(`message ${input.name} matched an open subscription`);
        return undefined;
      }
      if (subs.length === 0) throw new Error(`message ${input.name} matched no open subscription`);
      return { type: 'message', subscriptionId: subs[0].id, messageKey: '1', variables: input.variables ?? {} };
    }
    case 'signal':
      return { type: 'signal', name: input.name, variables: input.variables ?? {} };
    case 'userTaskCompleted':
      return { type: 'userTaskCompleted', userTaskKey: pick('userTask'), variables: input.variables ?? {} };
    case 'decisionEvaluated':
      return { type: 'decisionEvaluated', requestId: pick('decision'), result: { value: input.result } };
    case 'childCompleted':
      return { type: 'childCompleted', childKey: pick('child'), payload: { variables: input.variables ?? {} } };
    case 'childFailed':
      return { type: 'childFailed', childKey: pick('child'), payload: input.errorCode !== undefined ? { errorCode: input.errorCode } : {} };
    case 'setVariables': {
      let scopeKey = state.processInstanceKey;
      if (input.element) {
        const found = Object.values(state.instances)
          .filter((i) => i.elementId === input.element)
          .map((i) => i.key)
          .sort(byKey);
        if (found.length === 0) throw new Error(`setVariables names ${input.element}, which has no live instance`);
        scopeKey = found[0];
      }
      return { type: 'setVariables', scopeKey, variables: input.variables };
    }
    case 'resolveIncident':
      return { type: 'resolveIncident', incidentKey: pick('incident') };
    case 'activateElements': {
      // Selects activities of the named ad hoc subprocess; with expectRejected the case asserts the engine refuses it.
      const keys = Object.values(state.instances)
        .filter((i) => i.elementId === input.element)
        .map((i) => i.key)
        .sort(byKey);
      const key = keys[(input.instance ?? 1) - 1];
      if (key === undefined) throw new Error(`activateElements names ${input.element}, which has no live instance`);
      const refused = adHocProblems(ir, state, key, input.elements ?? []).length > 0;
      if (input.expectRejected === true) {
        if (!refused) throw new Error(`activateElements ${JSON.stringify(input.elements)} was expected to be refused`);
        return undefined;
      }
      if (refused) throw new Error(`activateElements ${JSON.stringify(input.elements)} was refused: ${adHocProblems(ir, state, key, input.elements ?? []).join('; ')}`);
      return { type: 'activateElements', elementInstanceKey: key, elements: input.elements, ...(input.variables ? { variables: input.variables } : {}) };
    }
    case 'cancel':
      return { type: 'cancel' };
  }
  throw new Error(`unknown input ${input.type}`);
}

export async function runOnReducer(testCase) {
  const irs = await compileFile(testCase.bpmnPath, testCase.format);
  for (const called of testCase.calledBpmnPaths) irs.push(...(await compileFile(called, testCase.format)));
  const ir = irs[0];
  let state = initialState();
  let now = testCase.clock;
  const observations = [];
  const ordinals = new Map();
  const elementOf = new Map();
  for (const input of testCase.inputs) {
    if (input.now) now = input.now;
    const event = toEngineEvent(state, input, testCase.options ?? {}, ir);
    if (!event) continue;
    const before = state;
    const { state: next, commands } = step(ir, state, event, { now: new Date(Date.parse(now)).toISOString(), feel: feelinEvaluator });
    for (const command of commands) {
      if (command.type === 'project') {
        for (const record of command.records) {
          if (record.valueType === 'job' && record.elementId) elementOf.set(`job:${record.key}`, record.elementId);
          if (record.valueType === 'timer' && record.elementId) elementOf.set(`timer:${record.key}`, record.elementId);
          if (record.valueType !== 'elementInstance') continue;
          const perElement = ordinals.get(record.elementId) ?? new Map();
          ordinals.set(record.elementId, perElement);
          if (!perElement.has(record.key)) perElement.set(record.key, perElement.size + 1);
          observations.push({ element: record.elementId, transition: record.intent, instance: perElement.get(record.key) });
        }
      }
    }
    for (const command of commands) {
      if (command.type === 'project') continue;
      const normalized = normalize(command, next.triggers[command.timerId] ? next : before, elementOf);
      if (normalized) observations.push(normalized);
    }
    state = next;
  }
  return { status: 'ran', observations };
}

export const reducerSubject = { name: 'bpmn-runtime reducer', run: (testCase) => runOnReducer(testCase) };
