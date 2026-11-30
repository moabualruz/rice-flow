// A stand-in for the packages/bpmn compiler behind the BpmnCompile seam: it builds a C3 IR from the base tree and merges
// each fragment into its element, the contract the real compiler implements, then seals it with the bpmn package hash so
// `validateIr` can check the result. Replaced by the real compiler when it lands.
import { sealIr } from '@moabualruz/rice-flow-bpmn';

const TASKS = {
  'bpmn:ServiceTask': 'service',
  'bpmn:SendTask': 'send',
  'bpmn:ReceiveTask': 'receive',
  'bpmn:UserTask': 'user',
  'bpmn:ManualTask': 'manual',
  'bpmn:ScriptTask': 'script',
  'bpmn:BusinessRuleTask': 'businessRule',
  'bpmn:Task': 'none',
};
const EVENTS = {
  'bpmn:StartEvent': 'startEvent',
  'bpmn:EndEvent': 'endEvent',
  'bpmn:IntermediateCatchEvent': 'intermediateCatch',
  'bpmn:IntermediateThrowEvent': 'intermediateThrow',
  'bpmn:BoundaryEvent': 'boundaryEvent',
};
const GATEWAYS = {
  'bpmn:ExclusiveGateway': 'exclusive',
  'bpmn:ParallelGateway': 'parallel',
  'bpmn:InclusiveGateway': 'inclusive',
  'bpmn:ComplexGateway': 'complex',
  'bpmn:EventBasedGateway': 'eventBased',
};
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const opt = (key, value) => (value === undefined ? {} : { [key]: value });

function eventDefinition(definition, frag) {
  const ex = frag.expressions ?? {};
  switch (definition?.$type) {
    case undefined:
      return { type: 'none' };
    case 'bpmn:MessageEventDefinition':
      return { type: 'message', ...opt('message', definition.messageRef?.id) };
    case 'bpmn:SignalEventDefinition':
      return { type: 'signal', ...opt('signal', definition.signalRef?.id) };
    case 'bpmn:ErrorEventDefinition':
      return { type: 'error', ...opt('error', definition.errorRef?.id) };
    case 'bpmn:EscalationEventDefinition':
      return { type: 'escalation', ...opt('escalation', definition.escalationRef?.id) };
    case 'bpmn:TimerEventDefinition': {
      const kind = ex.timeDate !== undefined ? 'date' : ex.timeCycle !== undefined ? 'cycle' : 'duration';
      return { type: 'timer', timer: { kind, value: ex.timeDate ?? ex.timeCycle ?? ex.timeDuration ?? 'PT0S' } };
    }
    case 'bpmn:ConditionalEventDefinition':
      return {
        type: 'conditional',
        condition: ex.condition,
        ...opt('variableNames', frag.conditionalFilter?.variables),
        ...opt('variableEvents', frag.conditionalFilter?.events),
      };
    case 'bpmn:TerminateEventDefinition':
      return { type: 'terminate' };
    case 'bpmn:CancelEventDefinition':
      return { type: 'cancel' };
    case 'bpmn:CompensateEventDefinition':
      return { type: 'compensation', waitForCompletion: definition.waitForCompletion !== false };
    case 'bpmn:LinkEventDefinition':
      return { type: 'link', name: definition.name ?? '' };
    default:
      throw new Error(`fake compiler: ${definition.$type}`);
  }
}

export function fakeCompile({ definitions, format, resourceSha256, fragments, feel }) {
  const irs = [];
  const roots = definitions.rootElements ?? [];
  const frag = (id) => fragments.get(id) ?? {};
  const named = (type, map) =>
    roots
      .filter((e) => e.$type === type)
      .map(map)
      .sort(byId);
  const messages = named('bpmn:Message', (m) => ({ id: m.id, name: frag(m.id).expressions?.name ?? m.name ?? m.id, ...opt('correlationKey', frag(m.id).correlationKey) }));
  const signals = named('bpmn:Signal', (s) => ({ id: s.id, name: frag(s.id).expressions?.name ?? s.name ?? s.id }));
  const errors = named('bpmn:Error', (e) => ({ id: e.id, ...opt('code', frag(e.id).expressions?.errorCode ?? e.errorCode), ...opt('name', e.name) }));
  const escalations = named('bpmn:Escalation', (e) => ({ id: e.id, ...opt('code', frag(e.id).expressions?.escalationCode ?? e.escalationCode), ...opt('name', e.name) }));

  for (const process of roots.filter((e) => e.$type === 'bpmn:Process')) {
    const elements = [];
    const flows = [];
    const scopes = [];
    const walk = (container, scopeId, kind, parent, owner) => {
      const scope = { id: scopeId, kind, ...opt('parent', parent), ...opt('owner', owner), elements: [], startEvents: [] };
      scopes.push(scope);
      for (const el of container.flowElements ?? []) {
        const f = frag(el.id);
        const common = { id: el.id, scope: scopeId, ...opt('listeners', f.listeners), ...opt('extensions', f.extensions) };
        const activity = { ...opt('loop', f.loop), ...opt('async', f.async) };
        if (f.loop?.kind === 'multiInstance') scopes.push({ id: f.loop.body, kind: 'multiInstanceBody', parent: scopeId, owner: el.id, elements: [], startEvents: [] });
        if (el.$type === 'bpmn:SequenceFlow') {
          flows.push({
            id: el.id,
            scope: scopeId,
            source: el.sourceRef.id,
            target: el.targetRef.id,
            isDefault: el.sourceRef.default?.id === el.id,
            ...opt('condition', f.expressions?.condition),
          });
          continue;
        }
        scope.elements.push(el.id);
        if (TASKS[el.$type]) {
          elements.push({ ...common, kind: 'task', taskType: TASKS[el.$type], io: f.io ?? { inputs: [], outputs: [] }, ...opt('binding', f.binding), ...activity });
        } else if (EVENTS[el.$type]) {
          if (el.$type === 'bpmn:StartEvent') scope.startEvents.push(el.id);
          elements.push({
            ...common,
            kind: EVENTS[el.$type],
            event: eventDefinition(el.eventDefinitions?.[0], f),
            ...(el.$type === 'bpmn:BoundaryEvent' ? { attachedTo: el.attachedToRef.id, interrupting: el.cancelActivity !== false } : {}),
            ...opt('io', f.io),
            ...opt('binding', f.binding),
          });
        } else if (GATEWAYS[el.$type]) {
          elements.push({
            ...common,
            kind: 'gateway',
            gatewayType: GATEWAYS[el.$type],
            ...opt('default', el.default?.id),
            ...opt('activation', f.expressions?.activationCondition),
          });
        } else if (el.$type === 'bpmn:CallActivity') {
          elements.push({
            ...common,
            kind: 'callActivity',
            called: f.called?.element ?? el.calledElement ?? '',
            binding: f.called?.binding ?? { mode: 'latest' },
            propagate: { ...(f.io ?? { inputs: [], outputs: [] }), ...opt('propagateAll', f.called?.propagate) },
            ...activity,
          });
        } else if (el.$type === 'bpmn:SubProcess' || el.$type === 'bpmn:AdHocSubProcess' || el.$type === 'bpmn:Transaction') {
          const kind = f.adHoc ? 'adHocSubProcess' : el.triggeredByEvent ? 'eventSubProcess' : el.$type === 'bpmn:Transaction' ? 'transaction' : 'subProcess';
          elements.push({
            ...common,
            kind: 'subProcess',
            inner: el.id,
            triggeredByEvent: !!el.triggeredByEvent,
            transaction: el.$type === 'bpmn:Transaction',
            ...opt('adHoc', f.adHoc),
            ...opt('io', f.io),
            ...activity,
          });
          walk(el, el.id, kind, scopeId, el.id);
        }
      }
      scope.elements.sort();
      scope.startEvents.sort();
    };
    walk(process, process.id, 'process', undefined, undefined);
    irs.push(
      sealIr({
        schema: 'rice-flow.bpmn-ir/1',
        bpmnProcessId: process.id,
        ...opt('versionTag', frag(process.id).extensions?.versionTag),
        feel: feel.identity,
        elements: elements.sort(byId),
        flows: flows.sort(byId),
        scopes: scopes.sort(byId),
        messages,
        signals,
        errors,
        escalations,
        dataObjects: [],
        dataStores: [],
        source: { format, resourceSha256 },
      }),
    );
  }
  return { irs, diagnostics: [] };
}
