// Terse IR builders for reducer tests. They emit the contract C3 shape of `rice-flow-bpmn` directly (so tests do not
// depend on the BPMN compiler or XML interchange), seal it with `sealIr` and refuse anything `validateIr` rejects.
// Elements default to the process scope `p`; `inside(subprocessId, ...)` moves them into a subprocess scope.
import { sealIr, validateIr } from '@moabualruz/rice-flow-bpmn';
import { feel, TEST_FEEL } from './feel.mjs';

export { feel };

const NO_IO = Object.freeze({ inputs: [], outputs: [] });
const LATEST = Object.freeze({ mode: 'latest' });

const expr = (source) => (typeof source === 'string' ? feel(source) : source);
export const io = ({ inputs = {}, outputs = {} } = {}) => ({
  inputs: Object.entries(inputs).map(([target, source]) => ({ target, source: expr(source) })),
  outputs: Object.entries(outputs).map(([target, source]) => ({ target, source: expr(source) })),
});

export const none = () => ({ type: 'none' });
export const message = (messageId) => ({ type: 'message', message: messageId });
export const signal = (signalId) => ({ type: 'signal', signal: signalId });
export const timer = (kind, value) => ({ type: 'timer', timer: { kind, value } });
export const conditional = (source) => ({ type: 'conditional', condition: feel(source) });
export const link = (name) => ({ type: 'link', name });
export const errorDef = (errorId) => ({ type: 'error', ...(errorId ? { error: errorId } : {}) });
export const escalationDef = (escalationId) => ({ type: 'escalation', ...(escalationId ? { escalation: escalationId } : {}) });
export const compensationDef = (activity, waitForCompletion = true) => ({ type: 'compensation', ...(activity ? { activity } : {}), waitForCompletion });
export const cancelDef = () => ({ type: 'cancel' });
export const terminateDef = () => ({ type: 'terminate' });
export const multiple = (parallel, ...definitions) => ({ type: 'multiple', parallel, definitions });

export const start = (id, event = none(), extra = {}) => ({ kind: 'startEvent', id, scope: 'p', event, ...extra });
export const end = (id, event = none(), extra = {}) => ({ kind: 'endEvent', id, scope: 'p', event, ...extra });
export const catchEvent = (id, event, extra = {}) => ({ kind: 'intermediateCatch', id, scope: 'p', event, ...extra });
export const throwEvent = (id, event, extra = {}) => ({ kind: 'intermediateThrow', id, scope: 'p', event, ...extra });
export const boundary = (id, attachedTo, event, extra = {}) => ({ kind: 'boundaryEvent', id, scope: 'p', attachedTo, event, interrupting: true, ...extra });

export const task = (id, extra = {}) => ({ kind: 'task', id, scope: 'p', taskType: 'none', io: NO_IO, ...extra });
export const job = (type, extra = {}) => ({ kind: 'job', mode: 'job', type, retries: 3, headers: {}, ...extra });
export const serviceTask = (id, type = id, extra = {}) => task(id, { taskType: 'service', binding: job(type), ...extra });
export const userTask = (id, extra = {}) => task(id, { taskType: 'user', binding: { kind: 'userTask', headers: {} }, ...extra });
export const scriptTask = (id, expression, resultVariable, extra = {}) =>
  task(id, { taskType: 'script', binding: { kind: 'feelScript', expression: feel(expression), resultVariable }, ...extra });
export const ruleTask = (id, decisionId, resultVariable, extra = {}) =>
  task(id, { taskType: 'businessRule', binding: { kind: 'decision', decisionId, binding: LATEST, resultVariable }, ...extra });
export const receiveTask = (id, messageId, extra = {}) => task(id, { taskType: 'receive', ...(messageId === undefined ? {} : { message: messageId }), ...extra });

export const gateway = (id, gatewayType, extra = {}) => ({ kind: 'gateway', id, scope: 'p', gatewayType, ...extra });
export const xor = (id, extra) => gateway(id, 'exclusive', extra);
export const and = (id, extra) => gateway(id, 'parallel', extra);
export const or = (id, extra) => gateway(id, 'inclusive', extra);
export const complex = (id, activation, extra = {}) => gateway(id, 'complex', { ...(activation ? { activation: feel(activation) } : {}), ...extra });
export const eventGateway = (id, extra) => gateway(id, 'eventBased', extra);

export const subProcess = (id, extra = {}) => ({ kind: 'subProcess', id, scope: 'p', inner: id, triggeredByEvent: false, transaction: false, ...extra });
export const eventSubProcess = (id, extra = {}) => subProcess(id, { triggeredByEvent: true, ...extra });
export const transaction = (id, extra = {}) => subProcess(id, { transaction: true, ...extra });
export const callActivity = (id, called, extra = {}) => ({ kind: 'callActivity', id, scope: 'p', called, binding: LATEST, propagate: NO_IO, ...extra });

// Multi-instance loop characteristics; the body scope is `<activityId>#body`, filled in by `process`.
export const multiInstance = ({ sequential = false, cardinality, inputCollection, inputElement, outputCollection, outputElement, completionCondition } = {}) => ({
  kind: 'multiInstance',
  sequential,
  body: '',
  behavior: 'all',
  ...(cardinality !== undefined ? { cardinality: feel(String(cardinality)) } : {}),
  ...(inputCollection !== undefined ? { inputCollection: feel(inputCollection) } : {}),
  ...(inputElement !== undefined ? { inputElement } : {}),
  ...(outputCollection !== undefined ? { outputCollection } : {}),
  ...(outputElement !== undefined ? { outputElement: feel(outputElement) } : {}),
  ...(completionCondition !== undefined ? { completionCondition: feel(completionCondition) } : {}),
});
export const standardLoop = ({ condition, testBefore = false, maximum } = {}) => ({
  kind: 'standard',
  testBefore,
  ...(condition !== undefined ? { condition: feel(condition) } : {}),
  ...(maximum !== undefined ? { maximum } : {}),
});

// Put elements into a subprocess scope.
export const inside = (scopeElement, ...elements) => elements.map((e) => ({ ...e, scope: scopeElement }));

// flow('a', 'b') or flow('a', 'b', { condition: 'x > 1' }) or flow('a', 'b', { isDefault: true }).
export const flow = (source, target, { condition, isDefault = false, id } = {}) => ({
  id: id ?? `${source}->${target}`,
  source,
  target,
  isDefault,
  ...(condition !== undefined ? { condition: feel(condition) } : {}),
});

// chain('a', 'b', 'c') = flows a->b, b->c.
export const chain = (...ids) => ids.slice(1).map((id, i) => flow(ids[i], id));

const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const sorted = (ids) => [...ids].sort();

export function process({ id = 'p', elements: input, flows = [], messages = [], signals = [], errors = [], escalations = [], dataObjects = [] }) {
  const elements = input.map((e) => {
    const out = { ...e, scope: e.scope === 'p' ? id : e.scope };
    if (out.loop?.kind === 'multiInstance') out.loop = { ...out.loop, body: `${out.id}#body` };
    return out;
  });
  const scopeOf = new Map(elements.map((e) => [e.id, e.scope]));
  const scopes = [{ id, kind: 'process' }];
  for (const e of elements) {
    if (e.kind === 'subProcess')
      scopes.push({
        id: e.inner,
        kind: e.triggeredByEvent ? 'eventSubProcess' : e.transaction ? 'transaction' : e.adHoc ? 'adHocSubProcess' : 'subProcess',
        parent: e.scope,
        owner: e.id,
      });
    if (e.loop?.kind === 'multiInstance') scopes.push({ id: e.loop.body, kind: 'multiInstanceBody', parent: e.scope, owner: e.id });
  }
  const members = (scopeId) => elements.filter((e) => e.scope === scopeId);
  const ir = {
    schema: 'rice-flow.bpmn-ir/1',
    bpmnProcessId: id,
    feel: TEST_FEEL,
    elements: elements.sort(byId),
    flows: flows.map((f) => ({ ...f, scope: scopeOf.get(f.source) ?? id })).sort(byId),
    scopes: scopes
      .map((s) => ({
        ...s,
        elements: sorted(members(s.id).map((e) => e.id)),
        startEvents: sorted(
          members(s.id)
            .filter((e) => e.kind === 'startEvent')
            .map((e) => e.id),
        ),
      }))
      .sort(byId),
    messages: messages.map((m) => (typeof m === 'string' ? { id: m, name: m } : { ...m, ...(m.correlationKey ? { correlationKey: feel(m.correlationKey) } : {}) })).sort(byId),
    signals: signals.map((s) => ({ id: s, name: s })).sort(byId),
    errors: errors.map((e) => (typeof e === 'string' ? { id: e, code: e } : e)).sort(byId),
    escalations: escalations.map((e) => (typeof e === 'string' ? { id: e, code: e } : e)).sort(byId),
    dataObjects: dataObjects.map((d) => ({ isCollection: false, ...d, scope: d.scope ?? id })).sort(byId),
    dataStores: [],
    source: { format: 'bpmn', resourceSha256: '0'.repeat(64) },
  };
  const sealed = sealIr(ir);
  const problems = validateIr(sealed);
  if (problems.length > 0) throw new Error(`test IR ${id} is invalid: ${JSON.stringify(problems)}`);
  return sealed;
}

// An ad hoc subprocess: ordering, completion condition, cancelRemainingInstances and the initial active elements.
export const adHocSubProcess = (id, { ordering = 'parallel', completionCondition, cancelRemainingInstances = false, activeElements } = {}, extra = {}) =>
  subProcess(id, {
    adHoc: {
      ordering,
      cancelRemainingInstances,
      ...(completionCondition !== undefined ? { completionCondition: feel(completionCondition) } : {}),
      ...(activeElements !== undefined ? { activeElements: feel(activeElements) } : {}),
    },
    ...extra,
  });
