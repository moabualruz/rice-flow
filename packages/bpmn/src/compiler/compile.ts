// The BPMN compiler: a parsed bpmn-moddle `bpmn:Definitions` tree to one sealed `rice-flow.bpmn-ir/1` per process.
// Portable: it reads the already-parsed tree structurally and never imports bpmn-moddle (parsing is deploy-time work in
// rice-flow-interchange). It is strict: an expression the engine cannot execute, a construct the IR cannot represent or a
// reference that does not resolve is an error with a stable code (codes.ts), and a process with any error yields no IR.
// Expressions keep their language (FEEL, XPath, JUEL; ADR 0001 ruling 2026-12-01) through injected compilers.
// Nothing is dropped silently: every element type is either compiled, knowingly ignored (diagram-only artifacts) or
// reported. Camunda extension elements are not read here; the camunda package converts them.

import type { EvaluatorIdentity, FeelCompiler, FeelDiagnostics, FeelProgram } from '../feel-contract.js';
import { sealIr } from '../hash.js';
import type {
  BpmnIr,
  IoMapping,
  IoParameter,
  IrCollaboration,
  IrDataObject,
  IrDataStore,
  IrDiagnostic,
  IrElement,
  IrError,
  IrEscalation,
  IrEventDefinition,
  IrEventKind,
  IrFlow,
  IrJuelProgram,
  IrMessage,
  IrProgram,
  IrScope,
  IrScopeKind,
  IrSignal,
  IrSingleEventDefinition,
  IrTaskType,
  IrTimer,
  IrXPathProgram,
  JobBinding,
  JuelExpectedType,
  LoopSpec,
  UserTaskBinding,
} from '../ir.js';
import { BPMN_IR_SCHEMA } from '../ir.js';
import { validateIr } from '../validate.js';
import { BPMN_COMPILE_CODES as C } from './codes.js';

/** A node of a parsed bpmn-moddle tree, read structurally. */
export interface ModdleNode {
  readonly $type: string;
  readonly id?: string;
  readonly [key: string]: unknown;
}

/** Compiles XPath (rice-flow-xpath provides one); injected so this package imports no evaluator. */
export interface XPathCompiler {
  readonly identity: EvaluatorIdentity;
  /** `result`: `boolean` for conditions (the effective boolean value, as the BPMN XPath binding reads them), else `value`. */
  compile(source: string, namespaces: Readonly<Record<string, string>>, result: 'boolean' | 'value'): IrXPathProgram | FeelDiagnostics;
}

/** Compiles JUEL (rice-flow-juel provides one). */
export interface JuelCompiler {
  readonly identity: EvaluatorIdentity;
  /** `expectedType` coerces the result as Camunda 7 does: `boolean` for conditions, `string` for names and timers. */
  compile(source: string, options?: { readonly expectedType?: JuelExpectedType }): IrJuelProgram | FeelDiagnostics;
}

/** What an expression site expects: a condition, a string (names, timer values) or any value. */
type ExpectedResult = 'boolean' | 'string' | 'value';

export interface CompileOptions {
  readonly feel: FeelCompiler;
  /** Compilers of the other expression languages; an expression in a language with no compiler is an error. */
  readonly languages?: { readonly xpath?: XPathCompiler; readonly juel?: JuelCompiler };
  /**
   * What an expression that compiles in no supported language becomes: an unevaluable program that raises an incident
   * when evaluated, with a warning (default, ADR 0001 ruling 2026-12-01), or a compile error.
   */
  readonly onInvalidExpression?: 'unevaluable' | 'error';
  /** Apply the plan C5 default bindings to plain service, business rule and user tasks (default true). */
  readonly defaultTaskBindings?: boolean;
  /** SHA-256 of the resource bytes the tree was parsed from. */
  readonly resourceSha256: string;
  readonly format?: 'bpmn' | 'camunda7' | 'camunda8';
  /**
   * The language of an expression that declares none and sits in definitions that declare none. Defaults to the BPMN
   * 2.0.2 default, XPath; a Camunda 8 producer passes FEEL.
   */
  readonly defaultExpressionLanguage?: string;
}

export interface ProcessCompileResult {
  readonly bpmnProcessId: string;
  /** The process's `isExecutable` attribute; undefined when absent. Deployment filters on it, the IR does not carry it. */
  readonly isExecutable: boolean | undefined;
  /** Present only when `diagnostics` holds no error; warnings are reported beside it. */
  readonly ir?: BpmnIr;
  readonly diagnostics: readonly IrDiagnostic[];
}

export const XPATH_LANGUAGE = 'http://www.w3.org/1999/XPath';
/** The FEEL language URI of DMN 1.3 and later; any URI or name containing `FEEL` is accepted as FEEL. */
export const FEEL_LANGUAGE = 'https://www.omg.org/spec/DMN/20191111/FEEL/';
export const isFeelLanguage = (language: string) => /feel/i.test(language);
export const isXPathLanguage = (language: string) => /xpath/i.test(language);
export const isJuelLanguage = (language: string) => /juel|jsp|unified.?el|\bel\b/i.test(language);
/** DMN MODEL namespaces (DMN 1.1 to 1.5): the body is a DMN boxed expression in XML. */
export const isDmnModelLanguage = (language: string) => /omg\.org\/spec\/DMN\/\d+\/MODEL/i.test(language);

// ---- Structural access ----------------------------------------------------------------------------

const isNode = (value: unknown): value is ModdleNode => typeof value === 'object' && value !== null && typeof (value as { $type?: unknown }).$type === 'string';
const nodes = (owner: ModdleNode, key: string): ModdleNode[] => {
  const value = owner[key];
  return Array.isArray(value) ? value.filter(isNode) : [];
};
const node = (owner: ModdleNode, key: string): ModdleNode | undefined => (isNode(owner[key]) ? (owner[key] as ModdleNode) : undefined);
const text = (owner: ModdleNode, key: string): string | undefined => (typeof owner[key] === 'string' ? (owner[key] as string) : undefined);
const flag = (owner: ModdleNode, key: string): boolean | undefined => (typeof owner[key] === 'boolean' ? (owner[key] as boolean) : undefined);
const ownText = (owner: ModdleNode, key: string): string | undefined => (Object.hasOwn(owner, key) ? text(owner, key) : undefined);
const nameOf = (owner: ModdleNode): string | undefined => {
  const name = text(owner, 'name');
  return name !== undefined && name !== '' ? name : undefined;
};
const byId = <T extends { id: string }>(rows: Iterable<T>): T[] => [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
const sortIds = (ids: Iterable<string>) => [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

const EVENT_KINDS: Readonly<Record<string, IrEventKind>> = {
  'bpmn:StartEvent': 'startEvent',
  'bpmn:EndEvent': 'endEvent',
  'bpmn:IntermediateCatchEvent': 'intermediateCatch',
  'bpmn:IntermediateThrowEvent': 'intermediateThrow',
  'bpmn:BoundaryEvent': 'boundaryEvent',
};
const TASK_TYPES: Readonly<Record<string, IrTaskType>> = {
  'bpmn:Task': 'none',
  'bpmn:ServiceTask': 'service',
  'bpmn:SendTask': 'send',
  'bpmn:ReceiveTask': 'receive',
  'bpmn:UserTask': 'user',
  'bpmn:ManualTask': 'manual',
  'bpmn:ScriptTask': 'script',
  'bpmn:BusinessRuleTask': 'businessRule',
};
const GATEWAYS = {
  'bpmn:ExclusiveGateway': 'exclusive',
  'bpmn:ParallelGateway': 'parallel',
  'bpmn:InclusiveGateway': 'inclusive',
  'bpmn:ComplexGateway': 'complex',
  'bpmn:EventBasedGateway': 'eventBased',
} as const;
const SUBPROCESSES = new Set(['bpmn:SubProcess', 'bpmn:Transaction', 'bpmn:AdHocSubProcess']);
/** Flow elements that carry no execution semantics of their own: references resolved where they are used. */
const IGNORED_FLOW_ELEMENTS = new Set(['bpmn:DataObjectReference', 'bpmn:DataStoreReference']);

// ISO 8601 literal shapes accepted as static timer values (date-time, duration, repeating interval).
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}|@[A-Za-z_/+-]+)?$/;
const ISO_DURATION = /^-?P(?!$)(\d+Y)?(\d+M)?(\d+W)?(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+(\.\d+)?S)?)?$/;
const ISO_CYCLE = /^R\d*\/[^/\s]+(\/[^/\s]+)?$/;
// A cron cycle as Camunda 7 (Quartz) and Camunda 8 (Spring) write timeCycle: five to seven whitespace-separated fields of
// numbers, month and day names, `*`, `?`, ranges, steps, lists and the Quartz `L`, `W`, `LW` and `#` forms.
const CRON_NAME = '(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC|SUN|MON|TUE|WED|THU|FRI|SAT)';
const CRON_VALUE = `(?:\\d+|${CRON_NAME})`;
const CRON_ITEM = `(?:\\*|\\?|LW|L(?:-\\d+)?|\\d+[LW]|${CRON_VALUE}L|\\d+#\\d|${CRON_VALUE}(?:-${CRON_VALUE})?)(?:/\\d+)?`;
const CRON_FIELD = `${CRON_ITEM}(?:,${CRON_ITEM})*`;
const CRON = new RegExp(`^${CRON_FIELD}(?:\\s+${CRON_FIELD}){4,6}$`, 'i');
export const isCronCycle = (value: string): boolean => CRON.test(value.trim());

// ---- Entry -------------------------------------------------------------------------------------

/** Compiles every process of a parsed `bpmn:Definitions` tree. Results are in document order of the processes. */
export function compileBpmn(definitions: ModdleNode, options: CompileOptions): ProcessCompileResult[] {
  if (definitions.$type !== 'bpmn:Definitions') {
    return [{ bpmnProcessId: '', isExecutable: undefined, diagnostics: [diag(C.elementUnsupported, `expected bpmn:Definitions, got ${definitions.$type}`)] }];
  }
  const roots = nodes(definitions, 'rootElements');
  const collaborations = roots.filter((root) => root.$type === 'bpmn:Collaboration');
  const declared = ownText(definitions, 'expressionLanguage') ?? options.defaultExpressionLanguage;
  const language = { uri: declared ?? XPATH_LANGUAGE, declared: declared !== undefined, namespaces: namespacesOf(definitions, {}) };
  return roots.filter((root) => root.$type === 'bpmn:Process').map((processNode) => new ProcessCompiler(processNode, collaborations, language, options).compile());
}

/** The `xmlns` declarations an element carries (bpmn-moddle keeps them in `$attrs`), over the inherited ones. */
function namespacesOf(element: ModdleNode, inherited: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = { ...inherited };
  const attributes = element.$attrs;
  if (typeof attributes === 'object' && attributes !== null) {
    for (const [name, value] of Object.entries(attributes as Record<string, unknown>)) {
      if (typeof value !== 'string') continue;
      if (name === 'xmlns') out[''] = value;
      else if (name.startsWith('xmlns:')) out[name.slice(6)] = value;
    }
  }
  return out;
}

const ENTITIES: Readonly<Record<string, string>> = { lt: '<', gt: '>', amp: '&', apos: "'", quot: '"' };
const decodeXmlText = (value: string) =>
  value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|amp|apos|quot);/g, (_match, ref: string) =>
    ref.startsWith('#x') ? String.fromCodePoint(Number.parseInt(ref.slice(2), 16)) : ref.startsWith('#') ? String.fromCodePoint(Number(ref.slice(1))) : ENTITIES[ref],
  );
const LITERAL_EXPRESSION = /^<(?:[\w.-]+:)?literalExpression\b([^>]*)>\s*<(?:[\w.-]+:)?text>([\s\S]*?)<\/(?:[\w.-]+:)?text>\s*<\/(?:[\w.-]+:)?literalExpression>$/;

/** Unwraps a DMN MODEL `literalExpression` body to its text and language (FEEL by default); undefined for any other boxed kind. */
export function unwrapDmnLiteralExpression(body: string): { text: string; language: string } | undefined {
  const match = LITERAL_EXPRESSION.exec(body.trim());
  if (!match) return undefined;
  const language = /\bexpressionLanguage\s*=\s*(["'])(.*?)\1/.exec(match[1])?.[2];
  return { text: decodeXmlText(match[2]).trim(), language: language ?? FEEL_LANGUAGE };
}

function diag(entry: { readonly code: string; readonly class?: string }, message: string, element?: string): IrDiagnostic {
  const severity = entry.class === 'warning' ? 'warning' : 'error';
  return element === undefined ? { code: entry.code, severity, message } : { code: entry.code, severity, message, element };
}

interface LanguageContext {
  readonly uri: string;
  /** False when the language is the BPMN default because neither the definitions nor the producer declared one. */
  readonly declared: boolean;
  readonly namespaces: Readonly<Record<string, string>>;
}

// ---- Per process -------------------------------------------------------------------------------

class ProcessCompiler {
  private readonly diagnostics: IrDiagnostic[] = [];
  private readonly elements: IrElement[] = [];
  private readonly flows: IrFlow[] = [];
  private readonly scopes: IrScope[] = [];
  private readonly messages = new Map<string, IrMessage>();
  private readonly signals = new Map<string, IrSignal>();
  private readonly errors = new Map<string, IrError>();
  private readonly escalations = new Map<string, IrEscalation>();
  private readonly dataObjects: IrDataObject[] = [];
  private readonly dataStores = new Map<string, IrDataStore>();
  /** Flow element id to the IR scope id it was compiled into. */
  private readonly scopeOf = new Map<string, string>();
  private readonly defaults = new Set<string>();
  private readonly compensationHandlers = new Map<string, string>();
  private readonly links: { throwId: string; scope: string; name: string; target?: string }[] = [];
  private readonly linkCatches: { id: string; scope: string; name: string }[] = [];

  constructor(
    private readonly processNode: ModdleNode,
    private readonly collaborations: readonly ModdleNode[],
    private readonly language: LanguageContext,
    private readonly options: CompileOptions,
  ) {}

  private readonly usedLanguages = new Set<'xpath' | 'juel'>();

  private error(entry: { readonly code: string; readonly class?: string }, message: string, element?: string) {
    this.diagnostics.push(diag(entry, message, element));
  }

  private get errorCount(): number {
    return this.diagnostics.filter((entry) => entry.severity === 'error').length;
  }

  compile(): ProcessCompileResult {
    const bpmnProcessId = this.processNode.id ?? '';
    const isExecutable = flag(this.processNode, 'isExecutable');
    this.collectCompensationAssociations(this.processNode);
    this.compileContainer(this.processNode, bpmnProcessId, 'process', undefined, undefined);
    this.resolveLinks();
    const collaboration = this.collaboration(bpmnProcessId);
    if (this.errorCount > 0) return { bpmnProcessId, isExecutable, diagnostics: this.diagnostics };
    const xpath = this.usedLanguages.has('xpath') ? this.options.languages?.xpath?.identity : undefined;
    const juel = this.usedLanguages.has('juel') ? this.options.languages?.juel?.identity : undefined;

    const name = nameOf(this.processNode);
    const ir = sealIr({
      schema: BPMN_IR_SCHEMA,
      bpmnProcessId,
      ...(name === undefined ? {} : { name }),
      feel: this.options.feel.identity,
      ...(xpath === undefined && juel === undefined ? {} : { evaluators: { ...(xpath === undefined ? {} : { xpath }), ...(juel === undefined ? {} : { juel }) } }),
      elements: byId(this.elements),
      flows: byId(this.flows.map((flow) => (this.defaults.has(flow.id) ? { ...flow, isDefault: true } : flow))),
      scopes: byId(this.scopes),
      messages: byId(this.messages.values()),
      signals: byId(this.signals.values()),
      errors: byId(this.errors.values()),
      escalations: byId(this.escalations.values()),
      dataObjects: byId(this.dataObjects),
      dataStores: byId(this.dataStores.values()),
      ...(collaboration === undefined ? {} : { collaboration }),
      source: { format: this.options.format ?? 'bpmn', resourceSha256: this.options.resourceSha256 },
    });
    const invalid = validateIr(ir);
    if (invalid.length > 0) {
      return { bpmnProcessId, isExecutable, diagnostics: invalid.map((entry) => diag(C.irInvalid, `${entry.code}: ${entry.message}`, entry.element)) };
    }
    return { bpmnProcessId, isExecutable, ir, diagnostics: this.diagnostics };
  }

  // ---- Containers and scopes --------------------------------------------------------------------

  private compileContainer(container: ModdleNode, scopeId: string, kind: IrScopeKind, parent: string | undefined, owner: string | undefined) {
    const flowElements = nodes(container, 'flowElements');
    const members: string[] = [];
    const starts: string[] = [];
    for (const element of flowElements) if (element.id !== undefined && element.$type !== 'bpmn:SequenceFlow') this.scopeOf.set(element.id, scopeId);
    for (const element of flowElements) {
      if (element.$type === 'bpmn:SequenceFlow' || IGNORED_FLOW_ELEMENTS.has(element.$type)) continue;
      if (element.$type === 'bpmn:DataObject') {
        if (element.id !== undefined)
          this.dataObjects.push({ id: element.id, scope: scopeId, variable: nameOf(element) ?? element.id, isCollection: flag(element, 'isCollection') ?? false });
        continue;
      }
      const compiled = this.compileFlowNode(element, scopeId);
      if (compiled === undefined) continue;
      members.push(compiled.id);
      if (compiled.kind === 'startEvent') starts.push(compiled.id);
    }
    for (const reference of flowElements.filter((element) => element.$type === 'bpmn:DataStoreReference')) {
      const store = node(reference, 'dataStoreRef');
      if (store?.id !== undefined) {
        const storeName = nameOf(store);
        const capacity = typeof store.capacity === 'number' ? store.capacity : undefined;
        this.dataStores.set(store.id, {
          id: store.id,
          ...(storeName === undefined ? {} : { name: storeName }),
          ...(capacity === undefined ? {} : { capacity }),
          isUnlimited: flag(store, 'isUnlimited') ?? true,
        });
      }
    }
    for (const flow of flowElements.filter((element) => element.$type === 'bpmn:SequenceFlow')) this.compileFlow(flow, scopeId);
    this.scopes.push({
      id: scopeId,
      kind,
      ...(parent === undefined ? {} : { parent }),
      ...(owner === undefined ? {} : { owner }),
      elements: sortIds(members),
      startEvents: sortIds(starts),
    });
  }

  private compileFlow(flow: ModdleNode, scopeId: string) {
    const id = flow.id ?? '';
    const source = node(flow, 'sourceRef')?.id;
    const target = node(flow, 'targetRef')?.id;
    if (source === undefined || target === undefined) {
      this.error(C.referenceUnresolved, 'sequence flow source or target does not resolve', id);
      return;
    }
    if (this.scopeOf.get(source) !== scopeId || this.scopeOf.get(target) !== scopeId) {
      this.error(C.flowCrossScope, 'sequence flow connects elements outside its scope', id);
      return;
    }
    const conditionNode = node(flow, 'conditionExpression');
    const condition = conditionNode === undefined ? undefined : this.expression(conditionNode, id, 'boolean');
    const name = nameOf(flow);
    this.flows.push({ id, scope: scopeId, source, target, isDefault: false, ...(condition === undefined ? {} : { condition }), ...(name === undefined ? {} : { name }) });
  }

  // ---- Flow nodes ---------------------------------------------------------------------------------

  private compileFlowNode(element: ModdleNode, scope: string): IrElement | undefined {
    const id = element.id ?? '';
    const name = nameOf(element);
    const base = { id, scope, ...(name === undefined ? {} : { name }) };
    const defaultFlow = node(element, 'default')?.id;
    if (defaultFlow !== undefined) this.defaults.add(defaultFlow);

    const eventKind = EVENT_KINDS[element.$type];
    if (eventKind !== undefined) return this.push(this.compileEvent(element, eventKind, base));

    const taskType = TASK_TYPES[element.$type];
    if (taskType !== undefined) {
      const message = taskType === 'send' || taskType === 'receive' ? this.message(node(element, 'messageRef')) : undefined;
      const binding = taskType === 'script' ? this.scriptBinding(element) : this.defaultBinding(taskType, id, message !== undefined);
      const instantiate = taskType === 'receive' && flag(element, 'instantiate') === true;
      return this.push({
        kind: 'task',
        ...base,
        taskType,
        ...(binding === undefined ? {} : { binding }),
        io: this.io(element),
        ...this.activityExtras(element, scope),
        ...(message === undefined ? {} : { message }),
        ...(instantiate ? { instantiate: true as const } : {}),
      });
    }

    const gatewayType = GATEWAYS[element.$type as keyof typeof GATEWAYS];
    if (gatewayType !== undefined) {
      const activationNode = node(element, 'activationCondition');
      const activation = activationNode === undefined ? undefined : this.expression(activationNode, id, 'boolean');
      const instantiate = gatewayType === 'eventBased' ? flag(element, 'instantiate') : undefined;
      const eventGatewayType = gatewayType === 'eventBased' && instantiate === true ? (text(element, 'eventGatewayType') === 'Parallel' ? 'parallel' : 'exclusive') : undefined;
      return this.push({
        kind: 'gateway',
        ...base,
        gatewayType,
        ...(activation === undefined ? {} : { activation }),
        ...(instantiate === true ? { instantiate } : {}),
        ...(eventGatewayType === undefined ? {} : { eventGatewayType }),
        ...(defaultFlow === undefined ? {} : { default: defaultFlow }),
      });
    }

    if (SUBPROCESSES.has(element.$type)) {
      const triggeredByEvent = flag(element, 'triggeredByEvent') ?? false;
      const transaction = element.$type === 'bpmn:Transaction';
      const adHoc = element.$type === 'bpmn:AdHocSubProcess' ? this.adHoc(element) : undefined;
      const extras = this.activityExtras(element, scope);
      const kind: IrScopeKind = triggeredByEvent ? 'eventSubProcess' : transaction ? 'transaction' : adHoc ? 'adHocSubProcess' : 'subProcess';
      this.collectCompensationAssociations(element);
      this.compileContainer(element, id, kind, extras.loop?.kind === 'multiInstance' ? extras.loop.body : scope, id);
      const io = this.io(element);
      return this.push({
        kind: 'subProcess',
        ...base,
        inner: id,
        triggeredByEvent,
        transaction,
        ...(adHoc === undefined ? {} : { adHoc }),
        ...(io.inputs.length + io.outputs.length > 0 ? { io } : {}),
        ...extras,
      });
    }

    if (element.$type === 'bpmn:CallActivity') {
      const called = text(element, 'calledElement');
      if (called === undefined || called === '') this.error(C.calledElementMissing, 'call activity has no calledElement', id);
      return this.push({ kind: 'callActivity', ...base, called: called ?? '', binding: { mode: 'latest' }, propagate: this.io(element), ...this.activityExtras(element, scope) });
    }

    this.error(C.elementUnsupported, `unsupported flow element ${element.$type}`, id);
    return undefined;
  }

  private push<T extends IrElement>(element: T): T {
    this.elements.push(element);
    return element;
  }

  private quantity(element: ModdleNode, key: 'startQuantity' | 'completionQuantity'): number | undefined {
    const value = element[key];
    if (value === undefined || value === 1) return undefined;
    if (typeof value === 'number' && Number.isInteger(value) && value > 1) return value;
    this.error(C.attributeUnsupported, `${key} ${String(value)} is not a positive integer`, element.id);
    return undefined;
  }

  private activityExtras(
    element: ModdleNode,
    scope: string,
  ): { loop?: LoopSpec; compensation?: string; isForCompensation?: true; startQuantity?: number; completionQuantity?: number } {
    const id = element.id ?? '';
    const loop = this.loop(element, scope);
    const compensation = this.compensationHandlers.get(id);
    const startQuantity = this.quantity(element, 'startQuantity');
    const completionQuantity = this.quantity(element, 'completionQuantity');
    return {
      ...(loop === undefined ? {} : { loop }),
      ...(compensation === undefined ? {} : { compensation }),
      ...(flag(element, 'isForCompensation') === true ? { isForCompensation: true as const } : {}),
      ...(startQuantity === undefined ? {} : { startQuantity }),
      ...(completionQuantity === undefined ? {} : { completionQuantity }),
    };
  }

  /**
   * Plan C5 and issue #31: a plain service or business rule task is a job whose type is the element id (3 retries, no
   * headers), and a plain user task is a user task. Producers that bind tasks themselves (the Camunda converters) pass
   * `defaultTaskBindings: false` and overlay their own bindings. A send task with a message needs no binding (the engine
   * publishes the message); a send task without one is a job, as Camunda 8 runs send tasks.
   */
  private defaultBinding(taskType: IrTaskType, id: string, hasMessage: boolean): JobBinding | UserTaskBinding | undefined {
    if (this.options.defaultTaskBindings === false) return undefined;
    if (taskType === 'service' || taskType === 'businessRule' || (taskType === 'send' && !hasMessage)) return { kind: 'job', mode: 'job', type: id, retries: 3, headers: {} };
    if (taskType === 'user') return { kind: 'userTask', headers: {} };
    return undefined;
  }

  private scriptBinding(element: ModdleNode) {
    const script = text(element, 'script');
    if (script === undefined || script.trim() === '') return undefined;
    const format = text(element, 'scriptFormat');
    if (format === undefined || format.trim() === '') {
      this.error(C.scriptFormatMissing, 'script task has a script but no scriptFormat', element.id);
      return undefined;
    }
    // ADR 0001 section 11: model-embedded scripts never run in-process; they become jobs for an external worker.
    return { kind: 'job' as const, mode: 'job' as const, type: `script:${format.trim().toLowerCase()}`, retries: 3, headers: { script } };
  }

  private adHoc(element: ModdleNode) {
    const completionNode = node(element, 'completionCondition');
    const completionCondition = completionNode === undefined ? undefined : this.expression(completionNode, element.id ?? '', 'boolean');
    return {
      ordering: text(element, 'ordering') === 'Sequential' ? ('sequential' as const) : ('parallel' as const),
      ...(completionCondition === undefined ? {} : { completionCondition }),
      cancelRemainingInstances: flag(element, 'cancelRemainingInstances') ?? true,
    };
  }

  private loop(element: ModdleNode, scope: string): LoopSpec | undefined {
    const spec = node(element, 'loopCharacteristics');
    if (spec === undefined) return undefined;
    const id = element.id ?? '';
    const program = (key: string, result: ExpectedResult = 'value') => {
      const value = node(spec, key);
      return value === undefined ? undefined : this.expression(value, id, result);
    };
    if (spec.$type === 'bpmn:StandardLoopCharacteristics') {
      const condition = program('loopCondition', 'boolean');
      const maximum = typeof spec.loopMaximum === 'number' ? spec.loopMaximum : undefined;
      return { kind: 'standard', testBefore: flag(spec, 'testBefore') ?? false, ...(condition === undefined ? {} : { condition }), ...(maximum === undefined ? {} : { maximum }) };
    }
    if (spec.$type === 'bpmn:MultiInstanceLoopCharacteristics') {
      if (nodes(spec, 'complexBehaviorDefinition').length > 0 || node(spec, 'oneBehaviorEventRef') || node(spec, 'noneBehaviorEventRef')) {
        this.error(C.attributeUnsupported, 'multi-instance behavior event definitions are not supported', id);
      }
      const body = `${id}#body`;
      this.scopes.push({ id: body, kind: 'multiInstanceBody', parent: scope, owner: id, elements: [], startEvents: [] });
      const cardinality = program('loopCardinality');
      const completionCondition = program('completionCondition', 'boolean');
      const inputCollection = this.variableProgram(node(spec, 'loopDataInputRef'), id);
      const outputCollection = this.variableName(node(spec, 'loopDataOutputRef'));
      const inputElement = this.variableName(node(spec, 'inputDataItem'));
      const outputElement = this.variableProgram(node(spec, 'outputDataItem'), id);
      const behavior = (text(spec, 'behavior') ?? 'All').toLowerCase() as 'all' | 'one' | 'complex' | 'none';
      return {
        kind: 'multiInstance',
        sequential: flag(spec, 'isSequential') ?? false,
        body,
        ...(cardinality === undefined ? {} : { cardinality }),
        ...(inputCollection === undefined ? {} : { inputCollection }),
        ...(inputElement === undefined ? {} : { inputElement }),
        ...(outputCollection === undefined ? {} : { outputCollection }),
        ...(outputElement === undefined ? {} : { outputElement }),
        ...(completionCondition === undefined ? {} : { completionCondition }),
        behavior,
      };
    }
    this.error(C.elementUnsupported, `unsupported loop characteristics ${spec.$type}`, id);
    return undefined;
  }

  // ---- Events -------------------------------------------------------------------------------------

  private compileEvent(element: ModdleNode, kind: IrEventKind, base: { id: string; scope: string; name?: string }): IrElement {
    const id = base.id;
    const definitions = [...nodes(element, 'eventDefinitions'), ...nodes(element, 'eventDefinitionRefs')].map((definition) => this.eventDefinition(definition, id));
    const singles = definitions.filter((definition): definition is IrSingleEventDefinition => definition !== undefined);
    const event: IrEventDefinition =
      singles.length === 0
        ? { type: 'none' }
        : singles.length === 1
          ? singles[0]
          : { type: 'multiple', parallel: flag(element, 'parallelMultiple') ?? false, definitions: singles };
    if (singles.length === 1 && singles[0].type === 'link') {
      const link = singles[0];
      if (kind === 'intermediateThrow') this.links.push({ throwId: id, scope: base.scope, name: link.name, ...(link.target === undefined ? {} : { target: link.target }) });
      if (kind === 'intermediateCatch') this.linkCatches.push({ id, scope: base.scope, name: link.name });
    }
    const interrupting =
      kind === 'boundaryEvent'
        ? (flag(element, 'cancelActivity') ?? true)
        : kind === 'startEvent' && this.isEventSubProcessStart(base.scope)
          ? (flag(element, 'isInterrupting') ?? true)
          : undefined;
    const attachedTo = kind === 'boundaryEvent' ? node(element, 'attachedToRef')?.id : undefined;
    if (kind === 'boundaryEvent' && attachedTo === undefined) this.error(C.referenceUnresolved, 'boundary event attachedToRef does not resolve', id);
    const io = this.io(element);
    return {
      kind,
      ...base,
      event,
      ...(interrupting === undefined ? {} : { interrupting }),
      ...(attachedTo === undefined ? {} : { attachedTo }),
      ...(io.inputs.length + io.outputs.length > 0 ? { io } : {}),
    };
  }

  private isEventSubProcessStart(scope: string): boolean {
    const owner = this.findSubProcess(this.processNode, scope);
    return owner !== undefined && flag(owner, 'triggeredByEvent') === true;
  }

  private findSubProcess(container: ModdleNode, id: string): ModdleNode | undefined {
    for (const element of nodes(container, 'flowElements')) {
      if (!SUBPROCESSES.has(element.$type)) continue;
      if (element.id === id) return element;
      const inner = this.findSubProcess(element, id);
      if (inner !== undefined) return inner;
    }
    return undefined;
  }

  private eventDefinition(definition: ModdleNode, at: string): IrSingleEventDefinition | undefined {
    switch (definition.$type) {
      case 'bpmn:MessageEventDefinition': {
        const message = this.message(node(definition, 'messageRef'));
        return message === undefined ? { type: 'message' } : { type: 'message', message };
      }
      case 'bpmn:SignalEventDefinition': {
        const signal = node(definition, 'signalRef');
        if (signal?.id === undefined) return { type: 'signal' };
        this.signals.set(signal.id, { id: signal.id, name: nameOf(signal) ?? signal.id });
        return { type: 'signal', signal: signal.id };
      }
      case 'bpmn:ErrorEventDefinition': {
        const error = node(definition, 'errorRef');
        if (error?.id === undefined) return { type: 'error' };
        const code = text(error, 'errorCode');
        const errorName = nameOf(error);
        this.errors.set(error.id, { id: error.id, ...(code === undefined || code === '' ? {} : { code }), ...(errorName === undefined ? {} : { name: errorName }) });
        return { type: 'error', error: error.id };
      }
      case 'bpmn:EscalationEventDefinition': {
        const escalation = node(definition, 'escalationRef');
        if (escalation?.id === undefined) return { type: 'escalation' };
        const code = text(escalation, 'escalationCode');
        const escalationName = nameOf(escalation);
        this.escalations.set(escalation.id, {
          id: escalation.id,
          ...(code === undefined || code === '' ? {} : { code }),
          ...(escalationName === undefined ? {} : { name: escalationName }),
        });
        return { type: 'escalation', escalation: escalation.id };
      }
      case 'bpmn:TimerEventDefinition': {
        const timer = this.timer(definition, at);
        return timer === undefined ? undefined : { type: 'timer', timer };
      }
      case 'bpmn:CompensateEventDefinition': {
        const activity = node(definition, 'activityRef')?.id;
        return { type: 'compensation', waitForCompletion: flag(definition, 'waitForCompletion') ?? true, ...(activity === undefined ? {} : { activity }) };
      }
      case 'bpmn:ConditionalEventDefinition': {
        const conditionNode = node(definition, 'condition');
        if (conditionNode === undefined) {
          this.error(C.conditionMissing, 'conditional event definition has no condition', at);
          return undefined;
        }
        const condition = this.expression(conditionNode, at, 'boolean');
        // An empty condition never becomes true, so the event never triggers (the empty-timer rule, ADR 0001 2026-12-01).
        return condition === undefined ? { type: 'conditional' } : { type: 'conditional', condition };
      }
      case 'bpmn:LinkEventDefinition': {
        const target = node(definition, 'target');
        const linkName = text(definition, 'name') ?? '';
        return { type: 'link', name: linkName, ...(target === undefined ? {} : { target: this.linkCatchOf(target) ?? '' }) };
      }
      case 'bpmn:CancelEventDefinition':
        return { type: 'cancel' };
      case 'bpmn:TerminateEventDefinition':
        return { type: 'terminate' };
      default:
        this.error(C.eventDefinitionUnsupported, `unsupported event definition ${definition.$type}`, at);
        return undefined;
    }
  }

  /** A link definition's `target` points at the catch event's link definition; return the catch event's id. */
  private linkCatchOf(targetDefinition: ModdleNode): string | undefined {
    const owner = targetDefinition.$parent;
    return isNode(owner) ? owner.id : undefined;
  }

  private resolveLinks() {
    for (const link of this.links) {
      const candidates = this.linkCatches.filter((entry) => entry.scope === link.scope && entry.name === link.name);
      const resolved = link.target !== undefined && link.target !== '' ? this.linkCatches.find((entry) => entry.id === link.target && entry.scope === link.scope) : undefined;
      const target = resolved?.id ?? (candidates.length === 1 ? candidates[0].id : undefined);
      if (target === undefined) {
        this.error(C.linkUnresolved, `link ${link.name} has ${candidates.length} matching catch events in its scope`, link.throwId);
        continue;
      }
      const index = this.elements.findIndex((element) => element.id === link.throwId);
      const element = this.elements[index];
      if (element.kind === 'intermediateThrow' && element.event.type === 'link') this.elements[index] = { ...element, event: { type: 'link', name: link.name, target } };
    }
  }

  private timer(definition: ModdleNode, at: string): IrTimer | undefined {
    const entries = (['timeDate', 'timeDuration', 'timeCycle'] as const).map((key) => [key, node(definition, key)] as const).filter(([, value]) => value !== undefined);
    if (entries.length === 0) {
      this.error(C.timerNeverFires, 'timer event definition has no timeDate, timeDuration or timeCycle; it never fires', at);
      return {};
    }
    const [key, expression] = entries[0] as readonly ['timeDate' | 'timeDuration' | 'timeCycle', ModdleNode];
    const kind = key === 'timeDate' ? 'date' : key === 'timeDuration' ? 'duration' : 'cycle';
    const body = (text(expression, 'body') ?? '').trim();
    if (body === '') {
      this.error(C.timerNeverFires, `timer ${key} is empty; it never fires`, at);
      return { kind };
    }
    const literal = kind === 'date' ? ISO_DATE_TIME : kind === 'duration' ? ISO_DURATION : ISO_CYCLE;
    // An ISO 8601 literal is a static value in every expression language, as Camunda 7 and 8 read timer definitions.
    if (literal.test(body)) return { kind, value: body };
    // A cron cycle is a static value too; the engine and Temporal Schedules read it as cron.
    if (kind === 'cycle' && isCronCycle(body)) return { kind, value: body, syntax: 'cron' };
    // A timer value valid in no language stays the error bpmn.timer.value: an unevaluable timer would never fire, and
    // the Camunda converters pin that code for cron cycles until the IR timer accepts cron.
    const value = this.expression(expression, at, 'string', C.timerValue);
    return value === undefined ? undefined : { kind, value };
  }

  // ---- Root definitions -----------------------------------------------------------------------------

  private message(message: ModdleNode | undefined): string | undefined {
    if (message?.id === undefined) return undefined;
    if (this.messages.has(message.id)) return message.id;
    const correlationKey = this.correlationKeyOf(message);
    this.messages.set(message.id, { id: message.id, name: nameOf(message) ?? message.id, ...(correlationKey === undefined ? {} : { correlationKey }) });
    return message.id;
  }

  // BPMN key-based correlation (BPMN 2.0.2 8.3.2): the process's correlation subscription binds a correlation property to a
  // data path. When the property retrieves a value from this message, the data path, evaluated in the process, is the
  // message's correlation key. A key of several properties is not supported and leaves the message uncorrelated.
  private correlationKeyOf(message: ModdleNode): IrProgram | undefined {
    const bindings = nodes(this.processNode, 'correlationSubscriptions').flatMap((subscription) => nodes(subscription, 'correlationPropertyBinding'));
    const matching = bindings.filter((binding) =>
      nodes(node(binding, 'correlationPropertyRef') ?? { $type: '' }, 'correlationPropertyRetrievalExpression').some(
        (retrieval) => node(retrieval, 'messageRef')?.id === message.id,
      ),
    );
    if (matching.length !== 1) return undefined;
    const binding = matching[0] as ModdleNode;
    const path = node(binding, 'dataPath');
    if (path === undefined || (text(path, 'body') ?? '').trim() === '') return undefined;
    // The data path is a formal expression in its own language (ADR 0001 ruling 2026-12-01), XPath by default.
    return this.expression(path, binding.id ?? message.id ?? '', 'string');
  }

  private collaboration(bpmnProcessId: string): IrCollaboration | undefined {
    const collaboration = this.collaborations.find((candidate) => nodes(candidate, 'participants').some((participant) => node(participant, 'processRef')?.id === bpmnProcessId));
    if (collaboration?.id === undefined) return undefined;
    return {
      id: collaboration.id,
      participants: byId(
        nodes(collaboration, 'participants')
          .filter((participant) => participant.id !== undefined)
          .map((participant) => {
            const participantName = nameOf(participant);
            const processRef = node(participant, 'processRef')?.id;
            return { id: participant.id as string, ...(participantName === undefined ? {} : { name: participantName }), ...(processRef === undefined ? {} : { processRef }) };
          }),
      ),
      messageFlows: byId(
        nodes(collaboration, 'messageFlows').flatMap((flow) => {
          const source = node(flow, 'sourceRef')?.id;
          const target = node(flow, 'targetRef')?.id;
          if (flow.id === undefined || source === undefined || target === undefined) {
            this.error(C.referenceUnresolved, 'message flow source or target does not resolve', flow.id);
            return [];
          }
          const message = this.message(node(flow, 'messageRef'));
          return [{ id: flow.id, source, target, ...(message === undefined ? {} : { message }) }];
        }),
      ),
    };
  }

  private collectCompensationAssociations(container: ModdleNode) {
    const boundaries = new Map<string, string>();
    for (const element of nodes(container, 'flowElements')) {
      if (element.$type !== 'bpmn:BoundaryEvent' || element.id === undefined) continue;
      const host = node(element, 'attachedToRef')?.id;
      if (host !== undefined && nodes(element, 'eventDefinitions').some((definition) => definition.$type === 'bpmn:CompensateEventDefinition')) boundaries.set(element.id, host);
    }
    for (const artifact of nodes(container, 'artifacts')) {
      if (artifact.$type !== 'bpmn:Association') continue;
      const source = node(artifact, 'sourceRef')?.id;
      const target = node(artifact, 'targetRef')?.id;
      const host = source === undefined ? undefined : boundaries.get(source);
      if (host !== undefined && target !== undefined) this.compensationHandlers.set(host, target);
    }
  }

  // ---- Data and expressions ---------------------------------------------------------------------------

  /** The variable an item-aware element stands for: a data object (through a reference), data input, output or property. */
  private variableName(item: ModdleNode | undefined): string | undefined {
    if (item === undefined) return undefined;
    const target = item.$type === 'bpmn:DataObjectReference' ? (node(item, 'dataObjectRef') ?? item) : item;
    return nameOf(target) ?? target.id;
  }

  private variableProgram(item: ModdleNode | undefined, at: string): FeelProgram | undefined {
    const name = this.variableName(item);
    return name === undefined ? undefined : this.compileFeel(name, at, [name]);
  }

  private io(element: ModdleNode): IoMapping {
    const at = element.id ?? '';
    const inputs: IoParameter[] = [];
    const outputs: IoParameter[] = [];
    for (const association of nodes(element, 'dataInputAssociations')) inputs.push(...this.association(association, at));
    for (const association of nodes(element, 'dataOutputAssociations')) outputs.push(...this.association(association, at));
    return { inputs, outputs };
  }

  private association(association: ModdleNode, at: string): IoParameter[] {
    const assignments = nodes(association, 'assignment');
    if (assignments.length > 0) {
      return assignments.flatMap((assignment) => {
        const to = node(assignment, 'to');
        const from = node(assignment, 'from');
        const target = to === undefined ? undefined : (text(to, 'body') ?? '').trim();
        if (target === undefined || target === '') {
          this.error(C.expressionEmpty, 'data assignment has an empty target', at);
          return [];
        }
        const source = from === undefined ? undefined : this.expression(from, at, 'value');
        return [{ target, ...(source === undefined ? {} : { source }) }];
      });
    }
    const target = this.variableName(node(association, 'targetRef'));
    if (target === undefined) {
      this.error(C.referenceUnresolved, 'data association has no target', at);
      return [];
    }
    const transformation = node(association, 'transformation');
    if (transformation !== undefined) {
      const source = this.expression(transformation, at, 'value');
      return [{ target, ...(source === undefined ? {} : { source }) }];
    }
    const sources = nodes(association, 'sourceRef');
    if (sources.length !== 1) {
      this.error(C.referenceUnresolved, `data association has ${sources.length} sources and no transformation`, at);
      return [];
    }
    const source = this.variableProgram(sources[0], at);
    return [{ target, ...(source === undefined ? {} : { source }) }];
  }

  /**
   * Compiles a `bpmn:Expression` or `bpmn:FormalExpression` node in its language (ADR 0001 ruling 2026-12-01: every
   * language, nothing the specification allows refused). An empty body is absent, with a warning. The language is the
   * node's, else the definitions' or producer's, else XPath. A DMN MODEL literal expression unwraps to its own language.
   * A body that fails in its language is read as Camunda 8 FEEL when it starts with `=`, as JUEL when it is `${...}` or
   * `#{...}`, and, when no language was declared, as plain FEEL; each such reading is a warning. A body valid in no
   * language becomes an unevaluable program (a warning, an incident when evaluated), unless the producer asked for errors.
   */
  private expression(expression: ModdleNode, at: string, result: ExpectedResult, invalidAs?: { readonly code: string }): IrProgram | undefined {
    const body = (text(expression, 'body') ?? '').trim();
    if (body === '') {
      this.error(C.expressionEmptyIgnored, `${expression.$type} is empty; compiled as absent`, at);
      return undefined;
    }
    const own = text(expression, 'language');
    const namespaces = namespacesOf(expression, this.language.namespaces);
    return this.compileIn(body, own ?? this.language.uri, own !== undefined || this.language.declared, namespaces, at, result, invalidAs);
  }

  private compileIn(
    body: string,
    language: string,
    declared: boolean,
    namespaces: Readonly<Record<string, string>>,
    at: string,
    result: ExpectedResult,
    invalidAs?: { readonly code: string },
  ): IrProgram | undefined {
    const failures: string[] = [];
    if (isDmnModelLanguage(language)) {
      const literal = unwrapDmnLiteralExpression(body);
      if (literal !== undefined) {
        this.error(C.expressionLanguageInferred, `DMN MODEL literal expression read as ${literal.language}`, at);
        return this.compileIn(literal.text, literal.language, true, namespaces, at, result, invalidAs);
      }
      failures.push('DMN MODEL: only a literalExpression is executable');
    } else {
      const direct = this.tryLanguage(body, language, namespaces, result);
      if (direct.program) return direct.program;
      failures.push(direct.failure);
    }
    const camunda = /^=\s*([\s\S]+)$/.exec(body);
    if (camunda) {
      const feel = this.tryLanguage(camunda[1], FEEL_LANGUAGE, namespaces, result);
      if (feel.program) return this.inferred(feel.program, 'a Camunda 8 = body read as FEEL', at);
      failures.push(feel.failure);
    }
    if (/^[$#]\{[\s\S]*\}$/.test(body)) {
      if (this.options.languages?.juel === undefined) {
        this.error(C.expressionLanguage, `${JSON.stringify(body)} is JUEL and no JUEL compiler is configured`, at);
        return undefined;
      }
      const juel = this.tryLanguage(body, 'juel', namespaces, result);
      if (juel.program) return this.inferred(juel.program, 'a $-brace body read as JUEL', at);
      failures.push(juel.failure);
    }
    if (!declared && !isFeelLanguage(language)) {
      const feel = this.tryLanguage(body, FEEL_LANGUAGE, namespaces, result);
      if (feel.program) return this.inferred(feel.program, 'an undeclared body that is not XPath read as FEEL', at);
      failures.push(feel.failure);
    }
    if (invalidAs !== undefined) {
      this.error(invalidAs, `${JSON.stringify(body)} compiles in no supported language: ${failures.join('; ')}`, at);
      return undefined;
    }
    if (this.options.onInvalidExpression === 'error') {
      this.error(C.expressionSyntax, `${JSON.stringify(body)} compiles in no supported language: ${failures.join('; ')}`, at);
      return undefined;
    }
    this.error(C.expressionUnevaluable, `${JSON.stringify(body)} compiles in no supported language; evaluating it raises an incident`, at);
    return { kind: 'unevaluable', source: body, language, reason: failures.join('; ') };
  }

  private inferred(program: IrProgram, how: string, at: string): IrProgram {
    this.error(C.expressionLanguageInferred, how, at);
    return program;
  }

  private tryLanguage(body: string, language: string, namespaces: Readonly<Record<string, string>>, result: ExpectedResult): { program?: IrProgram; failure: string } {
    const diagnostics = (result: FeelDiagnostics) => result.diagnostics.map((entry) => entry.message).join(', ');
    if (isFeelLanguage(language)) {
      const result = this.options.feel.compileExpression(body, []);
      return result.kind === 'diagnostics' ? { failure: `FEEL: ${diagnostics(result)}` } : { program: result, failure: '' };
    }
    if (isXPathLanguage(language)) {
      const compiler = this.options.languages?.xpath;
      if (compiler === undefined) return { failure: 'XPath: no XPath compiler is configured' };
      const compiled = compiler.compile(body, namespaces, result === 'boolean' ? 'boolean' : 'value');
      if (compiled.kind === 'diagnostics') return { failure: `XPath: ${diagnostics(compiled)}` };
      this.usedLanguages.add('xpath');
      return { program: compiled, failure: '' };
    }
    if (isJuelLanguage(language)) {
      const compiler = this.options.languages?.juel;
      if (compiler === undefined) return { failure: 'JUEL: no JUEL compiler is configured' };
      const compiled = compiler.compile(body, result === 'value' ? {} : { expectedType: result });
      if (compiled.kind === 'diagnostics') return { failure: `JUEL: ${diagnostics(compiled)}` };
      this.usedLanguages.add('juel');
      return { program: compiled, failure: '' };
    }
    return { failure: `${language}: not a supported expression language` };
  }

  private compileFeel(source: string, at: string, names: readonly string[]): FeelProgram | undefined {
    const result = this.options.feel.compileExpression(source, names);
    if (result.kind === 'diagnostics') {
      this.error(C.expressionSyntax, `FEEL ${JSON.stringify(source)}: ${result.diagnostics.map((entry) => entry.message).join('; ')}`, at);
      return undefined;
    }
    return result;
  }
}
