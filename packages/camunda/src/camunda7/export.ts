// Camunda 7 export: write fragments back as `camunda:*` extensions and JUEL onto a base BPMN tree, where Camunda 7 has an
// equivalent. A JUEL program is written back as its source, list, map and script parameters as their original definition
// (`extensions.parameterDefinitions`); a FEEL program is written as JUEL when it is a name path or a literal, or when
// the base tree holds a JUEL constant with exactly that value; anything else is reported lossy, never dropped silently.
// `convertCamunda7ToCamunda8` is the Camunda 7 to 8 path: it translates JUEL to FEEL (approximate, reported), removes
// what has no translation, then writes Camunda 8.
import type { DecisionBinding, FeelScript, FormReference, IoParameter, IrExpression, IrListener, JobBinding, ResourceBinding, UserTaskBinding } from '@moabualruz/rice-flow-bpmn';
import type { Json } from '@moabualruz/rice-flow-feel';
import { type ExportResult, exportCamunda8 } from '../camunda8/export.js';
import { type ConversionDiagnostic, Diagnostics } from '../diagnostics.js';
import { writeCamunda8 } from '../expression.js';
import { type FeelCompiler, isFeelProgram } from '../feel.js';
import { bindingKind, type ElementFragment, type ExpressionSite, type IngestResult } from '../fragment.js';
import { CAMUNDA_NS, type CamundaModdle, createModdle, type Dialect, MODELER_NS, type ModdleElement, writeBpmn, ZEEBE_NS } from '../moddle.js';
import { child, firstDefinitions, many, str } from '../moddle-util.js';
import { CAMUNDA7_ATTRIBUTES, CAMUNDA7_DEFAULT_RETRIES, fieldKind, inferListener, ingestCamunda7, type ListenerImplementation, localReadName } from './ingest.js';
import { isJuelExpression, juelConstant, juelForFeel } from './juel.js';
import { definitionFeel, exactText, variableName } from './parameter.js';

export const CAMUNDA7_PLATFORM_VERSION = '7.24.0';

const KNOWN_EXTENSIONS = new Set([
  'modeler',
  'versionTag',
  'properties',
  'processSettings',
  'implementation',
  'fieldKinds',
  'listenerDetails',
  'failedJobRetryTimeCycle',
  'exclusive',
  'jobPriority',
  'taskPriority',
  'mapDecisionResult',
  'formHandlerClass',
  'formData',
  'startForm',
  'initiator',
  'externalErrors',
  'multiInstanceAsync',
  'multiInstanceRetryCycle',
  'eventDefinition',
  'signalPayloadAll',
  'errorMessage',
  'businessId',
  'calledElementTenantId',
  'decisionRefTenantId',
  'variableMappingClass',
  'variableMappingDelegateExpression',
  'parameterDefinitions',
  'signalPayload',
  'activityIo',
]);
const TASK_EVENTS: Readonly<Record<string, string>> = { creating: 'create', assigning: 'assignment', updating: 'update', completing: 'complete', canceling: 'delete' };

/** Original JUEL text per element id and field, read from a Camunda 7 base tree before its extensions are removed. */
type Originals = Map<string, Map<string, string>>;

export async function exportCamunda7(definitions: ModdleElement, sourceDialect: Dialect, fragments: ReadonlyMap<string, ElementFragment>): Promise<ExportResult> {
  const moddle = createModdle('camunda7');
  const base = await writeBpmn(definitions, sourceDialect);
  const { rootElement, elementsById } = await moddle.fromXML(base, 'bpmn:Definitions');
  const diagnostics = new Diagnostics();
  const prefixes = new Set(['camunda', 'zeebe']);
  for (const [key, value] of Object.entries(rootElement.$attrs ?? {})) if (key.startsWith('xmlns:') && (value === CAMUNDA_NS || value === ZEEBE_NS)) prefixes.add(key.slice(6));
  const originals: Originals = new Map();
  const parameters = new Map<string, Map<string, ModdleElement>>();
  for (const [id, element] of Object.entries(elementsById)) {
    if (sourceDialect === 'camunda7') {
      originals.set(id, originalTexts(element));
      parameters.set(id, originalDefinitions(element));
    }
    // Inline definitions with ids also appear in elementsById. Strip them only through their owner.
    if (element.$type.endsWith('EventDefinition')) continue;
    strip(element, prefixes);
    const loop = child(element, 'loopCharacteristics');
    if (loop) strip(loop, prefixes);
    for (const d of firstDefinitions(element)) strip(d, prefixes);
  }
  const writer = new Camunda7Writer(moddle, diagnostics, originals, parameters);
  for (const [id, fragment] of fragments) {
    const element = elementsById[id];
    if (!element) {
      diagnostics.error('camunda7.export-element-missing', `fragment for ${id} has no element in the base tree`, id);
      continue;
    }
    writer.write(element, fragment);
  }
  rootElement.$attrs ??= {};
  const attrs = rootElement.$attrs;
  for (const [key, value] of Object.entries({ ...attrs })) if (key.startsWith('xmlns:') && value === ZEEBE_NS) delete attrs[key];
  attrs['xmlns:camunda'] = CAMUNDA_NS;
  attrs['xmlns:modeler'] = MODELER_NS;
  attrs['modeler:executionPlatform'] = 'Camunda Platform';
  attrs['modeler:executionPlatformVersion'] = CAMUNDA7_PLATFORM_VERSION;
  return { xml: (await moddle.toXML(rootElement, { format: true })).xml, diagnostics: diagnostics.list };
}

/** Camunda 7 to Camunda 8: base expressions whose JUEL the ingest could not translate are removed and reported. */
export async function convertCamunda7ToCamunda8(source: IngestResult, options: { readonly feel: FeelCompiler }): Promise<ExportResult> {
  if (source.dialect !== 'camunda7') throw new Error('convertCamunda7ToCamunda8: the ingest result is not Camunda 7');
  // Camunda 8 has no JUEL: read the model again translating JUEL to FEEL, each translation reported approximate.
  const xml = await writeBpmn(source.definitions, 'camunda7');
  const ingest = await ingestCamunda7(xml, { feel: options.feel, juelMode: 'translate' });
  const moddle = createModdle('camunda7');
  const { rootElement, elementsById } = await moddle.fromXML(xml, 'bpmn:Definitions');
  const diagnostics: ConversionDiagnostic[] = ingest.diagnostics.filter(
    (d) => d.code === 'camunda7.multiple-event-definitions' || d.code === 'camunda7.juel-approximate' || d.code === 'camunda7.juel-untranslatable',
  );
  const drop = (id: string, site: string) =>
    diagnostics.push({ code: 'camunda7.export-expression-dropped', severity: 'warning', lossy: true, element: id, message: `${site} has no FEEL translation; removed` });
  for (const [id, element] of Object.entries(elementsById)) {
    const expressions = ingest.fragments.get(id)?.expressions ?? {};
    if (element.$type === 'bpmn:SequenceFlow' && child(element, 'conditionExpression') && expressions.condition === undefined) {
      element.set('conditionExpression', undefined);
      drop(id, 'condition');
    }
    for (const d of firstDefinitions(element)) {
      if (d.$type === 'bpmn:ConditionalEventDefinition' && child(d, 'condition') && expressions.condition === undefined) drop(id, 'condition');
      if (d.$type === 'bpmn:TimerEventDefinition') {
        for (const site of ['timeDate', 'timeDuration', 'timeCycle'] as const) {
          if (child(d, site) && expressions[site] === undefined) {
            d.set(site, undefined);
            drop(id, site);
          }
        }
      }
    }
    const loop = child(element, 'loopCharacteristics');
    for (const site of ['loopCardinality', 'completionCondition']) {
      if (loop && child(loop, site) && /[$#]\{/.test(str(child(loop, site), 'body') ?? '')) {
        const spec = ingest.fragments.get(id)?.loop;
        const kept = spec?.kind === 'multiInstance' && (site === 'loopCardinality' ? spec.cardinality : spec.completionCondition);
        if (kept) child(loop, site)?.set('body', `=${kept.source}`);
        else {
          loop.set(site, undefined);
          drop(id, site);
        }
      }
    }
  }
  // Camunda 7 extension data with a Camunda 8 form: the start form reference. The signal payload and call activity mapping counts are
  // bookkeeping for Camunda 7 export only: the payload itself is the throw event inputs, which Camunda 8 writes as input mappings.
  const fragments = new Map<string, ElementFragment>();
  for (const [id, original] of ingest.fragments) {
    const { signalPayload: _p, activityIo: _a, ...kept } = original.extensions ?? {};
    const bookkeeping = original.extensions && ('signalPayload' in original.extensions || 'activityIo' in original.extensions);
    const fragment: ElementFragment = bookkeeping ? { ...original, extensions: kept } : original;
    const startForm = fragment.extensions?.startForm as unknown as FormReference | undefined;
    if (!startForm || !('kind' in startForm)) {
      fragments.set(id, fragment);
      continue;
    }
    const { startForm: _s, ...rest } = fragment.extensions ?? {};
    // XPath, JUEL and unevaluable programs (ADR 0001 2026-12-01) keep their source text.
    const value = typeof startForm.value === 'string' || isFeelProgram(startForm.value) ? writeCamunda8(startForm.value) : startForm.value.source;
    fragments.set(id, { ...fragment, extensions: { ...rest, startForm: { $type: 'zeebe:FormDefinition', [startForm.kind]: value } } });
  }
  const result = await exportCamunda8(rootElement, 'camunda7', fragments);
  return { xml: result.xml, diagnostics: [...diagnostics, ...result.diagnostics] };
}

/** The list, map and value parameter definitions of an element, by ingest site (`input x`, `connector output y`). */
function originalDefinitions(element: ModdleElement): Map<string, ModdleElement> {
  const out = new Map<string, ModdleElement>();
  const read = (io: ModdleElement | undefined, scope: string) => {
    for (const [list, direction] of [
      ['inputParameters', 'input'],
      ['outputParameters', 'output'],
    ] as const) {
      for (const p of many(io, list)) {
        const definition = child(p, 'definition');
        if (definition) out.set(`${scope}${direction} ${str(p, 'name')}`, definition);
      }
    }
  };
  for (const value of many(child(element, 'extensionElements'), 'values')) {
    if (value.$type === 'camunda:InputOutput') read(value, '');
    if (value.$type === 'camunda:Connector') read(child(value, 'inputOutput'), 'connector ');
  }
  return out;
}

function originalTexts(element: ModdleElement): Map<string, string> {
  const out = new Map<string, string>();
  for (const name of CAMUNDA7_ATTRIBUTES) {
    const value = element.get(`camunda:${name}`);
    if (typeof value === 'string') out.set(name, value);
  }
  for (const value of many(child(element, 'extensionElements'), 'values')) {
    if ((value.$type === 'camunda:In' || value.$type === 'camunda:Out') && str(value, 'sourceExpression') !== undefined) {
      out.set(`${value.$type}:${str(value, 'target')}`, str(value, 'sourceExpression') as string);
    }
  }
  const loop = child(element, 'loopCharacteristics');
  const collection = loop?.get('camunda:collection');
  if (typeof collection === 'string') out.set('collection', collection);
  return out;
}

function strip(element: ModdleElement, prefixes: Set<string>): void {
  const extension = child(element, 'extensionElements');
  if (extension) {
    const kept = many(extension, 'values').filter((v) => {
      const at = v.$type.indexOf(':');
      return !(at > 0 && prefixes.has(v.$type.slice(0, at)));
    });
    if (kept.length) extension.set('values', kept);
    else element.set('extensionElements', undefined);
  }
  for (const key of Object.keys(element.$attrs ?? {})) {
    const at = key.indexOf(':');
    if (at > 0 && prefixes.has(key.slice(0, at)) && !key.startsWith('xmlns:')) delete element.$attrs?.[key];
  }
  for (const name of [
    ...CAMUNDA7_ATTRIBUTES,
    'collection',
    'elementVariable',
    'variableName',
    'variableEvents',
    'errorCodeVariable',
    'errorMessageVariable',
    'escalationCodeVariable',
  ]) {
    if (Object.hasOwn(element, name) || element.get(`camunda:${name}`) !== undefined) {
      try {
        if (element.get(`camunda:${name}`) !== undefined) element.set(`camunda:${name}`, undefined);
      } catch {
        // Not a property of this element type.
      }
    }
  }
}

class Camunda7Writer {
  constructor(
    private readonly moddle: CamundaModdle,
    private readonly diagnostics: Diagnostics,
    private readonly originals: Originals,
    private readonly definitions: Map<string, Map<string, ModdleElement>>,
  ) {}

  /** Original list, map and script parameter definitions of the fragment being written, by ingest site. */
  private parameters: Record<string, Json> = {};

  private lossy(id: string, code: string, message: string): void {
    this.diagnostics.warning(`camunda7.export-${code}`, message, id, true);
  }

  /** JUEL for an IR expression: the original text when it translates to the same value, else a path or literal form. */
  private juel(id: string, value: IrExpression, original: string | undefined, field: string): string | undefined {
    if (typeof value !== 'string' && !isFeelProgram(value)) {
      // A JUEL program is JUEL already; XPath and unevaluable programs have no Camunda 7 form.
      if (value.kind === 'juel') return value.source;
      this.lossy(id, 'language', `${field}: a ${value.kind} expression has no Camunda 7 form`);
      return undefined;
    }
    if (!isFeelProgram(value)) {
      if (!/[$#]\{/.test(value)) return value;
      if (original !== undefined && original === value) return value;
      this.lossy(id, 'literal', `${field}: a literal containing \${ cannot be written as JUEL`);
      return undefined;
    }
    if (original !== undefined && juelConstant(original) === value.source) return original;
    const text = juelForFeel(value.source);
    if (text === undefined) this.lossy(id, 'feel', `${field}: FEEL ${value.source} has no JUEL form`);
    return text;
  }

  private c(type: string, attrs: Record<string, unknown> = {}): ModdleElement {
    return this.moddle.create(`camunda:${type}`, Object.fromEntries(Object.entries(attrs).filter(([, v]) => v !== undefined)));
  }

  write(element: ModdleElement, fragment: ElementFragment): void {
    const id = fragment.element;
    const orig = this.originals.get(id) ?? new Map<string, string>();
    const values: ModdleElement[] = [];
    const ext = fragment.extensions ?? {};
    this.parameters = (ext.parameterDefinitions ?? {}) as Record<string, Json>;
    const set = (name: string, value: unknown) => {
      if (value !== undefined) element.set(`camunda:${name}`, value);
    };

    // Ingest joins connector and signal payload mappings into io; the recorded counts split them back.
    const implementation = ext.implementation as { kind?: string; value?: string; resultVariable?: string; inputs?: number; outputs?: number } | undefined;
    // A call activity's own inputOutput is the first `activityIo.inputs` inputs and the last `activityIo.outputs` outputs.
    const activityIo = (ext.activityIo ?? { inputs: 0, outputs: 0 }) as { inputs: number; outputs: number };
    const callIo = fragment.called ? fragment.io : undefined;
    const io = fragment.called
      ? { inputs: (fragment.io?.inputs ?? []).slice(0, activityIo.inputs), outputs: (fragment.io?.outputs ?? []).slice((fragment.io?.outputs.length ?? 0) - activityIo.outputs) }
      : fragment.io;
    const signalCount = typeof ext.signalPayload === 'number' ? ext.signalPayload : 0;
    const connectorIn = implementation?.kind === 'connector' ? (implementation.inputs ?? 0) : 0;
    const connectorOut = implementation?.kind === 'connector' ? (implementation.outputs ?? 0) : 0;
    const inputs = io?.inputs ?? [];
    const outputs = io?.outputs ?? [];
    const ownInputEnd = inputs.length - signalCount - connectorIn;
    const split = {
      activity: { inputs: inputs.slice(0, ownInputEnd), outputs: outputs.slice(connectorOut) },
      connector: { inputs: inputs.slice(ownInputEnd, inputs.length - signalCount), outputs: outputs.slice(0, connectorOut) },
      signal: inputs.slice(inputs.length - signalCount),
    };

    const binding = fragment.binding;
    if (binding) {
      const kind = bindingKind(binding);
      if (kind === 'job') this.job(id, element, binding as JobBinding, ext, values, orig, split.connector);
      else if (kind === 'script') this.script(id, element, binding as FeelScript, ext, orig);
      else if (kind === 'decision') this.decision(id, element, binding as DecisionBinding, ext, orig);
      else this.userTask(id, element, binding as UserTaskBinding, orig);
    }

    if (split.activity.inputs.length || split.activity.outputs.length) values.push(this.inputOutput(id, split.activity, ''));

    if (fragment.called && callIo) {
      const call = { inputs: callIo.inputs.slice(activityIo.inputs), outputs: callIo.outputs.slice(0, callIo.outputs.length - activityIo.outputs) };
      this.call(id, element, { ...fragment, io: call }, ext, values, orig);
    } else if (fragment.called) this.call(id, element, fragment, ext, values, orig);

    if (fragment.async) {
      if (fragment.async.before) set('asyncBefore', true);
      if (fragment.async.after) set('asyncAfter', true);
    }
    if (ext.exclusive === false) set('exclusive', false);
    if (typeof ext.jobPriority === 'string') set('jobPriority', ext.jobPriority);
    if (typeof ext.failedJobRetryTimeCycle === 'string') values.push(this.c('FailedJobRetryTimeCycle', { body: ext.failedJobRetryTimeCycle }));

    if (fragment.loop) this.loop(id, element, fragment.loop, ext, orig);
    if (fragment.expressions) this.expressions(id, element, fragment.expressions, orig);
    if (fragment.listeners?.length) values.push(...this.listeners(id, fragment.listeners, ext.listenerDetails));
    if (fragment.correlationKey !== undefined) this.lossy(id, 'correlation-key', 'Camunda 7 models carry no message correlation key; correlate in the API call');
    if (fragment.adHoc) this.lossy(id, 'ad-hoc', 'ad hoc subprocess settings have no Camunda 7 extension; written as BPMN only');
    if (fragment.conditionalFilter) {
      const definition = many(element, 'eventDefinitions').find((d) => d.$type === 'bpmn:ConditionalEventDefinition');
      const { variables, events } = fragment.conditionalFilter;
      if (variables && variables.length > 1) this.lossy(id, 'conditional-filter', 'Camunda 7 filters on one variable name; the first is written');
      if (variables?.length) definition?.set('camunda:variableName', variables[0]);
      if (events?.length) definition?.set('camunda:variableEvents', events.join(', '));
    }

    if (typeof ext.versionTag === 'string') set('versionTag', ext.versionTag);
    if (ext.properties && typeof ext.properties === 'object') {
      values.push(this.c('Properties', { values: Object.entries(ext.properties as Record<string, string>).map(([name, value]) => this.c('Property', { name, value })) }));
    }
    if (ext.modeler && typeof ext.modeler === 'object') for (const [name, value] of Object.entries(ext.modeler as Record<string, Json>)) set(name, value);
    if (ext.processSettings && typeof ext.processSettings === 'object') {
      for (const [name, value] of Object.entries(ext.processSettings as Record<string, Json>)) {
        if (name === 'potentialStarters') values.push(...(value as Json[]).map((s) => this.fromJson(s)));
        else set(name, value);
      }
    }
    if (typeof ext.taskPriority === 'string') set('taskPriority', ext.taskPriority);
    if (typeof ext.initiator === 'string') set('initiator', ext.initiator);
    if (ext.startForm && typeof ext.startForm === 'object') this.formAttrs(id, element, ext.startForm as unknown as FormReference, orig);
    if (typeof ext.formHandlerClass === 'string') set('formHandlerClass', ext.formHandlerClass);
    if (Array.isArray(ext.formData)) values.push(...ext.formData.map((d) => this.fromJson(d)));
    if (Array.isArray(ext.externalErrors)) values.push(...ext.externalErrors.map((d) => this.fromJson(d)));
    if (typeof ext.errorMessage === 'string') set('errorMessage', ext.errorMessage);
    if (ext.eventDefinition && typeof ext.eventDefinition === 'object') {
      for (const [name, value] of Object.entries(ext.eventDefinition as Record<string, Json>)) {
        const kind = name === 'signalAsync' ? 'Signal' : name === 'escalationCodeVariable' ? 'Escalation' : 'Error';
        const definition = many(element, 'eventDefinitions').find((d) => d.$type === `bpmn:${kind}EventDefinition`);
        definition?.set(`camunda:${name === 'signalAsync' ? 'async' : name}`, value);
      }
    }
    for (const name of ['calledElementTenantId', 'decisionRefTenantId', 'variableMappingClass', 'variableMappingDelegateExpression'] as const) {
      if (typeof ext[name] === 'string') set(name, ext[name]);
    }
    if (ext.signalPayloadAll === true || split.signal.length) {
      this.signalPayload(id, element, split.signal, ext);
    }
    for (const key of Object.keys(ext)) if (!KNOWN_EXTENSIONS.has(key)) this.lossy(id, 'extension-dropped', `extension data ${key} has no Camunda 7 form; not written`);

    if (values.length) {
      const holder = child(element, 'extensionElements') ?? this.moddle.create('bpmn:ExtensionElements', { values: [] });
      holder.set('values', [...many(holder, 'values'), ...values]);
      element.set('extensionElements', holder);
    }
  }

  /** A camunda:inputOutput; `scope` is the ingest site prefix (`connector ` inside a connector). */
  private inputOutput(id: string, io: { readonly inputs: readonly IoParameter[]; readonly outputs: readonly IoParameter[] }, scope: string): ModdleElement {
    const sites = this.definitions.get(id) ?? new Map<string, ModdleElement>();
    const param = (direction: 'input' | 'output') => (p: IoParameter) => {
      const site = `${scope}${direction} ${p.target}`;
      const type = direction === 'input' ? 'camunda:InputParameter' : 'camunda:OutputParameter';
      const carried = this.parameters[site];
      if (carried !== undefined) return this.moddle.create(type, { name: p.target, definition: this.fromJson(carried) });
      // A list or map still translating to the same FEEL is written back as the original definition (parameter.ts).
      const original = sites.get(site);
      if (original && p.source !== undefined && isFeelProgram(p.source) && definitionFeel(original, exactText) === p.source.source) {
        return this.moddle.create(type, { name: p.target, definition: original });
      }
      const value = p.source === undefined ? undefined : this.juel(id, p.source, undefined, site);
      return this.moddle.create(type, { name: p.target, ...(value !== undefined ? { value } : {}) });
    };
    return this.c('InputOutput', { inputParameters: io.inputs.map(param('input')), outputParameters: io.outputs.map(param('output')) });
  }

  private job(
    id: string,
    element: ModdleElement,
    job: JobBinding,
    ext: Record<string, Json>,
    values: ModdleElement[],
    orig: Map<string, string>,
    connectorIo: { readonly inputs: readonly IoParameter[]; readonly outputs: readonly IoParameter[] },
  ): void {
    const implementation = ext.implementation as { kind: string; value: string; resultVariable?: string } | undefined;
    const isScriptTask = element.$type === 'bpmn:ScriptTask';
    // A message throw event's implementation sits on its message event definition.
    const target = many(element, 'eventDefinitions').find((d) => d.$type === 'bpmn:MessageEventDefinition') ?? element;
    const set = (name: string, value: unknown) => target.set(`camunda:${name}`, value);
    const headers = { ...job.headers };
    const fields = () => {
      const out = this.fields(headers, ext.fieldKinds);
      if (target === element) values.push(...out);
      else if (out.length) target.set('extensionElements', this.moddle.create('bpmn:ExtensionElements', { values: out }));
    };
    if (job.mode === 'native' || job.taskQueue) this.lossy(id, 'native-job', 'a native Temporal activity binding exports as an external task topic');
    if (typeof job.retries !== 'number') this.lossy(id, 'retries', 'a FEEL retries expression has no Camunda 7 form');
    else if (job.retries !== CAMUNDA7_DEFAULT_RETRIES && typeof ext.failedJobRetryTimeCycle !== 'string')
      values.push(this.c('FailedJobRetryTimeCycle', { body: `R${job.retries}/PT5M` }));
    const type = typeof job.type === 'string' ? job.type : undefined;
    if (isScriptTask && type?.startsWith('script:')) {
      element.set('scriptFormat', type.slice('script:'.length));
      if (headers.script !== undefined) element.set('script', headers.script);
      if (headers.resource !== undefined) element.set('camunda:resource', headers.resource);
      if (headers.resultVariable !== undefined) element.set('camunda:resultVariable', headers.resultVariable);
      return;
    }
    if (implementation?.kind === 'class') set('class', implementation.value);
    else if (implementation?.kind === 'delegateExpression') set('delegateExpression', implementation.value);
    else if (implementation?.kind === 'expression') {
      set('expression', implementation.value);
      delete headers.resultVariable;
      if (implementation.resultVariable) set('resultVariable', implementation.resultVariable);
    } else if (implementation?.kind === 'connector') {
      const io = connectorIo.inputs.length || connectorIo.outputs.length ? { inputOutput: this.inputOutput(id, connectorIo, 'connector ') } : {};
      values.push(this.c('Connector', { connectorId: implementation.value, ...io }));
    } else {
      set('type', 'external');
      const topic = type ?? this.juel(id, job.type, orig.get('topic'), 'topic');
      if (topic !== undefined) set('topic', topic);
      if (Object.keys(headers).length) this.lossy(id, 'headers', 'external task headers have no Camunda 7 form; written as camunda:field, which external tasks ignore');
    }
    fields();
  }

  private script(id: string, element: ModdleElement, script: FeelScript, ext: Record<string, Json>, orig: Map<string, string>): void {
    if (element.$type === 'bpmn:ScriptTask') {
      element.set('scriptFormat', 'feel');
      element.set('script', script.expression.source);
      if (script.resultVariable) element.set('camunda:resultVariable', script.resultVariable);
      return;
    }
    const text = this.juel(id, script.expression, orig.get('expression'), 'expression');
    if (text !== undefined) {
      element.set('camunda:expression', text);
      if (script.resultVariable) element.set('camunda:resultVariable', script.resultVariable);
    }
    void ext;
  }

  private decision(id: string, element: ModdleElement, decision: DecisionBinding, ext: Record<string, Json>, orig: Map<string, string>): void {
    const ref = this.juel(id, decision.decisionId, orig.get('decisionRef'), 'decisionRef');
    if (ref !== undefined) element.set('camunda:decisionRef', ref);
    this.binding(element, 'decisionRef', decision.binding);
    if (decision.resultVariable) element.set('camunda:resultVariable', decision.resultVariable);
    if (typeof ext.mapDecisionResult === 'string') element.set('camunda:mapDecisionResult', ext.mapDecisionResult);
  }

  private binding(element: ModdleElement, prefix: 'decisionRef' | 'calledElement' | 'formRef', binding: ResourceBinding): void {
    // A form reference always states its binding (Camunda 7 forms need one); other references omit the default.
    if (binding.mode === 'latest' && prefix !== 'formRef') return;
    element.set(`camunda:${prefix}Binding`, binding.mode);
    if (binding.mode === 'version') element.set(`camunda:${prefix}Version`, String(binding.version));
    if (binding.mode === 'versionTag') element.set(`camunda:${prefix}VersionTag`, binding.versionTag);
  }

  private userTask(id: string, element: ModdleElement, task: UserTaskBinding, orig: Map<string, string>): void {
    for (const field of ['assignee', 'candidateUsers', 'candidateGroups', 'dueDate', 'followUpDate', 'priority'] as const) {
      const value = task[field];
      if (value === undefined) continue;
      const text = this.juel(id, value, orig.get(field), field);
      if (text !== undefined) element.set(`camunda:${field}`, text);
    }
    if (task.form) this.formAttrs(id, element, task.form, orig);
    if (Object.keys(task.headers).length) this.lossy(id, 'headers', 'user task headers have no Camunda 7 form');
  }

  private formAttrs(id: string, element: ModdleElement, form: FormReference, orig: Map<string, string>): void {
    if (form.kind === 'externalReference') {
      this.lossy(id, 'form', 'an external form reference has no Camunda 7 form');
      return;
    }
    const text = this.juel(id, form.value, orig.get(form.kind === 'formId' ? 'formRef' : 'formKey'), form.kind);
    if (text === undefined) return;
    if (form.kind === 'formKey') element.set('camunda:formKey', text);
    else {
      element.set('camunda:formRef', text);
      if (form.binding?.mode === 'versionTag') this.lossy(id, 'form-binding', 'Camunda 7 form references bind by latest, deployment or version');
      else if (form.binding) this.binding(element, 'formRef', form.binding);
    }
  }

  private call(id: string, element: ModdleElement, fragment: ElementFragment, ext: Record<string, Json>, values: ModdleElement[], orig: Map<string, string>): void {
    const called = fragment.called;
    if (!called) return;
    const text = this.juel(id, called.element, orig.get('calledElement'), 'calledElement');
    if (text !== undefined) element.set('calledElement', text);
    this.binding(element, 'calledElement', called.binding);
    // JUEL business keys are kept as written; FEEL ones (`=` and source) need a JUEL form.
    if (typeof ext.businessId === 'string' && isJuelExpression(ext.businessId)) values.push(this.c('In', { businessKey: ext.businessId }));
    else if (typeof ext.businessId === 'string') {
      const feel = ext.businessId.startsWith('=') ? ext.businessId.slice(1) : JSON.stringify(ext.businessId);
      const key = juelForFeel(feel);
      if (key !== undefined) values.push(this.c('In', { businessKey: key }));
      else this.lossy(id, 'business-key', `business id ${ext.businessId} has no JUEL form`);
    }
    const mapping = (direction: 'In' | 'Out') => (p: IoParameter) => {
      if (p.source === undefined) {
        this.lossy(id, 'call-mapping', `a ${direction.toLowerCase()} mapping without a source has no Camunda 7 form`);
        return undefined;
      }
      const local = p.scope === 'local' ? { local: true } : {};
      const name = isFeelProgram(p.source) ? variableName(p.source.source) : undefined;
      if (name !== undefined) return this.c(direction, { source: name, target: p.target, ...local });
      // A local read (`localRead`) is a camunda:in with `local`.
      const localName = direction === 'In' && typeof p.source !== 'string' && p.source.kind === 'juel' ? localReadName(p.source.source) : undefined;
      if (localName !== undefined) return this.c(direction, { source: localName, target: p.target, local: true });
      const expression = this.juel(id, p.source, orig.get(`camunda:${direction}:${p.target}`), `${direction.toLowerCase()} ${p.target}`);
      return expression === undefined ? undefined : this.c(direction, { sourceExpression: expression, target: p.target, ...local });
    };
    values.push(...(fragment.io?.inputs ?? []).map(mapping('In')).filter((v): v is ModdleElement => !!v));
    if (called.propagate.toChild) values.push(this.c('In', { variables: 'all' }));
    values.push(...(fragment.io?.outputs ?? []).map(mapping('Out')).filter((v): v is ModdleElement => !!v));
    if (called.propagate.toParent) values.push(this.c('Out', { variables: 'all' }));
  }

  private loop(id: string, element: ModdleElement, loop: NonNullable<ElementFragment['loop']>, ext: Record<string, Json>, orig: Map<string, string>): void {
    if (loop.kind !== 'multiInstance') return;
    const characteristics = child(element, 'loopCharacteristics') ?? this.moddle.create('bpmn:MultiInstanceLoopCharacteristics');
    characteristics.set('isSequential', loop.sequential || undefined);
    if (loop.inputCollection) {
      const source = loop.inputCollection.source;
      const text =
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(source) && orig.get('collection') !== `\${${source}}` ? source : this.juel(id, loop.inputCollection, orig.get('collection'), 'collection');
      if (text !== undefined) characteristics.set('camunda:collection', text);
    }
    if (loop.inputElement) characteristics.set('camunda:elementVariable', loop.inputElement);
    for (const [site, program] of [
      ['loopCardinality', loop.cardinality],
      ['completionCondition', loop.completionCondition],
    ] as const) {
      if (!program) continue;
      const original = str(child(characteristics, site), 'body');
      const text = this.juel(id, program, original, site);
      if (text !== undefined) characteristics.set(site, this.moddle.create('bpmn:FormalExpression', { body: text }));
    }
    if (loop.outputCollection || loop.outputElement) this.lossy(id, 'output-collection', 'Camunda 7 multi-instance has no output collection');
    const mi = ext.multiInstanceAsync as { before?: boolean; after?: boolean } | undefined;
    if (mi?.before) characteristics.set('camunda:asyncBefore', true);
    if (mi?.after) characteristics.set('camunda:asyncAfter', true);
    if (typeof ext.multiInstanceRetryCycle === 'string') {
      characteristics.set(
        'extensionElements',
        this.moddle.create('bpmn:ExtensionElements', { values: [this.c('FailedJobRetryTimeCycle', { body: ext.multiInstanceRetryCycle })] }),
      );
    }
    element.set('loopCharacteristics', characteristics);
  }

  private expressions(id: string, element: ModdleElement, expressions: Partial<Record<ExpressionSite, IrExpression>>, orig: Map<string, string>): void {
    const formal = (owner: ModdleElement | undefined, key: string, value: IrExpression) => {
      if (!owner) return;
      const original = str(child(owner, key), 'body');
      const text = this.juel(id, value, original, key);
      if (text !== undefined) owner.set(key, this.moddle.create('bpmn:FormalExpression', { body: text }));
      else owner.set(key, undefined);
    };
    for (const [site, value] of Object.entries(expressions) as [ExpressionSite, IrExpression][]) {
      switch (site) {
        case 'condition':
          if (element.$type === 'bpmn:SequenceFlow') formal(element, 'conditionExpression', value);
          else
            formal(
              many(element, 'eventDefinitions').find((d) => d.$type === 'bpmn:ConditionalEventDefinition'),
              'condition',
              value,
            );
          break;
        case 'activationCondition':
          formal(element, 'activationCondition', value);
          break;
        case 'timeDate':
        case 'timeDuration':
        case 'timeCycle':
          formal(
            many(element, 'eventDefinitions').find((d) => d.$type === 'bpmn:TimerEventDefinition'),
            site,
            value,
          );
          break;
        case 'name':
        case 'errorCode':
        case 'escalationCode': {
          const text = this.juel(id, value, str(element, site), site);
          if (text !== undefined) element.set(site, text);
          break;
        }
        default:
          break;
      }
    }
    void orig;
  }

  private fields(headers: Record<string, string>, kinds?: Json): ModdleElement[] {
    const overrides = kinds as Record<string, string> | undefined;
    return Object.entries(headers).map(([name, value]) => this.c('Field', { name, [overrides && Object.hasOwn(overrides, name) ? overrides[name] : fieldKind(value)]: value }));
  }

  private listeners(id: string, listeners: readonly IrListener[], details?: Json): ModdleElement[] {
    return listeners.flatMap((l, index) => {
      const isTask = l.event in TASK_EVENTS;
      const event = isTask ? TASK_EVENTS[l.event] : l.event;
      const type = typeof l.job.type === 'string' ? l.job.type : undefined;
      const detail = (details as Record<string, Record<string, Json>> | undefined)?.[index];
      const implementation = (detail?.implementation as ListenerImplementation | undefined) ?? (type ? inferListener(type) : undefined);
      if (!implementation) {
        this.lossy(id, 'listener', `listener job type ${String(type ?? '(FEEL)')} has no Camunda 7 listener form`);
        return [];
      }
      const headers = { ...l.job.headers };
      const attrs: Record<string, unknown> = { event };
      if (implementation.kind === 'script') {
        attrs.script = this.c('Script', { scriptFormat: implementation.value, value: headers.script, resource: headers.resource });
        delete headers.script;
        delete headers.resource;
        Object.assign(headers, detail?.scriptFields);
      } else attrs[implementation.kind] = implementation.value;
      attrs.fields = this.fields(headers, detail?.fieldKinds);
      return [this.c(isTask ? 'TaskListener' : 'ExecutionListener', attrs)];
    });
  }

  private signalPayload(id: string, element: ModdleElement, payload: readonly IoParameter[], ext: Record<string, Json>): void {
    const definition = many(element, 'eventDefinitions').find((d) => d.$type === 'bpmn:SignalEventDefinition');
    if (!definition) return;
    const ins: ModdleElement[] = [];
    for (const p of payload) {
      if (p.source === undefined) continue;
      const name = isFeelProgram(p.source) ? variableName(p.source.source) : undefined;
      if (name !== undefined) ins.push(this.c('In', { source: name, target: p.target }));
      else {
        const expression = this.juel(id, p.source, undefined, `signal payload ${p.target}`);
        if (expression !== undefined) ins.push(this.c('In', { sourceExpression: expression, target: p.target }));
      }
    }
    if (ext.signalPayloadAll === true) ins.push(this.c('In', { variables: 'all' }));
    if (ins.length) definition.set('extensionElements', this.moddle.create('bpmn:ExtensionElements', { values: ins }));
  }

  private fromJson(json: Json): ModdleElement {
    const { $type, ...rest } = json as Record<string, Json>;
    const attrs: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rest)) {
      if (key.startsWith('@') || value === null) continue;
      if (Array.isArray(value)) attrs[key] = value.map((v) => (v && typeof v === 'object' && '$type' in v ? this.fromJson(v) : v));
      else if (typeof value === 'object' && '$type' in value) attrs[key] = this.fromJson(value);
      else attrs[key] = value;
    }
    return this.moddle.create(String($type), attrs);
  }
}
