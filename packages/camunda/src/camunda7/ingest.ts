// Camunda 7 ingest: every `camunda:*` extension element and attribute, and the JUEL reading of base BPMN expressions, to
// C3 IR fragments. Java delegates, bean expressions and scripts in any language other than FEEL become jobs for external
// workers (ADR 0001 section 11): rice-flow never runs model-embedded code. Each descriptor type is mapped, kept as inert
// extension data with a diagnostic, or refused with an error (CAMUNDA7_COVERAGE lists which); nothing is dropped silently.
import type {
  DecisionBinding,
  FeelScript,
  FormReference,
  IoMapping,
  IoParameter,
  IrExpression,
  IrListener,
  IrProgram,
  IrUnevaluableProgram,
  JobBinding,
  JuelCompiler,
  LoopSpec,
  ResourceBinding,
  UserTaskBinding,
} from '@moabualruz/rice-flow-bpmn';
import type { Json } from '@moabualruz/rice-flow-feel';
import { compileJuelCollection, type JuelExpectedType, juelCollectionSource, juelCompiler } from '@moabualruz/rice-flow-juel';
import camundaDescriptor from 'camunda-bpmn-moddle/resources/camunda.json' with { type: 'json' };
import { Diagnostics } from '../diagnostics.js';
import { ExpressionReader } from '../expression.js';
import { type FeelCompiler, isFeelProgram } from '../feel.js';
import type { ElementFragment, ExpressionSite, IngestResult } from '../fragment.js';
import { CAMUNDA_NS, type ModdleElement, parseBpmn } from '../moddle.js';
import { body, child, extensionValues, firstDefinitions, localType, many, prefixOf, str, toJson } from '../moddle-util.js';
import { isJuelExpression, juelConstant, translateJuel } from './juel.js';
import { collectionShape, definitionFeel, definitionTexts, exactText, variableFeel } from './parameter.js';

/** Camunda 7 has no per-task retry count; a job without `failedJobRetryTimeCycle` gets the engine default of 3. */
export const CAMUNDA7_DEFAULT_RETRIES = 3;

/** Attributes the camunda descriptor adds to BPMN elements (types with `extends`), by local name. */
export const CAMUNDA7_ATTRIBUTES: ReadonlySet<string> = new Set(
  camundaDescriptor.types.filter((t) => 'extends' in t).flatMap((t) => (t.properties ?? []).map((p) => p.name.replace(/^camunda:/, ''))),
);

const SERVICE_TASK_LIKE = new Set(['bpmn:ServiceTask', 'bpmn:BusinessRuleTask', 'bpmn:SendTask']);
const EVENT_TYPES = new Set(['bpmn:StartEvent', 'bpmn:EndEvent', 'bpmn:IntermediateCatchEvent', 'bpmn:IntermediateThrowEvent', 'bpmn:BoundaryEvent']);
const ACTIVITY_TYPES = new Set([
  'bpmn:Task',
  'bpmn:ServiceTask',
  'bpmn:SendTask',
  'bpmn:ReceiveTask',
  'bpmn:UserTask',
  'bpmn:ManualTask',
  'bpmn:ScriptTask',
  'bpmn:BusinessRuleTask',
  'bpmn:SubProcess',
  'bpmn:Transaction',
  'bpmn:AdHocSubProcess',
  'bpmn:CallActivity',
]);
const GATEWAY_TYPES = new Set(['bpmn:ExclusiveGateway', 'bpmn:ParallelGateway', 'bpmn:InclusiveGateway', 'bpmn:ComplexGateway', 'bpmn:EventBasedGateway']);
const FLOW_NODES = new Set([...ACTIVITY_TYPES, ...EVENT_TYPES, ...GATEWAY_TYPES]);
const ASYNC_CAPABLE = FLOW_NODES;
const HANDLED = new Set([...FLOW_NODES, 'bpmn:SequenceFlow', 'bpmn:Process', 'bpmn:Message', 'bpmn:Signal', 'bpmn:Error', 'bpmn:Escalation']);

// Where each extension element may appear (the descriptor's `allowedIn`, which moddle does not enforce).
const PLACEMENT: Readonly<Record<string, ReadonlySet<string>>> = {
  In: new Set(['bpmn:CallActivity']),
  Out: new Set(['bpmn:CallActivity']),
  InputOutput: FLOW_NODES,
  Connector: SERVICE_TASK_LIKE,
  Field: SERVICE_TASK_LIKE,
  ExecutionListener: new Set([...FLOW_NODES, 'bpmn:SequenceFlow', 'bpmn:Process']),
  TaskListener: new Set(['bpmn:UserTask']),
  FormData: new Set(['bpmn:StartEvent', 'bpmn:UserTask']),
  FormProperty: new Set(['bpmn:StartEvent', 'bpmn:UserTask']),
  FailedJobRetryTimeCycle: ASYNC_CAPABLE,
  PotentialStarter: new Set(['bpmn:Process']),
  ErrorEventDefinition: new Set(['bpmn:ServiceTask']),
  Properties: new Set(['*']),
};

const EXECUTION_EVENTS: Readonly<Record<string, IrListener['event']>> = { start: 'start', end: 'end' };
const TASK_EVENTS: Readonly<Record<string, IrListener['event']>> = {
  create: 'creating',
  assignment: 'assigning',
  update: 'updating',
  complete: 'completing',
  delete: 'canceling',
};

/** The JUEL language name compiled IR programs record; `isJuelLanguage` accepts it. */
export const JUEL_LANGUAGE = 'juel';

export type { JuelCompiler, JuelExpectedType };

/** Why a script parameter compiles to an unevaluable program (ADR 0001: model-embedded code never runs in process). */
export const SCRIPT_PARAMETER_REASON = 'model-embedded script; rice-flow never executes it in process';

export interface Camunda7IngestOptions {
  readonly feel: FeelCompiler;
  /** The JUEL compiler; defaults to rice-flow-juel's. Programs are the IR form (`IrJuelProgram`). */
  readonly juel?: JuelCompiler;
  /**
   * `carry` (default) compiles JUEL to JUEL programs in their IR slots. `translate` translates it to FEEL with an
   * approximate warning; only the Camunda 8 conversion uses it, because a Camunda 8 model has no JUEL.
   */
  readonly juelMode?: 'carry' | 'translate';
}

/** Throws when the XML cannot be read at all; recoverable problems are diagnostics. */
export async function ingestCamunda7(xml: string, options: Camunda7IngestOptions): Promise<IngestResult> {
  const parsed = await parseBpmn(xml, 'camunda7');
  const diagnostics = new Diagnostics();
  const prefixes = camundaPrefixes(parsed.definitions);
  for (const warning of parsed.warnings) {
    // A camunda attribute the descriptor does not define on that element (moddle-xml: `unknown attribute <p:name>`) is a
    // misplaced extension, reported and dropped like any other; every other warning is invalid XML.
    const unknown = /^unknown attribute <([\w.-]+):[\w.-]+>$/.exec(warning);
    if (unknown && prefixes.has(unknown[1]))
      diagnostics.warning('camunda7.attribute-misplaced', `${warning.slice('unknown attribute '.length)} is not defined there; dropped`, undefined, true);
    else diagnostics.error('camunda7.xml-invalid', warning);
  }
  const reader = new Camunda7Reader(new ExpressionReader(options.feel, diagnostics, 'camunda7'), diagnostics, prefixes, options.juelMode ?? 'carry', options.juel ?? juelCompiler);
  const fragments = new Map<string, ElementFragment>();
  for (const [id, element] of Object.entries(parsed.elementsById)) {
    const fragment = reader.element(id, element);
    if (fragment) fragments.set(id, fragment);
  }
  return { dialect: 'camunda7', definitions: parsed.definitions, fragments, diagnostics: diagnostics.list };
}

function camundaPrefixes(definitions: ModdleElement): Set<string> {
  const out = new Set(['camunda']);
  for (const [key, value] of Object.entries(definitions.$attrs ?? {})) if (key.startsWith('xmlns:') && value === CAMUNDA_NS) out.add(key.slice(6));
  return out;
}

/** The text inside one `${...}`, for job names; the whole text when it is composite. */
export function expressionName(raw: string): string {
  const m = /^\s*[$#]\{([\s\S]*)\}\s*$/.exec(raw);
  return (m ? m[1] : raw).trim();
}

// Preserve the old fragment shape whenever the writer can recover the original implementation.
export type ListenerImplementation = { kind: 'class' | 'delegateExpression' | 'expression' | 'script'; value: string };

export function inferListener(type: string): ListenerImplementation | undefined {
  if (type.startsWith('script:')) return { kind: 'script', value: type.slice('script:'.length) };
  if (/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)+$/.test(type)) return { kind: 'class', value: type };
  if (/^[A-Za-z_][\w.]*(\(.*\))?$/.test(type)) return { kind: type.includes('(') ? 'expression' : 'delegateExpression', value: `\${${type}}` };
  return undefined;
}

export function fieldKind(value: string): 'expression' | 'stringValue' {
  return /[$#]\{/.test(value) ? 'expression' : 'stringValue';
}

/** Retries from a `failedJobRetryTimeCycle` such as `R5/PT5M`; undefined when the cycle names no count. */
export function retriesFromCycle(cycle: string): number | undefined {
  const m = /^R(\d+)\//.exec(cycle.trim());
  return m ? Number(m[1]) : undefined;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** The script format of the first script in a parameter definition, lower case. */
function scriptLanguage(definition: ModdleElement): string {
  if (localType(definition) === 'Script') return (str(definition, 'scriptFormat') ?? '').toLowerCase();
  const inner = [
    ...many(definition, 'items'),
    ...many(definition, 'entries')
      .map((e) => child(e, 'definition'))
      .filter((d): d is ModdleElement => !!d),
  ].find(hasScript);
  return inner ? scriptLanguage(inner) : '';
}

/** JUEL reading only the evaluating scope's own variable `name` (Camunda 7 `local` mappings). */
export function localRead(name: string): string {
  return `\${execution.getVariableLocal(${JSON.stringify(name)})}`;
}

/** The text of the first script in a parameter definition (its body, else `resource:` and its resource). */
function scriptSource(definition: ModdleElement): string {
  if (localType(definition) === 'Script') {
    const resource = str(definition, 'resource');
    return str(definition, 'value') ?? (resource !== undefined ? `resource:${resource}` : '');
  }
  const inner = [
    ...many(definition, 'items'),
    ...many(definition, 'entries')
      .map((e) => child(e, 'definition'))
      .filter((d): d is ModdleElement => !!d),
  ].find(hasScript);
  return inner ? scriptSource(inner) : '';
}

/** True when a parameter definition is a script or holds one at any depth of its lists and maps. */
function hasScript(definition: ModdleElement): boolean {
  if (localType(definition) === 'Script') return true;
  return [
    ...many(definition, 'items'),
    ...many(definition, 'entries')
      .map((e) => child(e, 'definition'))
      .filter((d): d is ModdleElement => !!d),
  ].some(hasScript);
}

class Camunda7Reader {
  constructor(
    private readonly expr: ExpressionReader,
    private readonly diagnostics: Diagnostics,
    private readonly prefixes: Set<string>,
    private readonly juelMode: 'carry' | 'translate',
    private readonly juelCompiler: JuelCompiler,
  ) {}

  /** Original list, map and script parameter definitions of the element being read, by site, for Camunda 7 export. */
  private parameterSites: Record<string, Json> = {};

  // ---- JUEL ------------------------------------------------------------------------------------

  /**
   * The one reading of JUEL text at an engine-evaluated site. Plain text is a literal and a JUEL constant is its exact
   * FEEL literal. Any other JUEL compiles to a JUEL program (`IrJuelProgram`) in its IR slot, coerced to `expectedType`
   * as Camunda 7 does; JUEL that does not parse compiles to an unevaluable program that raises an incident when it runs.
   * Never refused (ADR 0001). In `translate` mode (Camunda 8 conversion) JUEL is translated to FEEL instead and reported
   * approximate. `slot` says what the IR field accepts: `string` and `literal` also take a static string.
   */
  private read(raw: string | undefined, id: string, site: string, expectedType: JuelExpectedType, slot: 'string' | 'literal' | 'program'): IrExpression | undefined {
    if (raw === undefined) return undefined;
    if (!isJuelExpression(raw)) {
      const t = translateJuel(raw);
      const text = t.ok && t.kind === 'literal' ? t.value : raw;
      return slot === 'program' ? (text.trim() === '' ? undefined : this.expr.compile(JSON.stringify(text), id, site)) : text;
    }
    const constant = juelConstant(raw);
    if (constant !== undefined) {
      if (slot !== 'program' && expectedType === 'string' && constant.startsWith('"')) return JSON.parse(constant) as string;
      return this.expr.compile(constant, id, site);
    }
    if (this.juelMode === 'translate') {
      const t = translateJuel(raw);
      if (!t.ok) {
        this.diagnostics.warning('camunda7.juel-untranslatable', `${site}: JUEL ${raw} has no FEEL translation (${t.code}: ${t.message}); removed`, id, true);
        return undefined;
      }
      this.diagnostics.warning('camunda7.juel-approximate', `${site}: JUEL ${raw} is translated to FEEL, which coerces operands and nulls differently`, id, true);
      return t.kind === 'literal' ? t.value : this.expr.compile(t.feel, id, site);
    }
    return this.juel(raw, id, site, expectedType);
  }

  /** JUEL text to a JUEL program; text that does not parse becomes an unevaluable program with a warning. */
  private juel(raw: string, id: string, site: string, expectedType: JuelExpectedType): IrProgram {
    const compiled = this.juelCompiler.compile(raw, { expectedType });
    if (compiled.kind === 'diagnostics') {
      const detail = compiled.diagnostics.map((d) => `${d.code}: ${d.message}`).join('; ');
      this.diagnostics.warning('camunda7.juel-invalid', `${site}: JUEL does not parse (${detail}); it raises an incident when it runs: ${raw}`, id);
      return { kind: 'unevaluable', source: raw, language: JUEL_LANGUAGE, reason: `JUEL does not parse: ${detail}` };
    }
    return compiled;
  }

  /** JUEL or literal text where the IR takes a static string or a program. */
  private value(raw: string | undefined, id: string, field: string, expectedType: JuelExpectedType = 'string'): IrExpression | undefined {
    return this.read(raw, id, field, expectedType, 'string');
  }

  /** JUEL that must be an expression (conditions, collections): a literal is read as a FEEL literal. */
  private feel(raw: string | undefined, id: string, field: string, expectedType: JuelExpectedType = 'object'): IrProgram | undefined {
    if (raw === undefined || raw.trim() === '') return undefined;
    return this.read(raw, id, field, expectedType, 'program') as IrProgram | undefined;
  }

  /** A base FormalExpression: JUEL unless it declares a script language or an external resource. */
  private formal(expression: ModdleElement | undefined, id: string, field: string, expectedType: JuelExpectedType = 'object'): IrProgram | undefined {
    if (!expression) return undefined;
    const language = str(expression, 'language');
    const resource = str(expression, 'camunda:resource');
    if (resource !== undefined) {
      this.diagnostics.error('camunda7.expression-resource', `${field}: an expression loaded from resource ${resource} cannot run in rice-flow`, id);
      return undefined;
    }
    const text = body(expression);
    if (language && /feel/i.test(language)) return text ? this.expr.compile(text.trim(), id, field) : undefined;
    if (language && !/juel/i.test(language)) {
      this.diagnostics.error('camunda7.script-expression', `${field}: a ${language} script expression cannot run in rice-flow; rewrite it in FEEL`, id);
      return undefined;
    }
    return this.feel(text?.trim(), id, field, expectedType);
  }

  // ---- Elements --------------------------------------------------------------------------------

  element(id: string, element: ModdleElement): ElementFragment | undefined {
    if (!HANDLED.has(element.$type)) {
      // Event definitions and loop characteristics are read through their owner; anything else carries no Camunda 7 data.
      if (!element.$type.endsWith('EventDefinition')) {
        for (const value of extensionValues(element)) {
          if (this.prefixes.has(prefixOf(value))) this.diagnostics.warning('camunda7.extension-ignored', `${value.$type} has no effect on ${element.$type}; dropped`, id, true);
        }
      }
      return undefined;
    }
    const fragment: ElementFragment = { element: id, bpmnType: element.$type };
    const extensions: Record<string, Json> = {};
    this.parameterSites = {};
    const read = new Set<string>();
    const attr = (name: string): string | undefined => {
      read.add(name);
      const v = element.get(`camunda:${name}`);
      return v === undefined || v === null ? undefined : String(v);
    };
    const flag = (name: string): boolean | undefined => {
      read.add(name);
      const v = element.get(`camunda:${name}`);
      return typeof v === 'boolean' ? v : undefined;
    };

    // Extension elements, grouped by local type, with placement checked.
    const byType = new Map<string, ModdleElement[]>();
    for (const value of extensionValues(element)) {
      if (!this.prefixes.has(prefixOf(value))) {
        this.diagnostics.warning('camunda7.foreign-extension', `extension element ${value.$type} is not a Camunda 7 extension; dropped`, id, true);
        continue;
      }
      const type = localType(value);
      const allowed = PLACEMENT[type];
      if (allowed && !allowed.has('*') && !allowed.has(element.$type)) {
        this.diagnostics.error('camunda7.extension-misplaced', `${value.$type} is not allowed on ${element.$type}; not read`, id);
        continue;
      }
      byType.set(type, [...(byType.get(type) ?? []), value]);
    }
    const consumed = new Set<string>();
    const take = (type: string): ModdleElement[] => {
      consumed.add(type);
      return byType.get(type) ?? [];
    };

    this.template(element, extensions, read);
    this.baseExpressions(id, element, fragment, attr);

    // Implementation of service-task-like elements, script tasks and message throw events.
    const fields = this.fields(id, take('Field'), extensions);
    const retryCycle = take('FailedJobRetryTimeCycle')[0];
    const cycle = retryCycle ? (str(retryCycle, 'body') ?? '').trim() : undefined;
    if (cycle !== undefined) {
      extensions.failedJobRetryTimeCycle = cycle;
      this.diagnostics.info('camunda7.retry-cycle', 'failedJobRetryTimeCycle sets the job retry count; the back-off schedule is kept as extension data', id);
    }
    const retries = (cycle !== undefined ? retriesFromCycle(cycle) : undefined) ?? CAMUNDA7_DEFAULT_RETRIES;

    if (SERVICE_TASK_LIKE.has(element.$type)) {
      const binding = this.implementation(id, element, attr, fields, retries, extensions, take('Connector')[0]);
      if (binding) fragment.binding = binding.binding;
      if (binding?.connectorIo) fragment.io = binding.connectorIo;
    } else if (element.$type === 'bpmn:ScriptTask') {
      const binding = this.scriptTask(id, element, attr, retries);
      if (binding) fragment.binding = binding;
    } else if (EVENT_TYPES.has(element.$type)) {
      const message = many(element, 'eventDefinitions').find((d) => d.$type === 'bpmn:MessageEventDefinition');
      if (message && (element.$type === 'bpmn:EndEvent' || element.$type === 'bpmn:IntermediateThrowEvent')) {
        const dAttr = (name: string) => {
          const v = message.get(`camunda:${name}`);
          return v === undefined || v === null ? undefined : String(v);
        };
        const binding = this.implementation(
          id,
          message,
          dAttr,
          this.fields(
            id,
            extensionValues(message).filter((v) => localType(v) === 'Field'),
            extensions,
          ),
          retries,
          extensions,
          undefined,
        );
        if (binding) fragment.binding = binding.binding;
      }
    }
    if (!consumed.has('Connector')) take('Connector');

    if (element.$type === 'bpmn:UserTask') fragment.binding = this.userTask(id, attr, extensions, take);
    if (element.$type === 'bpmn:StartEvent') this.startEvent(id, attr, extensions, take);
    if (element.$type === 'bpmn:Process') this.process(id, element, attr, flag, extensions, take);

    // Input and output mappings (activity level, after any connector mapping).
    const io = take('InputOutput')[0];
    if (io) {
      const own = this.io(id, io);
      fragment.io = fragment.io ? { inputs: [...own.inputs, ...fragment.io.inputs], outputs: [...fragment.io.outputs, ...own.outputs] } : own;
    }

    if (element.$type === 'bpmn:CallActivity') this.callActivity(id, element, fragment, attr, extensions, take);

    // Asynchronous continuations.
    if (ASYNC_CAPABLE.has(element.$type)) {
      const before = (flag('asyncBefore') ?? false) || (flag('async') ?? false);
      const after = flag('asyncAfter') ?? false;
      if (before || after) fragment.async = { before, after };
      if (flag('exclusive') === false) extensions.exclusive = false;
      const priority = attr('jobPriority');
      if (priority !== undefined) extensions.jobPriority = priority;
    }

    const loop = child(element, 'loopCharacteristics');
    if (loop?.$type === 'bpmn:MultiInstanceLoopCharacteristics') fragment.loop = this.multiInstance(id, loop, extensions);

    const listeners: IrListener[] = [];
    const details: Record<string, Json> = {};
    for (const listener of [...take('ExecutionListener'), ...take('TaskListener')]) {
      const task = localType(listener) === 'TaskListener';
      const kind = task ? 'task' : 'execution';
      const raw = str(listener, 'event') ?? (task ? 'create' : 'start');
      const event = (task ? TASK_EVENTS : EXECUTION_EVENTS)[raw];
      if (!event) {
        this.diagnostics.warning('camunda7.listener-event-unsupported', `${kind} listener event ${raw} has no IR form; dropped`, id, true);
        continue;
      }
      const detail: Record<string, Json> = {};
      const job = this.listenerJob(id, listener, kind, detail);
      if (!job) continue;
      if (Object.keys(detail).length) details[listeners.length] = detail;
      listeners.push({ event, job });
    }
    if (Object.keys(details).length) extensions.listenerDetails = details;
    if (listeners.length) fragment.listeners = listeners;

    const properties = take('Properties')[0];
    if (properties) {
      const values = many(properties, 'values');
      if (!values.length) this.diagnostics.info('camunda7.empty-extension', 'an empty camunda:properties has no effect and is not written back', id, true);
      else extensions.properties = Object.fromEntries(values.map((p) => [str(p, 'name') ?? '', str(p, 'value') ?? '']));
    }

    const errorDefinitions = take('ErrorEventDefinition');
    if (errorDefinitions.length) {
      extensions.externalErrors = errorDefinitions.map((e) => toJson(e));
      this.diagnostics.warning(
        'camunda7.external-task-errors',
        'camunda:errorEventDefinition error mapping of an external task is kept as extension data and not evaluated',
        id,
        true,
      );
    }

    this.eventDefinitionExtensions(id, element, fragment, extensions);
    if (element.$type === 'bpmn:Error') {
      const message = attr('errorMessage');
      if (message !== undefined) extensions.errorMessage = message;
    }

    for (const type of byType.keys()) {
      if (!consumed.has(type)) this.diagnostics.warning('camunda7.extension-ignored', `camunda:${type} has no effect on ${element.$type}; dropped`, id, true);
    }
    this.unreadAttributes(id, element, read);
    if (Object.keys(this.parameterSites).length) extensions.parameterDefinitions = this.parameterSites;
    if (Object.keys(extensions).length) fragment.extensions = extensions;
    return Object.keys(fragment).length > 2 ? fragment : undefined;
  }

  private unreadAttributes(id: string, element: ModdleElement, read: Set<string>): void {
    for (const name of CAMUNDA7_ATTRIBUTES) {
      if (read.has(name) || !(Object.hasOwn(element, name) || Object.hasOwn(element, `camunda:${name}`))) continue;
      this.diagnostics.warning('camunda7.attribute-ignored', `camunda:${name} has no effect on ${element.$type}; dropped`, id, true);
    }
    for (const key of Object.keys(element.$attrs ?? {})) {
      const at = key.indexOf(':');
      if (at > 0 && this.prefixes.has(key.slice(0, at))) this.diagnostics.warning('camunda7.attribute-misplaced', `${key} is not defined for ${element.$type}; dropped`, id, true);
    }
  }

  private template(element: ModdleElement, extensions: Record<string, Json>, read: Set<string>): void {
    const modeler: Record<string, Json> = {};
    for (const name of ['modelerTemplate', 'modelerTemplateVersion']) {
      read.add(name);
      const value = element.get(`camunda:${name}`);
      if (value !== undefined && value !== null) modeler[name] = value as Json;
    }
    if (Object.keys(modeler).length) extensions.modeler = modeler;
    read.add('diagramRelationId');
  }

  private baseExpressions(id: string, element: ModdleElement, fragment: ElementFragment, attr: (name: string) => string | undefined): void {
    const expressions: Partial<Record<ExpressionSite, IrExpression>> = {};
    const set = (site: ExpressionSite, value: IrExpression | undefined) => {
      if (value !== undefined) expressions[site] = value;
    };
    switch (element.$type) {
      case 'bpmn:SequenceFlow':
        set('condition', this.formal(child(element, 'conditionExpression'), id, 'condition', 'boolean'));
        break;
      case 'bpmn:ComplexGateway':
        set('activationCondition', this.formal(child(element, 'activationCondition'), id, 'activationCondition', 'boolean'));
        break;
      case 'bpmn:Message':
      case 'bpmn:Signal': {
        const name = str(element, 'name');
        if (name && /[$#]\{/.test(name)) set('name', this.value(name, id, 'name'));
        break;
      }
    }
    for (const definition of firstDefinitions(element, this.diagnostics, CAMUNDA7_ATTRIBUTES)) {
      if (definition.$type === 'bpmn:TimerEventDefinition') {
        for (const site of ['timeDate', 'timeDuration', 'timeCycle'] as const) {
          const raw = body(child(definition, site))?.trim();
          if (raw !== undefined) set(site, this.read(raw, id, site, 'string', 'literal'));
        }
      } else if (definition.$type === 'bpmn:ConditionalEventDefinition') {
        set('condition', this.formal(child(definition, 'condition'), id, 'condition', 'boolean'));
        const variable = definition.get('camunda:variableName');
        const events = definition.get('camunda:variableEvents');
        const variables = typeof variable === 'string' && variable ? [variable] : undefined;
        const eventList = typeof events === 'string' && events ? events.split(',').map((e) => e.trim()) : undefined;
        if (variables || eventList) fragment.conditionalFilter = { ...(variables ? { variables } : {}), ...(eventList ? { events: eventList } : {}) };
      }
    }
    void attr;
    if (Object.keys(expressions).length) fragment.expressions = expressions;
  }

  private fields(id: string, fields: ModdleElement[], extensions: Record<string, Json>): Record<string, string> {
    const kinds: Record<string, string> = {};
    const out: Record<string, string> = {};
    for (const field of fields) {
      const name = str(field, 'name');
      if (!name) {
        this.diagnostics.error('camunda7.field-name-missing', 'a camunda:field needs a name', id);
        continue;
      }
      const set = (['stringValue', 'string', 'expression'] as const).filter((key) => str(field, key) !== undefined);
      if (set.length > 1) {
        this.diagnostics.warning('camunda7.field-ambiguous', `camunda:field ${name} sets ${set.map((k) => `camunda:${k}`).join(' and ')}; only the first is kept`, id, true);
      }
      const value = str(field, set[0] ?? 'stringValue') ?? '';
      out[name] = value;
      const kind = set[0] === 'expression' ? 'expression' : 'stringValue';
      if (fieldKind(value) !== kind) kinds[name] = kind;
    }
    if (Object.keys(kinds).length) extensions.fieldKinds = kinds;
    return out;
  }

  /** class, delegateExpression, expression, external topic and connector implementations. */
  private implementation(
    id: string,
    element: ModdleElement,
    attr: (name: string) => string | undefined,
    fields: Record<string, string>,
    retries: number,
    extensions: Record<string, Json>,
    connector: ModdleElement | undefined,
  ): { binding: JobBinding | FeelScript | DecisionBinding; connectorIo?: IoMapping } | undefined {
    const javaClass = attr('class');
    const delegate = attr('delegateExpression');
    const expression = attr('expression');
    const type = attr('type');
    const topic = attr('topic');
    const resultVariable = attr('resultVariable');
    const decisionRef = element.$type === 'bpmn:BusinessRuleTask' ? attr('decisionRef') : undefined;
    const taskPriority = attr('taskPriority');
    if (taskPriority !== undefined) extensions.taskPriority = taskPriority;
    const kinds = [javaClass, delegate, expression, type, decisionRef, connector].filter((v) => v !== undefined);
    if (kinds.length > 1)
      this.diagnostics.error('camunda7.ambiguous-implementation', 'only one of class, delegateExpression, expression, type, decisionRef and connector may be set', id);
    const job = (jobType: string, headers: Record<string, string>): JobBinding => ({ kind: 'job', mode: 'job', type: jobType, retries, headers });

    if (decisionRef !== undefined) return { binding: this.decision(id, attr, decisionRef, resultVariable, extensions) };
    if (javaClass !== undefined) {
      extensions.implementation = { kind: 'class', value: javaClass };
      this.diagnostics.warning('camunda7.delegate-job', `Java delegate ${javaClass} becomes job type ${javaClass} for an external worker`, id);
      return { binding: job(javaClass, fields) };
    }
    if (delegate !== undefined) {
      extensions.implementation = { kind: 'delegateExpression', value: delegate };
      this.diagnostics.warning('camunda7.delegate-job', `delegate expression ${delegate} becomes job type ${expressionName(delegate)} for an external worker`, id);
      return { binding: job(expressionName(delegate), fields) };
    }
    if (expression !== undefined) {
      extensions.implementation = { kind: 'expression', value: expression, ...(resultVariable ? { resultVariable } : {}) };
      // Camunda 8 allows a script only on a script task, so the Camunda 8 conversion keeps a value expression a job.
      if (resultVariable && this.juelMode === 'carry') {
        // A value expression: a constant is a FEEL script, any other JUEL a JUEL program run as the script.
        const program = this.feel(expression, id, 'camunda:expression');
        if (program) {
          delete extensions.implementation;
          return { binding: { kind: 'feelScript', expression: program, resultVariable } };
        }
      }
      const why = resultVariable ? 'Camunda 8 runs a script only on a script task' : 'it has no result variable, so it runs only for its side effects';
      this.diagnostics.warning('camunda7.expression-job', `expression ${expression} becomes job type ${expressionName(expression)} (${why})`, id);
      return { binding: job(expressionName(expression), { ...fields, ...(resultVariable ? { resultVariable } : {}) }) };
    }
    if (type !== undefined) {
      if (type !== 'external') {
        this.diagnostics.error('camunda7.implementation-type', `camunda:type ${type} is not supported; only external`, id);
        return undefined;
      }
      if (!topic) {
        this.diagnostics.error('camunda7.topic-missing', 'an external task needs a camunda:topic', id);
        return undefined;
      }
      if (Object.keys(fields).length) this.diagnostics.warning('camunda7.external-fields', 'camunda:field has no effect on an external task; kept as headers', id);
      const value = this.value(topic, id, 'camunda:topic');
      if (value === undefined) return undefined;
      return { binding: { kind: 'job', mode: 'job', type: value, retries, headers: fields } };
    }
    if (connector) {
      const connectorId = str(connector, 'connectorId');
      if (!connectorId) {
        this.diagnostics.error('camunda7.connector-id-missing', 'a camunda:connector needs a connectorId', id);
        return undefined;
      }
      this.diagnostics.warning(
        'camunda7.connector-job',
        `connector ${connectorId} becomes job type connector:${connectorId}; its input and output mappings join the activity mappings`,
        id,
      );
      const io = child(connector, 'inputOutput');
      const connectorIo = io ? this.io(id, io, 'connector') : undefined;
      // The counts let export split the joined mappings back: connector inputs come last, connector outputs first.
      extensions.implementation = {
        kind: 'connector',
        value: connectorId,
        ...(connectorIo?.inputs.length ? { inputs: connectorIo.inputs.length } : {}),
        ...(connectorIo?.outputs.length ? { outputs: connectorIo.outputs.length } : {}),
      };
      return { binding: job(`connector:${connectorId}`, fields), ...(connectorIo ? { connectorIo } : {}) };
    }
    if (resultVariable !== undefined)
      this.diagnostics.warning('camunda7.result-without-expression', 'camunda:resultVariable needs camunda:expression or a decision; dropped', id, true);
    return undefined;
  }

  private decision(
    id: string,
    attr: (name: string) => string | undefined,
    decisionRef: string,
    resultVariable: string | undefined,
    extensions: Record<string, Json>,
  ): DecisionBinding {
    const decisionId = this.value(decisionRef, id, 'camunda:decisionRef') ?? decisionRef;
    const map = attr('mapDecisionResult');
    if (map !== undefined && map !== 'resultList') {
      extensions.mapDecisionResult = map;
      this.diagnostics.info('camunda7.map-decision-result', `mapDecisionResult ${map} is kept; the decision activity shapes the result accordingly`, id);
    }
    const tenant = attr('decisionRefTenantId');
    if (tenant !== undefined) this.tenant(id, tenant, extensions, 'decisionRefTenantId');
    if (!resultVariable) this.diagnostics.warning('camunda7.decision-result-missing', 'a decision without camunda:resultVariable stores its result nowhere', id);
    return {
      kind: 'decision',
      decisionId,
      resultVariable: resultVariable ?? '',
      binding: this.binding(id, attr('decisionRefBinding'), attr('decisionRefVersion'), attr('decisionRefVersionTag'), 'decisionRef'),
    };
  }

  private tenant(id: string, tenant: string, extensions: Record<string, Json>, name: string): void {
    extensions[name] = tenant;
    this.diagnostics.warning('camunda7.tenant-reference', `${name} ${tenant} crosses tenants; a tenant is a namespace and the reference resolves in the caller's`, id, true);
  }

  private binding(id: string, mode: string | undefined, version: string | undefined, versionTag: string | undefined, field: string): ResourceBinding {
    switch (mode ?? 'latest') {
      case 'latest':
      case 'deployment':
        return { mode: (mode ?? 'latest') as 'latest' | 'deployment' };
      case 'version': {
        const n = Number(version);
        if (version === undefined || !Number.isInteger(n)) {
          this.diagnostics.error('camunda7.binding-version-invalid', `${field} binding version needs an integer version, got ${version}`, id);
          return { mode: 'latest' };
        }
        return { mode: 'version', version: n };
      }
      case 'versionTag':
        if (!versionTag) this.diagnostics.error('camunda7.binding-version-tag-missing', `${field} binding versionTag needs a version tag`, id);
        return { mode: 'versionTag', versionTag: versionTag ?? '' };
      default:
        this.diagnostics.error('camunda7.binding-invalid', `${field} binding ${mode} is not latest, deployment, version or versionTag`, id);
        return { mode: 'latest' };
    }
  }

  private scriptTask(id: string, element: ModdleElement, attr: (name: string) => string | undefined, retries: number): FeelScript | JobBinding | undefined {
    const format = str(element, 'scriptFormat');
    const script = str(element, 'script');
    const resource = attr('resource');
    const resultVariable = attr('resultVariable');
    if (!format) {
      this.diagnostics.error('camunda7.script-format-missing', 'a script task needs a scriptFormat', id);
      return undefined;
    }
    if (/^feel$/i.test(format) && script !== undefined && resource === undefined) {
      if (!resultVariable) this.diagnostics.warning('camunda7.script-result-missing', 'a FEEL script without camunda:resultVariable has no effect', id);
      const program = this.expr.compile(script.trim(), id, 'script');
      return program ? { kind: 'feelScript', expression: program, resultVariable: resultVariable ?? '' } : undefined;
    }
    const language = format.toLowerCase();
    this.diagnostics.warning('camunda7.script-job', `a ${format} script becomes job type script:${language} for an external worker; it never runs in-process`, id);
    return {
      kind: 'job',
      mode: 'job',
      type: `script:${language}`,
      retries,
      headers: { ...(script !== undefined ? { script } : {}), ...(resource !== undefined ? { resource } : {}), ...(resultVariable ? { resultVariable } : {}) },
    };
  }

  private userTask(id: string, attr: (name: string) => string | undefined, extensions: Record<string, Json>, take: (type: string) => ModdleElement[]): UserTaskBinding {
    const binding: Mutable<UserTaskBinding> = { kind: 'userTask', headers: {} };
    for (const field of ['assignee', 'candidateUsers', 'candidateGroups', 'dueDate', 'followUpDate', 'priority'] as const) {
      // Dates stay objects: Camunda 7 accepts a Date or an ISO 8601 string, and a Date coerced to string is not ISO.
      const value = this.value(attr(field), id, `camunda:${field}`, field === 'priority' ? 'long' : field === 'dueDate' || field === 'followUpDate' ? 'object' : 'string');
      if (value !== undefined) binding[field] = value;
    }
    const form = this.form(id, attr, extensions);
    if (form) binding.form = form;
    this.formData(id, extensions, take);
    return binding;
  }

  private form(id: string, attr: (name: string) => string | undefined, extensions: Record<string, Json>): FormReference | undefined {
    const handler = attr('formHandlerClass');
    if (handler !== undefined) {
      extensions.formHandlerClass = handler;
      this.diagnostics.warning('camunda7.form-handler', `form handler class ${handler} is Java; kept as extension data`, id, true);
    }
    const formKey = attr('formKey');
    const formRef = attr('formRef');
    const refBinding = attr('formRefBinding');
    const refVersion = attr('formRefVersion');
    if (formKey !== undefined && formRef !== undefined) this.diagnostics.error('camunda7.form-ambiguous', 'only one of camunda:formKey and camunda:formRef may be set', id);
    if (formRef !== undefined) {
      const value = this.value(formRef, id, 'camunda:formRef');
      if (value === undefined) return undefined;
      return { kind: 'formId', value, binding: this.binding(id, refBinding, refVersion, undefined, 'formRef') };
    }
    if (formKey !== undefined) {
      const value = this.value(formKey, id, 'camunda:formKey');
      return value === undefined ? undefined : { kind: 'formKey', value };
    }
    return undefined;
  }

  private formData(id: string, extensions: Record<string, Json>, take: (type: string) => ModdleElement[]): void {
    const data = [...take('FormData'), ...take('FormProperty')];
    if (data.length) {
      extensions.formData = data.map((d) => toJson(d));
      this.diagnostics.warning('camunda7.generated-form', 'camunda:formData and camunda:formProperty generated forms are kept as extension data; no form is rendered', id, true);
    }
  }

  private startEvent(id: string, attr: (name: string) => string | undefined, extensions: Record<string, Json>, take: (type: string) => ModdleElement[]): void {
    const form = this.form(id, attr, extensions);
    if (form) {
      extensions.startForm = form as unknown as Json;
      this.diagnostics.info('camunda7.start-form', 'a start event form is kept as extension data for the task list; it does not change execution', id);
    }
    const initiator = attr('initiator');
    if (initiator !== undefined) {
      extensions.initiator = initiator;
      this.diagnostics.warning('camunda7.initiator', 'camunda:initiator (the starting user id variable) is kept as extension data and not set', id, true);
    }
    this.formData(id, extensions, take);
  }

  private process(
    id: string,
    element: ModdleElement,
    attr: (name: string) => string | undefined,
    flag: (name: string) => boolean | undefined,
    extensions: Record<string, Json>,
    take: (type: string) => ModdleElement[],
  ): void {
    const versionTag = attr('versionTag');
    if (versionTag !== undefined) extensions.versionTag = versionTag;
    const inert: Record<string, Json> = {};
    for (const name of ['candidateStarterGroups', 'candidateStarterUsers', 'historyTimeToLive', 'jobPriority', 'taskPriority']) {
      const value = attr(name);
      if (value !== undefined) inert[name] = value;
    }
    if (Object.hasOwn(element, 'isStartableInTasklist')) inert.isStartableInTasklist = flag('isStartableInTasklist') ?? true;
    else flag('isStartableInTasklist');
    const starters = take('PotentialStarter');
    if (starters.length) inert.potentialStarters = starters.map((s) => toJson(s));
    if (Object.keys(inert).length) {
      extensions.processSettings = inert;
      this.diagnostics.info('camunda7.process-settings', `process settings ${Object.keys(inert).join(', ')} are kept as extension data`, id, true);
    }
  }

  /** Activity (or, with `scope` connector, connector) input and output mappings. Sites are `input <name>`, `output <name>`. */
  private io(id: string, mapping: ModdleElement, scope: 'activity' | 'connector' = 'activity'): IoMapping {
    const read = (list: ModdleElement[], direction: 'input' | 'output'): IoParameter[] =>
      list.flatMap((parameter) => {
        const target = str(parameter, 'name');
        if (!target) {
          this.diagnostics.error('camunda7.io-name-missing', `a camunda:${direction}Parameter needs a name`, id);
          return [];
        }
        const source = this.parameterValue(id, parameter, `${scope === 'connector' ? 'connector ' : ''}${direction} ${target}`);
        if (source === 'refused') return [];
        return [source === undefined ? { target } : { target, source }];
      });
    return { inputs: read(many(mapping, 'inputParameters'), 'input'), outputs: read(many(mapping, 'outputParameters'), 'output') };
  }

  /** A parameter's text, list, map or script value; a list or map with non-constant JUEL is carried whole. */
  private parameterValue(id: string, parameter: ModdleElement, site: string): IrExpression | undefined | 'refused' {
    const definition = child(parameter, 'definition');
    if (!definition) {
      const text = str(parameter, 'value');
      if (text === undefined || text === '') return undefined;
      return this.value(text, id, site, 'object') ?? 'refused';
    }
    if (hasScript(definition)) {
      // Never refused (ADR 0001 owner ruling) and never executed in process: the parameter compiles to an unevaluable program
      // that raises an incident when it runs; the original definition is kept for Camunda 7 export.
      const language = scriptLanguage(definition);
      if (this.juelMode === 'translate') {
        this.diagnostics.warning('camunda7.script-parameter', `${site}: a ${language} script parameter has no Camunda 8 form; removed`, id, true);
        return undefined;
      }
      this.parameterSites[site] = toJson(definition);
      this.diagnostics.warning(
        'camunda7.script-parameter',
        `${site}: a ${language} script parameter raises an incident when it runs; rice-flow never runs model-embedded code`,
        id,
      );
      const unevaluable: IrUnevaluableProgram = { kind: 'unevaluable', source: scriptSource(definition), language, reason: SCRIPT_PARAMETER_REASON };
      return unevaluable;
    }
    const translate = this.juelMode === 'translate';
    const feel = definitionFeel(definition, translate ? (text) => this.translatedText(id, site, text) : exactText);
    if (feel !== undefined) return this.expr.compile(feel, id, site) ?? 'refused';
    if (!translate && definitionTexts(definition).some((text) => text !== undefined && isJuelExpression(text) && juelConstant(text) === undefined)) {
      // One JUEL collection program: each entry is a JUEL template (plain text stays a literal). The definition is kept for
      // Camunda 7 export, because the program source is a canonical rendering, not Camunda 7 XML.
      this.parameterSites[site] = toJson(definition);
      const compiled = compileJuelCollection(collectionShape(definition));
      if (compiled.kind === 'diagnostics') {
        const detail = compiled.diagnostics.map((d) => `${d.code}: ${d.message}`).join('; ');
        this.diagnostics.warning('camunda7.juel-invalid', `${site}: JUEL does not parse (${detail}); it raises an incident when it runs`, id);
        const unevaluable: IrUnevaluableProgram = {
          kind: 'unevaluable',
          source: juelCollectionSource(collectionShape(definition)),
          language: JUEL_LANGUAGE,
          reason: `JUEL does not parse: ${detail}`,
        };
        return unevaluable;
      }
      return compiled;
    }
    if (!translate) this.diagnostics.error('camunda7.parameter-unsupported', `${site}: ${definition.$type} is not a supported parameter value`, id);
    return 'refused';
  }

  /** An entry text translated to FEEL for the Camunda 8 conversion, reported approximate. */
  private translatedText(id: string, site: string, text: string | undefined): string | undefined {
    const exact = exactText(text);
    if (exact !== undefined || text === undefined) return exact;
    const t = translateJuel(text);
    if (!t.ok) {
      this.diagnostics.warning('camunda7.juel-untranslatable', `${site}: JUEL ${text} has no FEEL translation (${t.code}: ${t.message}); removed`, id, true);
      return undefined;
    }
    this.diagnostics.warning('camunda7.juel-approximate', `${site}: JUEL ${text} is translated to FEEL, which coerces operands and nulls differently`, id, true);
    return t.kind === 'literal' ? JSON.stringify(t.value) : t.feel;
  }

  private callActivity(
    id: string,
    element: ModdleElement,
    fragment: ElementFragment,
    attr: (name: string) => string | undefined,
    extensions: Record<string, Json>,
    take: (type: string) => ModdleElement[],
  ): void {
    const calledText = str(element, 'calledElement');
    const caseRef = attr('caseRef');
    for (const name of ['caseBinding', 'caseVersion', 'caseTenantId']) attr(name);
    if (caseRef !== undefined) {
      this.diagnostics.error('camunda7.case-reference', 'a call activity that calls a CMMN case cannot run; CMMN is not supported', id);
      return;
    }
    for (const name of ['variableMappingClass', 'variableMappingDelegateExpression']) {
      const value = attr(name);
      if (value !== undefined) {
        extensions[name] = value;
        this.diagnostics.error('camunda7.variable-mapping-delegate', `${name} ${value} maps variables in Java; replace it with camunda:in and camunda:out`, id);
      }
    }
    const tenant = attr('calledElementTenantId');
    if (tenant !== undefined) this.tenant(id, tenant, extensions, 'calledElementTenantId');
    const inputs: IoParameter[] = [];
    const outputs: IoParameter[] = [];
    let toChild = false;
    let toParent = false;
    const bindingParameter = (b: ModdleElement, direction: 'in' | 'out'): IoParameter | undefined => {
      const target = str(b, 'target');
      const source = str(b, 'source');
      const sourceExpression = str(b, 'sourceExpression');
      if (!target) {
        this.diagnostics.error('camunda7.in-out-target-missing', `a camunda:${direction} needs a target`, id);
        return undefined;
      }
      const local = b.get('local') === true;
      // A local camunda:in source reads only the call activity's own variables: exactly JUEL getVariableLocal, which the token
      // engine serves from the evaluating scope (#43). A local sourceExpression or camunda:out sets `scope: 'local'` (#88).
      if (this.juelMode === 'carry' && local && direction === 'in' && sourceExpression === undefined && source) {
        return { target, source: this.juel(localRead(source), id, `camunda:in ${target}`, 'object') };
      }
      const scope = local ? { scope: 'local' as const } : {};
      if (sourceExpression !== undefined) {
        const value = this.value(sourceExpression, id, `camunda:${direction} ${target}`, 'object');
        return value === undefined ? undefined : { target, source: value, ...scope };
      }
      if (!source) {
        this.diagnostics.error('camunda7.in-out-source-missing', `a camunda:${direction} needs a source or sourceExpression`, id);
        return undefined;
      }
      const name = this.expr.compile(variableFeel(source), id, `camunda:${direction} ${target}`);
      return name ? { target, source: name, ...scope } : undefined;
    };
    for (const b of take('In')) {
      const businessKey = str(b, 'businessKey');
      if (businessKey !== undefined) {
        // The IR keeps a business id the Camunda 8 way: `=` and FEEL, or a literal; carried JUEL keeps its raw text.
        const value = this.value(businessKey, id, 'camunda:in businessKey');
        if (value !== undefined) extensions.businessId = typeof value === 'string' ? `=${JSON.stringify(value)}` : isFeelProgram(value) ? `=${value.source}` : value.source;
        continue;
      }
      if (str(b, 'variables') === 'all') {
        toChild = true;
        continue;
      }
      const p = bindingParameter(b, 'in');
      if (p) inputs.push(p);
    }
    for (const b of take('Out')) {
      if (str(b, 'variables') === 'all') {
        toParent = true;
        continue;
      }
      const p = bindingParameter(b, 'out');
      if (p) outputs.push(p);
    }
    const called = this.value(calledText, id, 'calledElement');
    if (called === undefined) {
      if (calledText === undefined) this.diagnostics.error('camunda7.called-element-missing', 'a call activity needs a calledElement', id);
      return;
    }
    fragment.called = {
      element: called,
      binding: this.binding(id, attr('calledElementBinding'), attr('calledElementVersion'), attr('calledElementVersionTag'), 'calledElement'),
      propagate: { toChild, toParent },
    };
    if (fragment.io && (fragment.io.inputs.length || fragment.io.outputs.length)) {
      // The activity's own camunda:inputOutput joins the call mappings (its inputs first, its outputs last); the counts let
      // export split them back. The IR has one mapping list per call, so these local variables also reach the child.
      extensions.activityIo = { inputs: fragment.io.inputs.length, outputs: fragment.io.outputs.length };
      this.diagnostics.info('camunda7.call-activity-io', 'camunda:inputOutput on a call activity joins the call mappings; its inputs also reach the called process', id, true);
    }
    if (inputs.length || outputs.length || fragment.io) {
      fragment.io = { inputs: [...(fragment.io?.inputs ?? []), ...inputs], outputs: [...outputs, ...(fragment.io?.outputs ?? [])] };
    }
  }

  private multiInstance(id: string, loop: ModdleElement, extensions: Record<string, Json>): LoopSpec {
    const spec: Mutable<Extract<LoopSpec, { kind: 'multiInstance' }>> = {
      kind: 'multiInstance',
      sequential: loop.get('isSequential') === true,
      body: `${id}#body`,
      behavior: ({ All: 'all', One: 'one', Complex: 'complex', None: 'none' } as const)[(str(loop, 'behavior') ?? 'All') as 'All'] ?? 'all',
    };
    const cardinality = this.formal(child(loop, 'loopCardinality'), id, 'loopCardinality', 'long');
    if (cardinality) spec.cardinality = cardinality;
    const completion = this.formal(child(loop, 'completionCondition'), id, 'completionCondition', 'boolean');
    if (completion) spec.completionCondition = completion;
    const collection = loop.get('camunda:collection');
    if (typeof collection === 'string' && collection) {
      // A plain name is a variable; anything else is JUEL.
      const program = /^[A-Za-z_][A-Za-z0-9_]*$/.test(collection) ? this.expr.compile(collection, id, 'camunda:collection') : this.feel(collection, id, 'camunda:collection');
      if (program) spec.inputCollection = program;
    }
    const element = loop.get('camunda:elementVariable');
    if (typeof element === 'string' && element) spec.inputElement = element;
    if (!spec.inputCollection && !spec.cardinality)
      this.diagnostics.error('camunda7.multi-instance-input-missing', 'a multi-instance activity needs camunda:collection or a loop cardinality', id);
    const before = loop.get('camunda:asyncBefore') === true || loop.get('camunda:async') === true;
    const after = loop.get('camunda:asyncAfter') === true;
    if (before || after) {
      extensions.multiInstanceAsync = { before, after };
      this.diagnostics.info('camunda7.multi-instance-async', 'asynchronous continuations on the multi-instance body are kept as extension data', id, true);
    }
    for (const value of extensionValues(loop)) {
      if (localType(value) === 'FailedJobRetryTimeCycle') extensions.multiInstanceRetryCycle = (str(value, 'body') ?? '').trim();
      else this.diagnostics.warning('camunda7.extension-ignored', `${value.$type} has no effect on multi-instance loop characteristics; dropped`, id, true);
    }
    return spec;
  }

  /** A listener job: class, delegate expression, expression and script listeners all run in an external worker. */
  private listenerJob(id: string, listener: ModdleElement, kind: string, detail: Record<string, Json>): JobBinding | undefined {
    const headers = this.fields(id, many(listener, 'fields'), detail);
    const javaClass = str(listener, 'class');
    const delegate = str(listener, 'delegateExpression');
    const expression = str(listener, 'expression');
    const script = child(listener, 'script');
    let implementation: ListenerImplementation | undefined;
    if (javaClass) implementation = { kind: 'class', value: javaClass };
    else if (delegate) implementation = { kind: 'delegateExpression', value: delegate };
    else if (expression) implementation = { kind: 'expression', value: expression };
    else if (script) {
      implementation = { kind: 'script', value: (str(script, 'scriptFormat') ?? '').toLowerCase() };
      // Script job headers share names with legal injected fields.
      const reserved: Record<string, string> = {};
      for (const key of ['script', 'resource']) {
        if (headers[key] !== undefined) reserved[key] = headers[key];
        delete headers[key];
      }
      if (Object.keys(reserved).length) detail.scriptFields = reserved;
      const text = str(script, 'value');
      const resource = str(script, 'resource');
      if (text !== undefined) headers.script = text;
      if (resource !== undefined) headers.resource = resource;
    }
    const type =
      implementation?.kind === 'script' ? `script:${implementation.value}` : implementation?.kind === 'class' ? implementation.value : expressionName(implementation?.value ?? '');
    if (!implementation || !type) {
      this.diagnostics.error('camunda7.listener-implementation-missing', `a ${kind} listener needs a class, delegateExpression, expression or script`, id);
      return undefined;
    }
    const inferred = inferListener(type);
    if (inferred?.kind !== implementation.kind || inferred.value !== implementation.value) detail.implementation = implementation;
    this.diagnostics.warning('camunda7.listener-job', `the ${kind} listener becomes job type ${type} for an external worker`, id);
    return { kind: 'job', mode: 'job', type, retries: CAMUNDA7_DEFAULT_RETRIES, headers };
  }

  /** camunda attributes and elements on event definitions. */
  private eventDefinitionExtensions(id: string, element: ModdleElement, fragment: ElementFragment, extensions: Record<string, Json>): void {
    for (const definition of firstDefinitions(element)) {
      const kept: Record<string, Json> = {};
      for (const name of ['errorCodeVariable', 'errorMessageVariable', 'escalationCodeVariable']) {
        const value = definition.get(`camunda:${name}`);
        if (typeof value === 'string') kept[name] = value;
      }
      if (definition.$type === 'bpmn:SignalEventDefinition' && definition.get('camunda:async') === true) kept.signalAsync = true;
      if (Object.keys(kept).length) {
        extensions.eventDefinition = { ...(extensions.eventDefinition as Record<string, Json>), ...kept };
        this.diagnostics.warning('camunda7.event-definition-variables', `${Object.keys(kept).join(', ')} on ${definition.$type} are kept as extension data and not set`, id, true);
      }
      if (definition.$type === 'bpmn:SignalEventDefinition') {
        const ins = extensionValues(definition).filter((v) => localType(v) === 'In');
        const inputs: IoParameter[] = [];
        for (const b of ins) {
          if (str(b, 'variables') === 'all') {
            extensions.signalPayloadAll = true;
            this.diagnostics.warning('camunda7.signal-payload-all', 'a signal carrying all variables is kept as extension data; map the payload explicitly', id, true);
            continue;
          }
          const target = str(b, 'target');
          if (!target) {
            this.diagnostics.error('camunda7.in-out-target-missing', 'a camunda:in needs a target', id);
            continue;
          }
          const expression = str(b, 'sourceExpression');
          const name = str(b, 'source');
          const site = `signal payload ${target}`;
          const value = expression !== undefined ? this.value(expression, id, site, 'object') : name ? this.expr.compile(variableFeel(name), id, site) : undefined;
          if (value !== undefined) inputs.push({ target, source: value });
        }
        if (inputs.length) {
          // The payload joins the activity inputs last; the count lets export write it back on the signal definition.
          fragment.io = { inputs: [...(fragment.io?.inputs ?? []), ...inputs], outputs: fragment.io?.outputs ?? [] };
          extensions.signalPayload = inputs.length;
        }
      }
      for (const value of extensionValues(definition)) {
        const type = localType(value);
        if (definition.$type === 'bpmn:SignalEventDefinition' && type === 'In') continue;
        if (definition.$type === 'bpmn:MessageEventDefinition' && type === 'Field') continue;
        this.diagnostics.warning('camunda7.extension-ignored', `${value.$type} has no effect on ${definition.$type}; dropped`, id, true);
      }
    }
  }
}

/** The variable name of a `localRead` program source, or undefined for any other JUEL. */
export function localReadName(source: string): string | undefined {
  const m = /^\$\{execution\.getVariableLocal\(("(?:[^"\\]|\\.)*")\)\}$/.exec(source);
  return m ? (JSON.parse(m[1]) as string) : undefined;
}
