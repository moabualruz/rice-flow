// Camunda 8 export: write fragments back as `zeebe:*` extensions and FEEL `=` expressions onto a base BPMN tree. The base
// tree is re-read with the Camunda 8 moddle and every existing Camunda extension (zeebe or camunda namespace) is removed
// first, so the output carries only what the fragments say. Anything a fragment holds that Camunda 8 cannot express is
// reported as a lossy diagnostic, never dropped silently.

import type { DecisionBinding, FeelScript, IoParameter, IrExpression, IrListener, JobBinding, ResourceBinding, UserTaskBinding } from '@moabualruz/rice-flow-bpmn';
import type { Json } from '@moabualruz/rice-flow-feel';
import zeebeDescriptor from 'zeebe-bpmn-moddle/resources/zeebe.json' with { type: 'json' };
import { type ConversionDiagnostic, Diagnostics } from '../diagnostics.js';
import { rootExpressionSite, writeCamunda8 } from '../expression.js';
import { isFeelProgram } from '../feel.js';
import { bindingKind, type ElementFragment, type ExpressionSite } from '../fragment.js';
import { CAMUNDA_NS, type CamundaModdle, createModdle, type Dialect, MODELER_NS, type ModdleElement, writeBpmn, ZEEBE_NS } from '../moddle.js';
import { child, many } from '../moddle-util.js';

export const CAMUNDA8_PLATFORM_VERSION = '8.10.0';

const KNOWN_EXTENSIONS = new Set([
  'modeler',
  'versionTag',
  'properties',
  'userTaskForms',
  'linkedResources',
  'jobPriority',
  'adHocOutput',
  'startForm',
  'jobWorkerTaskDefinition',
  'agentDefinition',
  'retryCounter',
  'taskHeaders',
  'businessId',
  'userTaskImplementation',
]);

const EXECUTION_EVENTS = new Set(['start', 'end']);

// Attributes the zeebe descriptor adds to BPMN elements (types with `extends`); moddle stores them under their local name.
const ZEEBE_EXTENSION_ATTRIBUTES = zeebeDescriptor.types.filter((t) => 'extends' in t).flatMap((t) => (t.properties ?? []).map((p) => p.name));

export interface ExportResult {
  readonly xml: string;
  readonly diagnostics: readonly ConversionDiagnostic[];
}

export async function exportCamunda8(definitions: ModdleElement, sourceDialect: Dialect, fragments: ReadonlyMap<string, ElementFragment>): Promise<ExportResult> {
  const moddle = createModdle('camunda8');
  const base = await writeBpmn(definitions, sourceDialect);
  const { rootElement, elementsById } = await moddle.fromXML(base, 'bpmn:Definitions');
  const diagnostics = new Diagnostics();
  const prefixes = foreignPrefixes(rootElement);
  for (const element of Object.values(elementsById)) {
    strip(element, prefixes);
    const site = rootExpressionSite(element.$type);
    if (sourceDialect === 'camunda7' && site) {
      const text = element.get(site);
      if (typeof text === 'string') element.set(site, writeCamunda8(text));
    }
  }
  stripLoops(Object.values(elementsById), prefixes);
  const writer = new Camunda8Writer(moddle, diagnostics);
  for (const [id, fragment] of fragments) {
    const element = elementsById[id];
    if (!element) {
      diagnostics.error('camunda8.export-element-missing', `fragment for ${id} has no element in the base tree`, id);
      continue;
    }
    writer.write(element, fragment);
  }
  rootElement.$attrs ??= {};
  const attrs = rootElement.$attrs;
  for (const [key, value] of Object.entries({ ...attrs })) if (key.startsWith('xmlns:') && value === CAMUNDA_NS) delete attrs[key];
  attrs['xmlns:zeebe'] = ZEEBE_NS;
  attrs['xmlns:modeler'] = MODELER_NS;
  attrs['modeler:executionPlatform'] = 'Camunda Cloud';
  attrs['modeler:executionPlatformVersion'] = CAMUNDA8_PLATFORM_VERSION;
  return { xml: (await moddle.toXML(rootElement, { format: true })).xml, diagnostics: diagnostics.list };
}

// Prefixes bound to a Camunda namespace on the root element; the Camunda 8 moddle sees camunda attributes as plain $attrs.
function foreignPrefixes(root: ModdleElement): Set<string> {
  const out = new Set<string>(['zeebe', 'camunda']);
  for (const [key, value] of Object.entries(root.$attrs ?? {})) if (key.startsWith('xmlns:') && (value === CAMUNDA_NS || value === ZEEBE_NS)) out.add(key.slice(6));
  return out;
}

function isForeign(element: ModdleElement, prefixes: Set<string>): boolean {
  const at = element.$type.indexOf(':');
  return at > 0 && prefixes.has(element.$type.slice(0, at));
}

function strip(element: ModdleElement, prefixes: Set<string>): void {
  const extension = child(element, 'extensionElements');
  if (extension) {
    const kept = many(extension, 'values').filter((v) => !isForeign(v, prefixes));
    if (kept.length) extension.set('values', kept);
    else element.set('extensionElements', undefined);
  }
  for (const key of Object.keys(element.$attrs ?? {})) {
    const at = key.indexOf(':');
    if (at > 0 && prefixes.has(key.slice(0, at)) && !key.startsWith('xmlns:')) delete element.$attrs?.[key];
  }
  for (const name of ZEEBE_EXTENSION_ATTRIBUTES) if (element.get(`zeebe:${name}`) !== undefined) element.set(`zeebe:${name}`, undefined);
}

function stripLoops(elements: ModdleElement[], prefixes: Set<string>): void {
  for (const element of elements) {
    const loop = child(element, 'loopCharacteristics');
    if (loop) strip(loop, prefixes);
    for (const definition of many(element, 'eventDefinitions')) strip(definition, prefixes);
  }
}

class Camunda8Writer {
  constructor(
    private readonly moddle: CamundaModdle,
    private readonly diagnostics: Diagnostics,
  ) {}

  write(element: ModdleElement, fragment: ElementFragment): void {
    const id = fragment.element;
    const values: ModdleElement[] = [];
    const extensions = fragment.extensions ?? {};
    const z = (type: string, attrs: Record<string, unknown> = {}) => this.moddle.create(`zeebe:${type}`, clean(attrs));

    const binding = fragment.binding;
    if (binding) {
      const kind = bindingKind(binding);
      if (kind === 'job') values.push(...this.job(id, binding as JobBinding));
      else if (kind === 'decision') values.push(this.decision(id, binding as DecisionBinding));
      else if (kind === 'script') values.push(this.script(binding as FeelScript));
      else values.push(...this.userTask(binding as UserTaskBinding, extensions.userTaskImplementation === 'jobWorker'));
    }
    if (extensions.taskHeaders && typeof extensions.taskHeaders === 'object') values.push(this.headers(extensions.taskHeaders as Record<string, string>));

    if (fragment.io) {
      const parameter = (type: 'Input' | 'Output') => (p: IoParameter) => {
        if (p.scope === 'local') this.diagnostics.warning('camunda8.export-local-scope', `${type} mapping to ${p.target} loses local scope in Camunda 8`, id, true);
        return z(type, { target: p.target, ...(p.source === undefined ? {} : { source: writeCamunda8(p.source) }) });
      };
      values.push(z('IoMapping', { inputParameters: fragment.io.inputs.map(parameter('Input')), outputParameters: fragment.io.outputs.map(parameter('Output')) }));
      if (fragment.io.propagateAll) this.diagnostics.info('camunda8.export-propagate', 'IO propagateAll is written through zeebe:calledElement', id);
    }

    if (fragment.called) {
      const { called } = fragment;
      values.push(
        z('CalledElement', {
          processId: writeCamunda8(called.element),
          ...(called.propagate.toParent ? {} : { propagateAllChildVariables: false }),
          ...(called.propagate.toChild ? {} : { propagateAllParentVariables: false }),
          ...this.binding(id, called.binding),
          ...(typeof extensions.businessId === 'string' ? { businessId: extensions.businessId } : {}),
        }),
      );
    }

    if (fragment.correlationKey !== undefined) values.push(z('Subscription', { correlationKey: writeCamunda8(fragment.correlationKey) }));

    if (fragment.listeners?.length) values.push(...this.listeners(id, fragment.listeners));

    if (fragment.conditionalFilter) {
      const { variables, events } = fragment.conditionalFilter;
      values.push(z('ConditionalFilter', { variableNames: variables?.join(','), variableEvents: events?.join(',') }));
    }

    if (fragment.adHoc) {
      const { adHoc } = fragment;
      element.set('ordering', adHoc.ordering === 'sequential' ? 'Sequential' : 'Parallel');
      element.set('cancelRemainingInstances', adHoc.cancelRemainingInstances ? undefined : false);
      element.set('completionCondition', adHoc.completionCondition ? this.formal(`=${adHoc.completionCondition.source}`) : undefined);
      const output = (extensions.adHocOutput ?? {}) as Record<string, string>;
      if (adHoc.activeElements || output.outputCollection !== undefined || output.outputElement !== undefined) {
        values.push(z('AdHoc', { activeElementsCollection: adHoc.activeElements ? `=${adHoc.activeElements.source}` : undefined, ...output }));
      }
    }
    if (fragment.loop) this.loop(id, element, fragment.loop);
    if (fragment.expressions) this.expressions(id, element, fragment.expressions);
    if (fragment.async && (fragment.async.before || fragment.async.after)) {
      this.diagnostics.info('camunda8.export-async', 'async continuations have no Camunda 8 equivalent (every wait state is persisted); not written', id, true);
    }

    if (typeof extensions.versionTag === 'string') values.push(z('VersionTag', { value: extensions.versionTag }));
    if (extensions.properties && typeof extensions.properties === 'object') {
      values.push(z('Properties', { properties: Object.entries(extensions.properties as Record<string, string>).map(([name, value]) => z('Property', { name, value })) }));
    }
    if (extensions.userTaskForms && typeof extensions.userTaskForms === 'object') {
      for (const [formId, formBody] of Object.entries(extensions.userTaskForms as Record<string, string>)) values.push(z('UserTaskForm', { id: formId, body: formBody }));
    }
    if (Array.isArray(extensions.linkedResources)) {
      values.push(z('LinkedResources', { values: (extensions.linkedResources as Record<string, string>[]).map((r) => z('LinkedResource', { ...r })) }));
    }
    if (typeof extensions.jobPriority === 'string') values.push(z('JobPriorityDefinition', { priority: extensions.jobPriority }));
    for (const key of ['agentDefinition', 'startForm', 'jobWorkerTaskDefinition'] as const) if (extensions[key]) values.push(this.fromJson(extensions[key]));
    if (typeof extensions.retryCounter === 'string') element.set('zeebe:retryCounter', extensions.retryCounter);
    if (extensions.modeler && typeof extensions.modeler === 'object') {
      for (const [name, value] of Object.entries(extensions.modeler as Record<string, Json>)) element.set(`zeebe:${name}`, value);
    }
    for (const key of Object.keys(extensions)) {
      if (!KNOWN_EXTENSIONS.has(key)) this.diagnostics.warning('camunda8.export-extension-dropped', `extension data ${key} has no Camunda 8 form; not written`, id, true);
    }

    if (values.length) {
      const existing = child(element, 'extensionElements');
      const holder = existing ?? this.moddle.create('bpmn:ExtensionElements', { values: [] });
      holder.set('values', [...many(holder, 'values'), ...values]);
      if (!existing) element.set('extensionElements', holder);
    }
  }

  private binding(id: string, binding: ResourceBinding): Record<string, string> {
    if (binding.mode === 'version') this.diagnostics.warning('camunda8.export-version-binding', 'a numeric version binding has no Camunda 8 form; written as latest', id, true);
    return bindingAttrs(binding);
  }

  private job(id: string, binding: JobBinding): ModdleElement[] {
    if (binding.mode === 'native') this.diagnostics.warning('camunda8.export-native-job', 'a native Temporal activity binding exports as a Camunda 8 job type', id, true);
    if (binding.taskQueue) this.diagnostics.warning('camunda8.export-task-queue', 'the Temporal task queue has no Camunda 8 form; not written', id, true);
    const out = [this.moddle.create('zeebe:TaskDefinition', clean({ type: writeCamunda8(binding.type), retries: retriesText(binding.retries) }))];
    if (Object.keys(binding.headers).length) out.push(this.headers(binding.headers));
    return out;
  }

  private headers(headers: Record<string, string>): ModdleElement {
    return this.moddle.create('zeebe:TaskHeaders', { values: Object.entries(headers).map(([key, value]) => this.moddle.create('zeebe:Header', { key, value })) });
  }

  private decision(id: string, binding: DecisionBinding): ModdleElement {
    return this.moddle.create(
      'zeebe:CalledDecision',
      clean({ decisionId: writeCamunda8(binding.decisionId), resultVariable: binding.resultVariable, ...this.binding(id, binding.binding) }),
    );
  }

  private script(binding: FeelScript): ModdleElement {
    return this.moddle.create('zeebe:Script', { expression: `=${binding.expression.source}`, resultVariable: binding.resultVariable });
  }

  private userTask(binding: UserTaskBinding, jobWorker: boolean): ModdleElement[] {
    const out: ModdleElement[] = [];
    if (!jobWorker) out.push(this.moddle.create('zeebe:UserTask'));
    if (binding.form) {
      const { form } = binding;
      out.push(this.moddle.create('zeebe:FormDefinition', clean({ [form.kind]: writeCamunda8(form.value), ...(form.binding ? bindingAttrs(form.binding) : {}) })));
    }
    const text = (value: IrExpression | undefined) => (value === undefined ? undefined : writeCamunda8(value));
    // As FEEL, candidates must be a list; as fixed text they are separated by commas.
    const list = (value: IrExpression | undefined) =>
      typeof value === 'string' && value.startsWith('=') ? `=${JSON.stringify(value.split(',').map((name) => name.trim()))}` : text(value);
    if (binding.assignee !== undefined || binding.candidateGroups !== undefined || binding.candidateUsers !== undefined) {
      out.push(
        this.moddle.create(
          'zeebe:AssignmentDefinition',
          clean({ assignee: text(binding.assignee), candidateGroups: list(binding.candidateGroups), candidateUsers: list(binding.candidateUsers) }),
        ),
      );
    }
    if (binding.dueDate !== undefined || binding.followUpDate !== undefined) {
      out.push(this.moddle.create('zeebe:TaskSchedule', clean({ dueDate: text(binding.dueDate), followUpDate: text(binding.followUpDate) })));
    }
    if (binding.priority !== undefined) out.push(this.moddle.create('zeebe:PriorityDefinition', { priority: text(binding.priority) }));
    if (Object.keys(binding.headers).length) out.push(this.headers(binding.headers));
    return out;
  }

  private listeners(id: string, listeners: readonly IrListener[]): ModdleElement[] {
    const execution = listeners.filter((l) => EXECUTION_EVENTS.has(l.event));
    const task = listeners.filter((l) => !EXECUTION_EVENTS.has(l.event));
    const out: ModdleElement[] = [];
    const base = (l: IrListener) => ({ eventType: l.event, type: writeCamunda8(l.job.type), retries: retriesText(l.job.retries) });
    if (execution.length) {
      out.push(
        this.moddle.create('zeebe:ExecutionListeners', {
          listeners: execution.map((l) =>
            this.moddle.create('zeebe:ExecutionListener', clean({ ...base(l), headers: Object.keys(l.job.headers).length ? this.headers(l.job.headers) : undefined })),
          ),
        }),
      );
    }
    if (task.length) {
      for (const l of task) {
        if (Object.keys(l.job.headers).length)
          this.diagnostics.warning('camunda8.export-task-listener-headers', 'task listener headers have no Camunda 8 form; not written', id, true);
      }
      out.push(this.moddle.create('zeebe:TaskListeners', { listeners: task.map((l) => this.moddle.create('zeebe:TaskListener', clean(base(l)))) }));
    }
    return out;
  }

  private loop(id: string, element: ModdleElement, loop: NonNullable<ElementFragment['loop']>): void {
    if (loop.kind !== 'multiInstance') {
      this.diagnostics.warning('camunda8.export-standard-loop', 'Camunda 8 does not support standard loop characteristics; written as BPMN only', id, true);
      return;
    }
    const characteristics = child(element, 'loopCharacteristics') ?? this.moddle.create('bpmn:MultiInstanceLoopCharacteristics');
    characteristics.set('isSequential', loop.sequential || undefined);
    characteristics.set('loopCardinality', loop.cardinality ? this.formal(`=${loop.cardinality.source}`) : undefined);
    characteristics.set('completionCondition', loop.completionCondition ? this.formal(`=${loop.completionCondition.source}`) : undefined);
    if (loop.inputCollection || loop.inputElement || loop.outputCollection || loop.outputElement) {
      const zeebe = this.moddle.create(
        'zeebe:LoopCharacteristics',
        clean({
          inputCollection: loop.inputCollection ? `=${loop.inputCollection.source}` : undefined,
          inputElement: loop.inputElement,
          outputCollection: loop.outputCollection,
          outputElement: loop.outputElement ? `=${loop.outputElement.source}` : undefined,
        }),
      );
      characteristics.set('extensionElements', this.moddle.create('bpmn:ExtensionElements', { values: [zeebe] }));
    }
    element.set('loopCharacteristics', characteristics);
  }

  private expressions(id: string, element: ModdleElement, expressions: Partial<Record<ExpressionSite, IrExpression>>): void {
    for (const [site, value] of Object.entries(expressions) as [ExpressionSite, IrExpression][]) {
      const text = writeCamunda8(value);
      switch (site) {
        case 'condition':
          if (element.$type === 'bpmn:SequenceFlow') element.set('conditionExpression', this.formal(text));
          else this.eventDefinition(id, element, 'bpmn:ConditionalEventDefinition')?.set('condition', this.formal(text));
          break;
        case 'activationCondition':
          element.set('activationCondition', this.formal(text));
          break;
        case 'timeDate':
        case 'timeDuration':
        case 'timeCycle':
          this.eventDefinition(id, element, 'bpmn:TimerEventDefinition')?.set(site, this.formal(text));
          break;
        case 'name':
        case 'errorCode':
        case 'escalationCode':
          element.set(site, text);
          break;
        case 'loopCardinality':
        case 'completionCondition':
          child(element, 'loopCharacteristics')?.set(site, this.formal(isFeelProgram(value) ? text : `=${text}`));
          break;
      }
    }
  }

  private eventDefinition(id: string, element: ModdleElement, type: string): ModdleElement | undefined {
    const found = many(element, 'eventDefinitions').find((d) => d.$type === type);
    if (!found) this.diagnostics.error('camunda8.export-event-definition-missing', `${type} not found for an expression fragment`, id);
    return found;
  }

  private formal(text: string): ModdleElement {
    return this.moddle.create('bpmn:FormalExpression', { body: text });
  }

  private fromJson(json: Json): ModdleElement {
    const { $type, ...rest } = json as Record<string, Json>;
    const attrs: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rest)) if (!key.startsWith('@') && value !== null) attrs[key] = value;
    return this.moddle.create(String($type), attrs);
  }
}

function retriesText(retries: number | { source: string }): string {
  return typeof retries === 'number' ? String(retries) : `=${retries.source}`;
}

function bindingAttrs(binding: ResourceBinding): Record<string, string> {
  if (binding.mode === 'latest') return {};
  if (binding.mode === 'versionTag') return { bindingType: 'versionTag', versionTag: binding.versionTag };
  // Camunda 8 has no numeric version binding; the writer reports the loss before calling this.
  if (binding.mode === 'version') return {};
  return { bindingType: binding.mode };
}

function clean(attrs: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(attrs).filter(([, v]) => v !== undefined));
}
