// Camunda 8 ingest: every `zeebe:*` extension element and attribute, and the FEEL `=` reading of base BPMN expressions,
// to C3 IR fragments. Each descriptor type is either mapped to an IR field or kept as inert extension data with a
// diagnostic (CAMUNDA8_COVERAGE lists which); nothing is dropped silently.

import type {
  DecisionBinding,
  FeelScript,
  FormReference,
  IoMapping,
  IoParameter,
  IrAdHoc,
  IrListener,
  JobBinding,
  LoopSpec,
  ResourceBinding,
  UserTaskBinding,
} from '@moabualruz/rice-flow-bpmn';
import type { FeelProgram, Json } from '@moabualruz/rice-flow-feel';
import { Diagnostics } from '../diagnostics.js';
import { ExpressionReader } from '../expression.js';
import type { FeelCompiler } from '../feel.js';
import type { ElementFragment, IngestResult } from '../fragment.js';
import { type ModdleElement, parseBpmn } from '../moddle.js';
import { body, bool, child, extensionValues, localType, many, prefixOf, str, toJson } from '../moddle-util.js';

export const ZEEBE_DEFAULT_RETRIES = 3;

/** Element types whose `zeebe:taskDefinition` makes them a job. */
const JOB_CAPABLE = new Set([
  'bpmn:ServiceTask',
  'bpmn:BusinessRuleTask',
  'bpmn:ScriptTask',
  'bpmn:SendTask',
  'bpmn:EndEvent',
  'bpmn:IntermediateThrowEvent',
  'bpmn:AdHocSubProcess',
]);

const EVENT_TYPES = ['bpmn:StartEvent', 'bpmn:IntermediateCatchEvent', 'bpmn:BoundaryEvent'];

// Where each zeebe extension element may appear; one elsewhere is an error and is not read. Types not listed may appear
// on any element.
const PLACEMENT: Readonly<Record<string, readonly string[]>> = {
  TaskDefinition: [...JOB_CAPABLE, 'bpmn:UserTask'],
  Script: ['bpmn:ScriptTask'],
  CalledDecision: ['bpmn:BusinessRuleTask'],
  UserTask: ['bpmn:UserTask'],
  AssignmentDefinition: ['bpmn:UserTask'],
  TaskSchedule: ['bpmn:UserTask'],
  PriorityDefinition: ['bpmn:UserTask'],
  TaskListeners: ['bpmn:UserTask'],
  FormDefinition: ['bpmn:UserTask', 'bpmn:StartEvent'],
  CalledElement: ['bpmn:CallActivity'],
  Subscription: ['bpmn:Message'],
  VersionTag: ['bpmn:Process'],
  UserTaskForm: ['bpmn:Process'],
  AdHoc: ['bpmn:AdHocSubProcess'],
  AgentDefinition: ['bpmn:AdHocSubProcess'],
  ConditionalFilter: EVENT_TYPES,
  LoopCharacteristics: [],
};

const EXECUTION_LISTENER_EVENTS: Readonly<Record<string, IrListener['event']>> = { start: 'start', end: 'end' };
// Camunda 8.6 to 8.7 used the short names; 8.8 and later the progressive forms. Both read to the IR events.
const TASK_LISTENER_EVENTS: Readonly<Record<string, IrListener['event']>> = {
  creating: 'creating',
  create: 'creating',
  assigning: 'assigning',
  assignment: 'assigning',
  assign: 'assigning',
  updating: 'updating',
  update: 'updating',
  completing: 'completing',
  complete: 'completing',
  canceling: 'canceling',
  cancel: 'canceling',
};

const MI_BEHAVIOR: Readonly<Record<string, 'all' | 'one' | 'complex' | 'none'>> = { All: 'all', One: 'one', Complex: 'complex', None: 'none' };

const TEMPLATE_ATTRS = ['modelerTemplate', 'modelerTemplateVersion', 'modelerTemplateIcon'] as const;

export interface Camunda8IngestOptions {
  readonly feel: FeelCompiler;
}

/** Throws when the XML cannot be read at all; recoverable problems are diagnostics. */
export async function ingestCamunda8(xml: string, options: Camunda8IngestOptions): Promise<IngestResult> {
  const parsed = await parseBpmn(xml, 'camunda8');
  const diagnostics = new Diagnostics();
  for (const warning of parsed.warnings) diagnostics.error('camunda8.xml-invalid', warning);
  const fragments = readCamunda8(parsed.elementsById, options.feel, diagnostics);
  return { dialect: 'camunda8', definitions: parsed.definitions, fragments, diagnostics: diagnostics.list };
}

export function readCamunda8(elementsById: Readonly<Record<string, ModdleElement>>, feel: FeelCompiler, diagnostics: Diagnostics): Map<string, ElementFragment> {
  const reader = new Camunda8Reader(new ExpressionReader(feel, diagnostics, 'camunda8'), diagnostics);
  const fragments = new Map<string, ElementFragment>();
  for (const [id, element] of Object.entries(elementsById)) {
    const fragment = reader.element(id, element);
    if (fragment) fragments.set(id, fragment);
  }
  return fragments;
}

class Camunda8Reader {
  constructor(
    private readonly expr: ExpressionReader,
    private readonly diagnostics: Diagnostics,
  ) {}

  element(id: string, element: ModdleElement): ElementFragment | undefined {
    const fragment: ElementFragment = { element: id, bpmnType: element.$type };
    const extensions: Record<string, Json> = {};
    const values = extensionValues(element);
    const byType = new Map<string, ModdleElement>();
    for (const value of values) {
      if (prefixOf(value) !== 'zeebe') {
        this.diagnostics.warning('camunda8.foreign-extension', `extension element ${value.$type} is not a Camunda 8 extension; dropped`, id, true);
        continue;
      }
      const allowed = PLACEMENT[localType(value)];
      if (allowed && !allowed.includes(element.$type)) {
        this.diagnostics.error('camunda8.extension-misplaced', `${value.$type} is not allowed on ${element.$type}; not read`, id);
        continue;
      }
      if (value.$type === 'zeebe:UserTaskForm') continue;
      if (byType.has(value.$type)) this.diagnostics.warning('camunda8.duplicate-extension', `${value.$type} appears more than once; the first wins`, id);
      else byType.set(value.$type, value);
    }
    const consumed = new Set<string>();
    const get = (local: string) => {
      consumed.add(`zeebe:${local}`);
      return byType.get(`zeebe:${local}`);
    };

    this.template(element, extensions);
    this.baseExpressions(id, element, fragment);

    const taskDefinition = get('TaskDefinition');
    const headers = this.headers(id, get('TaskHeaders'));
    if (taskDefinition && element.$type !== 'bpmn:UserTask') fragment.binding = this.job(id, taskDefinition, headers ?? {});

    const script = get('Script');
    if (script) fragment.binding = this.script(id, script);
    const calledDecision = get('CalledDecision');
    if (calledDecision) fragment.binding = this.decision(id, calledDecision);
    if ([taskDefinition, script, calledDecision].filter(Boolean).length > 1) {
      this.diagnostics.error('camunda8.ambiguous-implementation', 'only one of zeebe:taskDefinition, zeebe:script and zeebe:calledDecision may be set', id);
    }

    if (element.$type === 'bpmn:UserTask') {
      fragment.binding = this.userTask(id, get, headers ?? {});
      if (taskDefinition) {
        // Older Camunda 8 models give a job worker user task its own job type; the engine runs a user task either way.
        extensions.jobWorkerTaskDefinition = toJson(taskDefinition);
        this.diagnostics.warning('camunda8.user-task-job-type', 'a task definition on a user task is kept as extension data; the task runs as an engine user task', id, true);
      }
      if (!get('UserTask')) {
        extensions.userTaskImplementation = 'jobWorker';
        this.diagnostics.info(
          'camunda8.job-worker-user-task',
          'a user task without zeebe:userTask is a job worker user task; it runs as an engine user task and exports without the marker',
          id,
        );
      }
    } else {
      if (headers && !taskDefinition) this.diagnostics.warning('camunda8.headers-without-job', 'zeebe:taskHeaders without a task definition have no effect; kept', id, true);
      if (headers && !taskDefinition) extensions.taskHeaders = headers;
    }

    const io = get('IoMapping');
    if (io) fragment.io = this.io(id, io);

    const called = get('CalledElement');
    if (called) {
      const processId = str(called, 'processId') ?? str(called, 'processIdExpression');
      const element = this.expr.value(processId, id, 'zeebe:calledElement processId');
      if (!element) this.diagnostics.error('camunda8.called-element-missing', 'zeebe:calledElement needs a processId', id);
      else
        fragment.called = {
          element,
          binding: this.resourceBinding(id, called),
          propagate: { toChild: bool(called, 'propagateAllParentVariables') ?? true, toParent: bool(called, 'propagateAllChildVariables') ?? true },
        };
      const businessId = str(called, 'businessId');
      if (businessId !== undefined) extensions.businessId = businessId;
    }

    const loop = child(element, 'loopCharacteristics');
    if (loop?.$type === 'bpmn:MultiInstanceLoopCharacteristics') fragment.loop = this.multiInstance(id, loop);

    const subscription = get('Subscription');
    if (subscription) {
      // A correlation key is a FEEL expression; a static key reads as a FEEL string literal.
      const raw = str(subscription, 'correlationKey');
      const key =
        raw === undefined || raw.startsWith('=')
          ? this.expr.value(raw, id, 'zeebe:subscription correlationKey')
          : this.expr.compile(JSON.stringify(raw), id, 'zeebe:subscription correlationKey');
      if (key !== undefined) fragment.correlationKey = key;
      else this.diagnostics.info('camunda8.empty-extension', 'a zeebe:subscription without a correlation key has no effect and is not written back', id, true);
    }

    if (element.$type === 'bpmn:StartEvent') {
      const form = get('FormDefinition');
      if (form) {
        extensions.startForm = toJson(form);
        this.diagnostics.info('camunda8.start-form', 'a start event form is kept as extension data for the task list; it does not change execution', id);
      }
    }

    const listeners = [...this.listeners(id, get('ExecutionListeners'), 'execution'), ...this.listeners(id, get('TaskListeners'), 'task')];
    if (listeners.length) fragment.listeners = listeners;

    const filter = get('ConditionalFilter');
    if (filter) {
      const variables = splitList(str(filter, 'variableNames'));
      const events = splitList(str(filter, 'variableEvents'));
      fragment.conditionalFilter = { ...(variables ? { variables } : {}), ...(events ? { events } : {}) };
    }

    const versionTag = get('VersionTag');
    if (versionTag) extensions.versionTag = str(versionTag, 'value') ?? '';

    const properties = get('Properties');
    if (properties) extensions.properties = Object.fromEntries(many(properties, 'properties').map((p) => [str(p, 'name') ?? '', str(p, 'value') ?? '']));

    const forms = values.filter((v) => v.$type === 'zeebe:UserTaskForm');
    if (forms.length) extensions.userTaskForms = Object.fromEntries(forms.map((f) => [str(f, 'id') ?? '', str(f, 'body') ?? '']));

    const linked = get('LinkedResources');
    if (linked) {
      extensions.linkedResources = many(linked, 'values').map((r) => ({
        resourceId: str(r, 'resourceId') ?? '',
        resourceType: str(r, 'resourceType') ?? '',
        linkName: str(r, 'linkName') ?? '',
        bindingType: str(r, 'bindingType') ?? 'latest',
        ...(str(r, 'versionTag') !== undefined ? { versionTag: str(r, 'versionTag') as string } : {}),
      }));
      this.diagnostics.info('camunda8.linked-resources', 'zeebe:linkedResources are kept as extension data; the engine passes them to the job', id);
    }

    const jobPriority = get('JobPriorityDefinition');
    if (jobPriority) {
      extensions.jobPriority = str(jobPriority, 'priority') ?? '';
      this.diagnostics.warning('camunda8.job-priority', 'zeebe:jobPriorityDefinition is kept but job activation ignores priority', id, true);
    }

    if (element.$type === 'bpmn:AdHocSubProcess') fragment.adHoc = this.adHoc(id, element, get('AdHoc'), extensions);
    const agent = get('AgentDefinition');
    if (agent) {
      extensions.agentDefinition = toJson(agent);
      this.diagnostics.warning('camunda8.agent-definition', 'zeebe:agentDefinition is kept as extension data; agent orchestration is not executed', id, true);
    }

    const retryCounter = str(element, 'zeebe:retryCounter');
    if (retryCounter !== undefined) {
      extensions.retryCounter = retryCounter;
      this.diagnostics.info('camunda8.retry-counter', 'zeebe:retryCounter is kept as extension data', id, true);
    }

    for (const type of byType.keys()) {
      if (!consumed.has(type)) this.diagnostics.warning('camunda8.extension-ignored', `${type} has no effect on ${element.$type}; dropped`, id, true);
    }
    if (Object.keys(extensions).length) fragment.extensions = extensions;
    return isEmpty(fragment) ? undefined : fragment;
  }

  private adHoc(id: string, element: ModdleElement, zeebe: ModdleElement | undefined, extensions: Record<string, Json>): IrAdHoc {
    const ordering = str(element, 'ordering') === 'Sequential' ? 'sequential' : 'parallel';
    const spec: { -readonly [K in keyof IrAdHoc]: IrAdHoc[K] } = { ordering, cancelRemainingInstances: bool(element, 'cancelRemainingInstances') ?? true };
    const completion = this.expr.feelOnly(body(child(element, 'completionCondition')), id, 'completionCondition');
    if (completion) spec.completionCondition = completion;
    const active = this.expr.feelOnly(str(zeebe, 'activeElementsCollection'), id, 'zeebe:adHoc activeElementsCollection');
    if (active) spec.activeElements = active;
    const outputCollection = str(zeebe, 'outputCollection');
    const outputElement = str(zeebe, 'outputElement');
    if (outputCollection !== undefined || outputElement !== undefined) {
      extensions.adHocOutput = { ...(outputCollection !== undefined ? { outputCollection } : {}), ...(outputElement !== undefined ? { outputElement } : {}) };
      this.diagnostics.warning('camunda8.ad-hoc-output', 'the zeebe:adHoc output collection is kept as extension data; the IR does not collect ad hoc results', id, true);
    }
    return spec;
  }

  private template(element: ModdleElement, extensions: Record<string, Json>): void {
    const modeler: Record<string, Json> = {};
    for (const name of TEMPLATE_ATTRS) {
      const value = element.get(`zeebe:${name}`);
      if (value !== undefined && value !== null) modeler[name] = value as Json;
    }
    if (Object.keys(modeler).length) extensions.modeler = modeler;
  }

  private baseExpressions(id: string, element: ModdleElement, fragment: ElementFragment): void {
    const expressions: NonNullable<ElementFragment['expressions']> = {};
    const set = (site: keyof typeof expressions, value: ReturnType<ExpressionReader['value']>) => {
      if (value !== undefined) expressions[site] = value;
    };
    switch (element.$type) {
      case 'bpmn:SequenceFlow':
        set('condition', this.expr.feelOnly(body(child(element, 'conditionExpression')), id, 'condition'));
        break;
      case 'bpmn:ComplexGateway':
        set('activationCondition', this.expr.feelOnly(body(child(element, 'activationCondition')), id, 'activationCondition'));
        break;
      case 'bpmn:Message':
      case 'bpmn:Signal':
        if (str(element, 'name')?.startsWith('=')) set('name', this.expr.value(str(element, 'name'), id, 'name'));
        break;
      case 'bpmn:Error':
        if (str(element, 'errorCode')?.startsWith('=')) set('errorCode', this.expr.value(str(element, 'errorCode'), id, 'errorCode'));
        break;
      case 'bpmn:Escalation':
        if (str(element, 'escalationCode')?.startsWith('=')) set('escalationCode', this.expr.value(str(element, 'escalationCode'), id, 'escalationCode'));
        break;
    }
    for (const definition of many(element, 'eventDefinitions')) {
      if (definition.$type === 'bpmn:TimerEventDefinition') {
        for (const site of ['timeDate', 'timeDuration', 'timeCycle'] as const) {
          const value = this.expr.value(body(child(definition, site))?.trim(), id, site);
          set(site, typeof value === 'string' ? this.isoCase(id, site, value) : value);
        }
      } else if (definition.$type === 'bpmn:ConditionalEventDefinition') {
        set('condition', this.expr.feelOnly(body(child(definition, 'condition')), id, 'condition'));
      }
    }
    if (Object.keys(expressions).length) fragment.expressions = expressions;
  }

  // Camunda parses ISO 8601 durations case insensitively (`PT30s`); ISO 8601 and the IR use upper case designators.
  private isoCase(id: string, site: string, value: string): string {
    if (site === 'timeDate' || value.includes('@')) return value;
    const upper = value.toUpperCase();
    if (upper !== value) this.diagnostics.info('camunda8.timer-case', `${site} ${value} is read as ${upper}`, id);
    return upper;
  }

  private retries(id: string, raw: string | undefined, field: string): number | FeelProgram {
    if (raw === undefined || raw === '') return ZEEBE_DEFAULT_RETRIES;
    if (raw.startsWith('=')) return this.expr.compile(raw.slice(1).trim(), id, field) ?? ZEEBE_DEFAULT_RETRIES;
    if (/^\d+$/.test(raw)) return Number(raw);
    this.diagnostics.error('camunda8.retries-invalid', `${field} must be a non negative integer or a FEEL expression: ${raw}`, id);
    return ZEEBE_DEFAULT_RETRIES;
  }

  private job(id: string, definition: ModdleElement, headers: Record<string, string>, field = 'zeebe:taskDefinition'): JobBinding {
    const type = this.expr.value(str(definition, 'type'), id, `${field} type`);
    if (type === undefined || type === '') this.diagnostics.error('camunda8.job-type-missing', `${field} needs a type`, id);
    return { kind: 'job', mode: 'job', type: type ?? '', retries: this.retries(id, str(definition, 'retries'), `${field} retries`), headers };
  }

  private headers(id: string, taskHeaders: ModdleElement | undefined): Record<string, string> | undefined {
    if (!taskHeaders) return undefined;
    if (!many(taskHeaders, 'values').length) this.diagnostics.info('camunda8.empty-extension', 'an empty zeebe:taskHeaders has no effect and is not written back', id, true);
    const out: Record<string, string> = {};
    for (const header of many(taskHeaders, 'values')) {
      const key = str(header, 'key');
      if (!key) {
        this.diagnostics.error('camunda8.header-key-missing', 'a zeebe:header needs a key', id);
        continue;
      }
      if (key in out) this.diagnostics.warning('camunda8.header-duplicate', `header ${key} appears more than once; the last wins`, id);
      out[key] = str(header, 'value') ?? '';
    }
    return out;
  }

  private script(id: string, script: ModdleElement): FeelScript | undefined {
    const expression = this.expr.feelOnly(str(script, 'expression'), id, 'zeebe:script expression');
    const resultVariable = str(script, 'resultVariable');
    if (!resultVariable) this.diagnostics.error('camunda8.script-result-missing', 'zeebe:script needs a resultVariable', id);
    if (!expression) {
      this.diagnostics.error('camunda8.script-expression-missing', 'zeebe:script needs a FEEL expression', id);
      return undefined;
    }
    return { kind: 'feelScript', expression, resultVariable: resultVariable ?? '' };
  }

  private decision(id: string, called: ModdleElement): DecisionBinding | undefined {
    const decisionId = this.expr.value(str(called, 'decisionId'), id, 'zeebe:calledDecision decisionId');
    const resultVariable = str(called, 'resultVariable');
    if (!decisionId) this.diagnostics.error('camunda8.decision-id-missing', 'zeebe:calledDecision needs a decisionId', id);
    if (!resultVariable) this.diagnostics.error('camunda8.decision-result-missing', 'zeebe:calledDecision needs a resultVariable', id);
    if (!decisionId) return undefined;
    return { kind: 'decision', decisionId, resultVariable: resultVariable ?? '', binding: this.resourceBinding(id, called) };
  }

  private resourceBinding(id: string, element: ModdleElement): ResourceBinding {
    const type = str(element, 'bindingType') ?? 'latest';
    if (type === 'latest' || type === 'deployment') return { mode: type };
    if (type === 'versionTag') {
      const versionTag = str(element, 'versionTag');
      if (!versionTag) this.diagnostics.error('camunda8.version-tag-missing', `${element.$type} binding versionTag needs a versionTag`, id);
      return { mode: 'versionTag', versionTag: versionTag ?? '' };
    }
    this.diagnostics.error('camunda8.binding-type-invalid', `${element.$type} bindingType ${type} is not latest, deployment or versionTag`, id);
    return { mode: 'latest' };
  }

  private userTask(id: string, get: (local: string) => ModdleElement | undefined, headers: Record<string, string>): UserTaskBinding {
    const binding: { -readonly [K in keyof UserTaskBinding]: UserTaskBinding[K] } = { kind: 'userTask', headers };
    const form = get('FormDefinition');
    if (form) {
      const reference = this.form(id, form);
      if (reference) binding.form = reference;
    }
    const assignment = get('AssignmentDefinition');
    if (assignment) {
      for (const field of ['assignee', 'candidateGroups', 'candidateUsers'] as const) {
        const value = this.expr.value(str(assignment, field), id, `zeebe:assignmentDefinition ${field}`);
        if (value !== undefined) binding[field] = value;
      }
    }
    const schedule = get('TaskSchedule');
    if (schedule) {
      for (const field of ['dueDate', 'followUpDate'] as const) {
        const value = this.expr.value(str(schedule, field), id, `zeebe:taskSchedule ${field}`);
        if (value !== undefined) binding[field] = value;
      }
    }
    const priority = get('PriorityDefinition');
    if (priority) {
      const value = this.expr.value(str(priority, 'priority'), id, 'zeebe:priorityDefinition priority');
      if (value !== undefined) binding.priority = value;
    }
    return binding;
  }

  private form(id: string, form: ModdleElement): FormReference | undefined {
    const candidates = (['formId', 'formKey', 'externalReference'] as const).filter((k) => str(form, k) !== undefined);
    if (candidates.length !== 1) {
      this.diagnostics.error('camunda8.form-ambiguous', 'zeebe:formDefinition needs exactly one of formId, formKey and externalReference', id);
      if (!candidates.length) return undefined;
    }
    const kind = candidates[0];
    const value = this.expr.value(str(form, kind), id, `zeebe:formDefinition ${kind}`);
    if (value === undefined) return undefined;
    return kind === 'formId' ? { kind, value, binding: this.resourceBinding(id, form) } : { kind, value };
  }

  private io(id: string, mapping: ModdleElement): IoMapping {
    const read = (list: ModdleElement[], direction: string): IoParameter[] =>
      list.flatMap((parameter) => {
        const target = str(parameter, 'target');
        if (!target) {
          this.diagnostics.error('camunda8.io-target-missing', `a zeebe:${direction} needs a target`, id);
          return [];
        }
        if (['modelerConfigurationTemplate', 'modelerConfigurationName'].some((name) => parameter.get(`zeebe:${name}`) !== undefined))
          this.diagnostics.info('camunda8.modeler-configuration', `modeler configuration metadata on ${direction} ${target} is not kept`, id, true);
        const raw = str(parameter, 'source');
        const source = raw === undefined || raw === '' ? undefined : this.expr.value(raw, id, `zeebe:${direction} ${target}`);
        return [source === undefined ? { target } : { target, source }];
      });
    return { inputs: read(many(mapping, 'inputParameters'), 'input'), outputs: read(many(mapping, 'outputParameters'), 'output') };
  }

  private multiInstance(id: string, loop: ModdleElement): LoopSpec {
    const zeebe = extensionValues(loop).find((v) => v.$type === 'zeebe:LoopCharacteristics');
    for (const other of extensionValues(loop)) {
      if (other !== zeebe) this.diagnostics.warning('camunda8.extension-ignored', `${other.$type} has no effect on multi-instance loop characteristics; dropped`, id, true);
    }
    const spec: { -readonly [K in keyof Extract<LoopSpec, { kind: 'multiInstance' }>]: Extract<LoopSpec, { kind: 'multiInstance' }>[K] } = {
      kind: 'multiInstance',
      sequential: bool(loop, 'isSequential') ?? false,
      body: `${id}#body`,
      behavior: MI_BEHAVIOR[str(loop, 'behavior') ?? 'All'] ?? 'all',
    };
    const cardinality = this.expr.feelOnly(body(child(loop, 'loopCardinality')), id, 'loopCardinality');
    if (cardinality) spec.cardinality = cardinality;
    const completion = this.expr.feelOnly(body(child(loop, 'completionCondition')), id, 'completionCondition');
    if (completion) spec.completionCondition = completion;
    if (zeebe) {
      const input = this.expr.feelOnly(str(zeebe, 'inputCollection'), id, 'zeebe:loopCharacteristics inputCollection');
      if (input) spec.inputCollection = input;
      const inputElement = str(zeebe, 'inputElement');
      if (inputElement) spec.inputElement = inputElement;
      const outputCollection = str(zeebe, 'outputCollection');
      if (outputCollection) spec.outputCollection = outputCollection;
      const outputElement = this.expr.feelOnly(str(zeebe, 'outputElement'), id, 'zeebe:loopCharacteristics outputElement');
      if (outputElement) spec.outputElement = outputElement;
      if (outputCollection && !outputElement) this.diagnostics.error('camunda8.output-element-missing', 'outputCollection needs an outputElement', id);
    } else if (!cardinality) {
      this.diagnostics.error('camunda8.multi-instance-input-missing', 'a multi-instance activity needs zeebe:loopCharacteristics inputCollection or a loop cardinality', id);
    }
    return spec;
  }

  private listeners(id: string, holder: ModdleElement | undefined, kind: 'execution' | 'task'): IrListener[] {
    if (!holder) return [];
    const table = kind === 'execution' ? EXECUTION_LISTENER_EVENTS : TASK_LISTENER_EVENTS;
    return many(holder, 'listeners').flatMap((listener) => {
      const raw = str(listener, 'eventType') ?? (kind === 'execution' ? 'start' : 'creating');
      const event = table[raw];
      if (!event) {
        this.diagnostics.error('camunda8.listener-event-invalid', `${kind} listener event type ${raw} is not supported`, id);
        return [];
      }
      const headers = this.headers(id, child(listener, 'headers')) ?? {};
      return [{ event, job: this.job(id, listener, headers, `zeebe:${kind}Listener`) }];
    });
  }
}

function splitList(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const list = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length ? list : undefined;
}

function isEmpty(fragment: ElementFragment): boolean {
  return Object.keys(fragment).every((key) => key === 'element' || key === 'bpmnType');
}
