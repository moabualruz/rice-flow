// The real BpmnCompile: the packages/bpmn compiler reads only standard BPMN, so this module (1) rewrites the base
// expression sites of a fresh copy of the tree to the text the fragments decided (FEEL source, or a literal marked
// non-FEEL), (2) compiles it with `compileBpmn`, (3) overlays every fragment field onto the compiled IR and (4) seals and
// validates the result. `droppedByCompile` (convert.ts) then reports whatever the IR still cannot carry.
import {
  type BpmnIr,
  compileBpmn,
  FEEL_LANGUAGE,
  type IoMapping,
  type IrElement,
  type IrEventDefinition,
  type IrExpression,
  type IrSingleEventDefinition,
  type ModdleNode,
  sealIr,
  validateIr,
  XPATH_LANGUAGE,
} from '@moabualruz/rice-flow-bpmn';
import type { Json } from '@moabualruz/rice-flow-feel';
import { juelCompiler } from '@moabualruz/rice-flow-juel';
import { JUEL_LANGUAGE } from './camunda7/ingest.js';
import type { BpmnCompile, CompileInput, CompileOutput } from './convert.js';
import type { ConversionDiagnostic } from './diagnostics.js';
import { isFeelProgram } from './feel.js';
import type { ElementFragment, ExpressionSite } from './fragment.js';
import { type ModdleElement, parseBpmn } from './moddle.js';
import { child, many } from './moddle-util.js';

const NO_IO: IoMapping = { inputs: [], outputs: [] };

/** Compiles an ingested Camunda resource to sealed, validated IRs, one per process. */
export const compileCamunda: BpmnCompile = async (input: CompileInput): Promise<CompileOutput> => {
  const { elementsById, definitions } = await parseBpmn(input.xml, input.format === 'bpmn' ? 'bpmn' : input.format);
  normalize(elementsById, input.fragments);
  const results = compileBpmn(definitions as unknown as ModdleNode, {
    feel: input.feel,
    resourceSha256: input.resourceSha256,
    format: input.format,
    defaultExpressionLanguage: FEEL_LANGUAGE,
    languages: { juel: juelCompiler },
    // The fragments carry the Camunda bindings; the plan C5 defaults would bind tasks the converters chose to leave unbound.
    defaultTaskBindings: false,
  });
  const diagnostics: ConversionDiagnostic[] = [];
  const irs: BpmnIr[] = [];
  for (const result of results) {
    for (const d of result.diagnostics) diagnostics.push({ code: d.code, severity: d.severity, message: d.message, ...(d.element ? { element: d.element } : {}) });
    if (!result.ir) continue;
    const ir = overlay(result.ir, input.fragments);
    const invalid = validateIr(ir);
    if (invalid.length) {
      for (const d of invalid)
        diagnostics.push({ code: 'camunda.ir-invalid', severity: 'error', message: `${d.code}: ${d.message}`, ...(d.element ? { element: d.element } : {}) });
      continue;
    }
    irs.push(ir);
  }
  return { irs, diagnostics };
};

// ---- 1. Base expression sites -------------------------------------------------------------------

// A program is written in its own language, so `compileBpmn` compiles it the same way (JUEL with `languages.juel`, which
// applies the site's expected type); a literal is marked non-FEEL.
function setText(expression: ModdleElement | undefined, value: IrExpression | undefined): void {
  if (!expression || value === undefined) return;
  if (typeof value !== 'string' && value.kind === 'juel') {
    expression.set('body', value.source);
    expression.set('language', JUEL_LANGUAGE);
  } else if (isFeelProgram(value)) {
    expression.set('body', value.source);
    expression.set('language', FEEL_LANGUAGE);
  } else if (typeof value !== 'string') {
    expression.set('body', value.source);
    expression.set('language', 'language' in value ? value.language : XPATH_LANGUAGE);
  } else {
    expression.set('body', value);
    expression.set('language', XPATH_LANGUAGE);
  }
}

function normalize(elementsById: Readonly<Record<string, ModdleElement>>, fragments: ReadonlyMap<string, ElementFragment>): void {
  for (const [id, fragment] of fragments) {
    const element = elementsById[id];
    if (!element) continue;
    const ex: Partial<Record<ExpressionSite, IrExpression>> = { ...fragment.expressions };
    for (const [site, value] of Object.entries(ex) as [ExpressionSite, NonNullable<(typeof ex)[ExpressionSite]>][]) {
      switch (site) {
        case 'condition':
          if (element.$type === 'bpmn:SequenceFlow') setText(child(element, 'conditionExpression'), value);
          else setText(child(eventDefinition(element, 'bpmn:ConditionalEventDefinition'), 'condition'), value);
          break;
        case 'activationCondition':
          setText(child(element, 'activationCondition'), value);
          break;
        case 'timeDate':
        case 'timeDuration':
        case 'timeCycle':
          setText(child(eventDefinition(element, 'bpmn:TimerEventDefinition'), site), value);
          break;
        default:
          break;
      }
    }
    // Loops and ad hoc completion conditions: the fragment holds the compiled programs; the base text must compile too.
    const loop = child(element, 'loopCharacteristics');
    if (loop && fragment.loop?.kind === 'multiInstance') {
      setText(child(loop, 'loopCardinality'), fragment.loop.cardinality ?? ex.loopCardinality);
      setText(child(loop, 'completionCondition'), fragment.loop.completionCondition ?? ex.completionCondition);
    }
    if (fragment.adHoc?.completionCondition) setText(child(element, 'completionCondition'), fragment.adHoc.completionCondition);
    // A Camunda call activity names its process in an extension; the base attribute only has to be present.
    if (element.$type === 'bpmn:CallActivity' && fragment.called) {
      element.set('calledElement', typeof fragment.called.element === 'string' ? fragment.called.element : fragment.called.element.source);
    }
  }
}

function eventDefinition(element: ModdleElement, type: string): ModdleElement | undefined {
  return many(element, 'eventDefinitions').find((d) => d.$type === type);
}

// ---- 3. Overlay ----------------------------------------------------------------------------------

function overlay(ir: BpmnIr, fragments: ReadonlyMap<string, ElementFragment>): BpmnIr {
  const elements = ir.elements.map((element) => {
    const fragment = fragments.get(element.id);
    return fragment ? overlayElement(element, fragment) : element;
  });
  // Sequence flows carry vendor extension data (Camunda 7 `camunda:properties`); conditions are compiled from the base tree.
  const flows = ir.flows.map((flow) => {
    const f = fragments.get(flow.id);
    return f ? { ...flow, ...withExtensions(f) } : flow;
  });
  const messages = ir.messages.map((message) => {
    const f = fragments.get(message.id);
    if (!f) return message;
    return {
      ...message,
      ...(f.expressions?.name !== undefined ? { name: f.expressions.name } : {}),
      ...(f.correlationKey !== undefined && isFeelProgram(f.correlationKey) ? { correlationKey: f.correlationKey } : {}),
      ...withExtensions(f),
    };
  });
  const signals = ir.signals.map((signal) => {
    const f = fragments.get(signal.id);
    return f ? { ...signal, ...(f.expressions?.name !== undefined ? { name: f.expressions.name } : {}), ...withExtensions(f) } : signal;
  });
  const errors = ir.errors.map((error) => {
    const f = fragments.get(error.id);
    return f ? { ...error, ...(f.expressions?.errorCode !== undefined ? { code: f.expressions.errorCode } : {}), ...withExtensions(f) } : error;
  });
  const escalations = ir.escalations.map((escalation) => {
    const f = fragments.get(escalation.id);
    return f ? { ...escalation, ...(f.expressions?.escalationCode !== undefined ? { code: f.expressions.escalationCode } : {}), ...withExtensions(f) } : escalation;
  });
  const process = fragments.get(ir.bpmnProcessId);
  const { versionTag, ...processExtensions } = process?.extensions ?? {};
  const { sha256: _old, ...rest } = ir;
  const body = {
    ...rest,
    ...(typeof versionTag === 'string' ? { versionTag } : {}),
    ...(process?.listeners?.length ? { listeners: process.listeners } : {}),
    ...(Object.keys(processExtensions).length ? { extensions: processExtensions } : {}),
    elements,
    flows,
    messages,
    signals,
    errors,
    escalations,
  };
  // JUEL programs the overlay placed (mappings, user task fields, scripts) pin the JUEL evaluator like compiled ones do.
  const juel = !body.evaluators?.juel && hasJuel({ elements, messages, signals, errors, escalations });
  return sealIr({ ...body, ...(juel ? { evaluators: { ...body.evaluators, juel: juelCompiler.identity } } : {}) });
}

function hasJuel(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasJuel);
  if (!value || typeof value !== 'object') return false;
  if ((value as { kind?: unknown }).kind === 'juel' && 'evaluator' in value) return true;
  return Object.values(value).some(hasJuel);
}

function withExtensions(f: ElementFragment): { extensions?: Readonly<Record<string, Json>> } {
  return f.extensions && Object.keys(f.extensions).length ? { extensions: f.extensions } : {};
}

function overlayElement(element: IrElement, f: ElementFragment): IrElement {
  const common = {
    ...(f.listeners?.length ? { listeners: f.listeners } : {}),
    ...(f.extensions && Object.keys(f.extensions).length ? { extensions: { ...element.extensions, ...f.extensions } } : {}),
  };
  const async = f.async && (f.async.before || f.async.after) ? { async: f.async } : {};
  switch (element.kind) {
    case 'task':
      return { ...element, ...common, ...async, ...(f.binding ? { binding: f.binding } : {}), ...(f.io ? { io: f.io } : {}), ...(f.loop ? { loop: f.loop } : {}) };
    case 'subProcess':
      return {
        ...element,
        ...common,
        ...async,
        ...(f.binding && f.binding.kind === 'job' ? { binding: f.binding } : {}),
        ...(f.io ? { io: f.io } : {}),
        ...(f.loop ? { loop: f.loop } : {}),
        ...(f.adHoc ? { adHoc: f.adHoc } : {}),
      };
    case 'callActivity':
      return {
        ...element,
        ...common,
        ...async,
        ...(f.loop ? { loop: f.loop } : {}),
        ...(f.called ? { called: f.called.element, binding: f.called.binding } : {}),
        propagate: {
          ...(f.io ?? (f.called ? NO_IO : element.propagate)),
          ...(f.called ? { propagateAll: f.called.propagate } : element.propagate.propagateAll ? { propagateAll: element.propagate.propagateAll } : {}),
        },
      };
    case 'gateway':
      return { ...element, ...common, ...async };
    default: {
      const event = f.conditionalFilter ? withFilter(element.event, f.conditionalFilter) : element.event;
      const binding = f.binding && f.binding.kind === 'job' ? { binding: f.binding } : {};
      return { ...element, ...common, ...async, event, ...binding, ...(f.io ? { io: f.io } : {}) };
    }
  }
}

function withFilter(event: IrEventDefinition, filter: NonNullable<ElementFragment['conditionalFilter']>): IrEventDefinition {
  const apply = (d: IrSingleEventDefinition): IrSingleEventDefinition =>
    d.type === 'conditional' ? { ...d, ...(filter.variables ? { variableNames: filter.variables } : {}), ...(filter.events ? { variableEvents: filter.events } : {}) } : d;
  if (event.type !== 'multiple') return apply(event);
  const first = event.definitions.find((d) => d.type === 'conditional');
  return { ...event, definitions: event.definitions.map((d) => (d === first ? apply(d) : d)) };
}
