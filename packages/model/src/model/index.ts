// @moabualruz/rice-flow-model: canonical workflow/decision model authority. The JSON Schema files in
// schema/model own the shape; the selected profile (default profile/rice-flow-bounded-v1.json) owns the profile id,
// supported constructs and bounds, resolved at build time into generated/. Portable by construction:
// no Effect, no Node built-ins, no runtime schema compilation, so the same module runs in the
// gateway, worker activities, the Temporal workflow sandbox, web and Hermes.

import type {
  ConstantOrFact,
  DecisionModel,
  DecisionOutputColumn,
  DecisionTable,
  Test as DecisionTest,
  EnumValues,
  FactReference,
  InputColumn,
  InputDeclaration,
  LiteralList,
  LiteralValue,
  OutputDeclaration,
} from '../../generated/decision-model.js';
import { validateDecisionModel as decisionSchema, type ModelSchemaError, validateWorkflowModel as workflowSchema } from '../../generated/model-validators.js';
import {
  MODEL_BOUNDS,
  MODEL_EVALUATORS,
  MODEL_PROFILE,
  MODEL_ROUTES,
  MODEL_STABLE_ID,
  type ModelBoundId,
  type ModelEvaluatorIdentity,
  type ModelEvaluatorRole,
} from '../../generated/profile-bounds.js';
import type { DeadlinePolicy, TypedBinding, Edge as WorkflowEdge, WorkflowModel, Node as WorkflowNode } from '../../generated/workflow-model.js';
import { isInstant, isLocalDate } from '../shared/time.js';

export { canonicalJson } from '../shared/canonical.js';
export { sha256BytesHex, sha256Hex } from '../shared/sha256.js';
export { isInstant, isLocalDate } from '../shared/time.js';
export type {
  ConstantOrFact,
  DecisionModel,
  DecisionOutputColumn,
  DecisionTable,
  DecisionTest,
  EnumValues,
  FactReference,
  InputColumn,
  InputDeclaration,
  LiteralList,
  LiteralValue,
  ModelBoundId,
  ModelEvaluatorIdentity,
  ModelEvaluatorRole,
  OutputDeclaration,
  TypedBinding,
  WorkflowEdge,
  WorkflowModel,
  WorkflowNode,
};
export { MODEL_BOUNDS, MODEL_EVALUATORS, MODEL_PROFILE, MODEL_ROUTES, MODEL_STABLE_ID };

/** Exact evaluator pin of a decision model (one profile dmn.evaluator-identity entry). */
export type EvaluatorPin = DecisionModel['evaluator'];

/** Profile role of an exact evaluator pin, or undefined when the profile does not list it. */
export function evaluatorRole(pin: { readonly id: string; readonly kind: string; readonly version: string }): ModelEvaluatorRole | undefined {
  return MODEL_EVALUATORS.find((entry) => entry.id === pin.id && entry.kind === pin.kind && entry.version === pin.version)?.role;
}

/** Only an activatable identity may back an active release; differential-oracle pins validate for evidence only. */
export const isActivatableEvaluator = (pin: { readonly id: string; readonly kind: string; readonly version: string }): boolean => evaluatorRole(pin) === 'activatable';

export const MODEL_SCHEMAS = Object.freeze({
  workflow: { $id: 'https://rice-flow.invalid/schema/model/workflow-model.schema.json', schema: 'rice-flow.workflow-model/1', profile: MODEL_PROFILE.id },
  decision: { $id: 'https://rice-flow.invalid/schema/model/decision-model.schema.json', schema: 'rice-flow.decision-model/1', profile: MODEL_PROFILE.id },
} as const);

export type ModelPath = ReadonlyArray<string | number>;

/** Stable diagnostic: encoded path, stable code, safe message and resolved model element identity. */
export interface ModelDiagnostic {
  readonly path: ModelPath;
  readonly code: string;
  readonly message: string;
  readonly nodeId?: string;
  readonly edgeId?: string;
  readonly decisionId?: string;
  readonly ruleId?: string;
}

export type ModelValidation<T> = { readonly status: 'valid'; readonly model: T } | { readonly status: 'invalid'; readonly diagnostics: ReadonlyArray<ModelDiagnostic> };

type Mutable = { path: ModelPath; code: string; message: string; nodeId?: string; edgeId?: string; decisionId?: string; ruleId?: string };

function pointerPath(pointer: string): Array<string | number> {
  if (pointer === '') return [];
  return pointer
    .slice(1)
    .split('/')
    .map((part) => {
      const text = part.replace(/~1/g, '/').replace(/~0/g, '~');
      return /^(?:0|[1-9][0-9]*)$/.test(text) ? Number(text) : text;
    });
}

const idAt = (list: unknown, index: unknown): string | undefined => {
  if (!Array.isArray(list) || typeof index !== 'number') return undefined;
  const item: unknown = list[index];
  return item !== null && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string' ? (item as { id: string }).id : undefined;
};

function locate(model: unknown, diagnostic: Mutable): Mutable {
  if (model === null || typeof model !== 'object') return diagnostic;
  const root = model as Record<string, unknown>;
  const [first, second, third, fourth] = diagnostic.path;
  if (first === 'nodes') diagnostic.nodeId ??= idAt(root.nodes, second);
  if (first === 'edges') diagnostic.edgeId ??= idAt(root.edges, second);
  if (first === 'decisions') {
    diagnostic.decisionId ??= idAt(root.decisions, second);
    if (third === 'rules' && Array.isArray(root.decisions) && typeof second === 'number') {
      diagnostic.ruleId ??= idAt((root.decisions[second] as { rules?: unknown } | undefined)?.rules, fourth);
    }
  }
  return diagnostic;
}

function schemaDiagnostics(model: unknown, errors: ReadonlyArray<ModelSchemaError> | null | undefined): ModelDiagnostic[] {
  const seen = new Set<string>();
  const diagnostics: ModelDiagnostic[] = [];
  for (const error of errors ?? []) {
    const path = pointerPath(error.instancePath);
    let code = `schema.${error.keyword}`;
    if (error.keyword === 'required' && typeof error.params.missingProperty === 'string') path.push(error.params.missingProperty);
    if (error.keyword === 'additionalProperties' && typeof error.params.additionalProperty === 'string') {
      path.push(error.params.additionalProperty);
      code = 'schema.unexpected-field';
    }
    if (error.keyword === 'discriminator' && typeof error.params.tag === 'string') path.push(error.params.tag);
    const key = `${path.join('\u0000')}\u0001${code}`;
    if (seen.has(key)) continue;
    seen.add(key);
    diagnostics.push(locate(model, { path, code, message: error.message ?? 'Value violates the canonical model schema' }));
  }
  return diagnostics.length > 0 ? diagnostics : [{ path: [], code: 'schema.invalid', message: 'Value violates the canonical model schema' }];
}

/** Calendar validity of local-date literals and calendar plus offset-range validity of instant literals. */
function walkTemporalLiterals(value: unknown, path: Array<string | number>, report: (path: ModelPath, code: string, message: string) => void): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      walkTemporalLiterals(item, [...path, index], report);
    });
    return;
  }
  if (value === null || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  if (record.type === 'local-date' && typeof record.value === 'string' && !isLocalDate(record.value))
    report([...path, 'value'], 'value.calendar-date', 'Local date is not a valid calendar date');
  if (record.type === 'instant' && typeof record.value === 'string' && !isInstant(record.value))
    report([...path, 'value'], 'value.instant', 'Instant is not a valid calendar date-time with an offset within -12:00..+14:00');
  for (const [key, child] of Object.entries(record)) walkTemporalLiterals(child, [...path, key], report);
}

function duplicates(ids: ReadonlyArray<string>): Map<number, string> {
  const seen = new Set<string>();
  const result = new Map<number, string>();
  ids.forEach((id, index) => {
    if (seen.has(id)) result.set(index, id);
    seen.add(id);
  });
  return result;
}

/** UTF-8 byte length without TextEncoder, so it behaves identically in every host. */
function utf8Length(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      bytes += 4;
      index++;
    } else bytes += 3;
  }
  return bytes;
}

/** Seconds in a schema-valid bounded ISO 8601 day/time duration. */
export function isoDurationSeconds(duration: string): number {
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(duration);
  if (match === null) return Number.NaN;
  return Number(match[1] ?? 0) * 86400 + Number(match[2] ?? 0) * 3600 + Number(match[3] ?? 0) * 60 + Number(match[4] ?? 0);
}

function semanticBytes(model: unknown, add: (path: ModelPath, code: string, message: string) => void): void {
  const limit = MODEL_BOUNDS['workflow.model.maxSemanticJsonBytes'];
  if (utf8Length(JSON.stringify(model)) > limit) add([], 'bounds.semantic-bytes', `Model exceeds the profile semantic size of ${limit} bytes`);
}

/** Longest containment level per node, memoized over the parent graph: linear in containment edges. */
function containmentLevels(nodes: ReadonlyArray<WorkflowNode>): { readonly levels: Map<string, number>; readonly cyclic: Set<string> } {
  const parents = new Map<string, string[]>();
  for (const node of nodes) {
    const children = node.kind === 'sequence' ? node.steps : node.kind === 'error-scope' ? node.contains : node.kind === 'repeat' ? [node.body] : [];
    for (const child of new Set(children)) parents.set(child, [...(parents.get(child) ?? []), node.id]);
  }
  const levels = new Map<string, number>();
  const cyclic = new Set<string>();
  const state = new Map<string, 'visiting' | 'done'>();
  const level = (id: string): number => {
    if (state.get(id) === 'done') return levels.get(id) ?? 0;
    if (state.get(id) === 'visiting') {
      cyclic.add(id);
      return 0;
    }
    state.set(id, 'visiting');
    let deepest = 0;
    for (const parent of parents.get(id) ?? []) deepest = Math.max(deepest, level(parent) + 1);
    state.set(id, 'done');
    levels.set(id, deepest);
    return deepest;
  };
  for (const node of nodes) level(node.id);
  return { levels, cyclic };
}

function workflowIdentity(model: WorkflowModel): ModelDiagnostic[] {
  const out: Mutable[] = [];
  const add = (path: ModelPath, code: string, message: string) => out.push(locate(model, { path, code, message }));
  semanticBytes(model, add);
  const nodes = new Map<string, WorkflowNode>();
  const indexOf = new Map<string, number>();
  for (const [index, id] of duplicates(model.nodes.map((node) => node.id))) add(['nodes', index, 'id'], 'identity.duplicate-node', `Node id ${id} is already used in this model`);
  model.nodes.forEach((node, index) => {
    if (!nodes.has(node.id)) {
      nodes.set(node.id, node);
      indexOf.set(node.id, index);
    }
  });
  for (const [index, id] of duplicates(model.edges.map((edge) => edge.id))) add(['edges', index, 'id'], 'identity.duplicate-edge', `Edge id ${id} is already used in this model`);
  for (const [index, name] of duplicates(model.inputs.map((input) => input.name))) add(['inputs', index, 'name'], 'identity.duplicate-input', `Input ${name} is declared twice`);
  const inputs = new Map(model.inputs.map((input) => [input.name, input]));
  if (nodes.get(model.start)?.kind !== 'start') add(['start'], 'identity.start-node', 'Start must reference the single start node');
  if (model.nodes.filter((node) => node.kind === 'start').length !== 1) add(['nodes'], 'identity.start-node-count', 'A model has exactly one start node');
  const requireNode = (path: ModelPath, id: string) => {
    if (!nodes.has(id)) add(path, 'identity.unknown-node', `Node ${id} does not exist in this model`);
  };
  const childList = (path: ModelPath, ids: ReadonlyArray<string>) => {
    ids.forEach((id, item) => {
      requireNode([...path, item], id);
    });
    for (const [item, id] of duplicates(ids)) add([...path, item], 'identity.duplicate-child', `Node ${id} is listed twice`);
  };

  const outcomes = new Map<string, Set<string>>();
  model.edges.forEach((edge: WorkflowEdge, index) => {
    requireNode(['edges', index, 'from'], edge.from);
    requireNode(['edges', index, 'to'], edge.to);
    const source = nodes.get(edge.from);
    if (source === undefined) return;
    if (edge.kind === 'outcome') {
      if (source.kind !== 'decision') add(['edges', index, 'kind'], 'identity.edge-source-kind', 'Outcome routes leave decision nodes only');
      else outcomes.set(edge.from, new Set([...(outcomes.get(edge.from) ?? []), edge.outcome]));
    }
    if (edge.kind === 'branch' && (source.kind !== 'exclusive-choice' || !source.branches.some((branch) => branch.id === edge.branch)))
      add(['edges', index, 'branch'], 'identity.unknown-branch', 'Branch route must name a branch of its exclusive-choice source');
    if (edge.kind === 'default' && source.kind !== 'exclusive-choice')
      add(['edges', index, 'kind'], 'identity.edge-source-kind', 'Default routes leave exclusive-choice nodes only');
    if (edge.kind === 'parallel-branch' && (source.kind !== 'parallel' || !source.branches.includes(edge.to)))
      add(['edges', index, 'to'], 'identity.parallel-branch', 'Parallel-branch route must target a declared branch of its parallel source');
  });

  const pinned = new Set(model.dependencies.decisionReleases.map((ref) => [ref.modelId, ref.release, ref.semanticHash, ref.decisionId].join('\u0000')));
  const bindings = (path: ModelPath, list: ReadonlyArray<TypedBinding>) =>
    list.forEach((binding, index) => {
      if (binding.source.kind === 'input' && !inputs.has(binding.source.input))
        add([...path, index, 'source', 'input'], 'identity.unknown-input', `Input ${binding.source.input} is not declared`);
      if (binding.source.kind === 'node-output') requireNode([...path, index, 'source', 'nodeId'], binding.source.nodeId);
    });
  const deadline = (path: ModelPath, policy: DeadlinePolicy, limit: number, code: string) => {
    if (policy.kind === 'fact-instant') {
      if (inputs.get(policy.binding)?.type !== 'instant') add([...path, 'binding'], 'identity.binding-type', 'Deadline binding must name a declared instant input');
      return;
    }
    if (!(isoDurationSeconds(policy.duration) <= limit)) add([...path, 'duration'], code, `Duration exceeds the profile bound of ${limit} seconds`);
  };
  const timerHorizon = MODEL_BOUNDS['workflow.timer.maxHorizonSeconds'];
  const waitHorizon = MODEL_BOUNDS['workflow.wait.maxDeadlineSeconds'];
  const requiredOutcomes = MODEL_ROUTES.requiredRoutes.decision?.includes('outcome') ? MODEL_ROUTES.decisionOutcomes.required : [];
  const joins = new Map<string, number>();
  model.nodes.forEach((node, index) => {
    const at = ['nodes', index] as const;
    switch (node.kind) {
      case 'sequence':
        childList([...at, 'steps'], node.steps);
        break;
      case 'parallel':
        childList([...at, 'branches'], node.branches);
        break;
      case 'error-scope':
        childList([...at, 'contains'], node.contains);
        break;
      case 'exclusive-choice':
        for (const [branch, id] of duplicates(node.branches.map((entry) => entry.id)))
          add([...at, 'branches', branch, 'id'], 'identity.duplicate-branch', `Branch id ${id} is already used in this choice`);
        break;
      case 'repeat':
        requireNode([...at, 'body'], node.body);
        deadline([...at, 'deadline'], node.deadline, timerHorizon, 'bounds.timer-horizon');
        break;
      case 'action':
        bindings([...at, 'inputs'], node.inputs);
        break;
      case 'subflow':
        bindings([...at, 'inputs'], node.inputs);
        break;
      case 'compensation-scope':
        bindings([...at, 'inputs'], node.inputs);
        if (nodes.get(node.compensates)?.kind !== 'action') add([...at, 'compensates'], 'identity.compensation-target', 'Compensation must reference an action node');
        break;
      case 'decision': {
        bindings([...at, 'facts'], node.facts);
        const ref = node.decision;
        if (!pinned.has([ref.modelId, ref.release, ref.semanticHash, ref.decisionId].join('\u0000')))
          add([...at, 'decision'], 'identity.unpinned-decision', 'Decision reference is not pinned in dependencies.decisionReleases');
        const missing = requiredOutcomes.filter((outcome) => !outcomes.get(node.id)?.has(outcome));
        if (missing.length > 0) add([...at], 'identity.required-route', `Decision node needs outcome routes for: ${missing.join(', ')}`);
        break;
      }
      case 'event-wait':
        deadline([...at, 'deadline'], node.deadline, waitHorizon, 'bounds.wait-deadline');
        break;
      case 'timer':
        deadline([...at, 'deadline'], node.deadline, timerHorizon, 'bounds.timer-horizon');
        break;
      case 'join':
        if (nodes.get(node.parallel)?.kind !== 'parallel') add([...at, 'parallel'], 'identity.join-parallel', 'Join must reference a parallel node');
        joins.set(node.parallel, (joins.get(node.parallel) ?? 0) + 1);
        break;
      default:
        break;
    }
  });
  model.nodes.forEach((node, index) => {
    if (node.kind === 'parallel' && joins.get(node.id) !== 1) add(['nodes', index], 'identity.parallel-join-count', 'Each parallel node has exactly one all-branch join');
  });

  // Containment nesting (sequence steps, scope contains, repeat body) is acyclic and within the profile depth.
  const maxDepth = MODEL_BOUNDS['workflow.model.maxNestingDepth'];
  const { levels, cyclic } = containmentLevels(model.nodes);
  for (const id of cyclic) add(['nodes', indexOf.get(id) ?? 0], 'identity.containment-cycle', 'Containment must not be recursive');
  for (const [id, level] of levels) {
    if (level === maxDepth + 1 && !cyclic.has(id)) add(['nodes', indexOf.get(id) ?? 0], 'bounds.nesting-depth', `Nesting exceeds the profile depth of ${maxDepth}`);
  }

  walkTemporalLiterals(model, [], add);
  return out;
}

/** Strongly connected decision dependencies (Tarjan); members of a nontrivial component form a cycle. */
function dependencyCycles(graph: ReadonlyMap<string, ReadonlyArray<string>>): Set<string> {
  let counter = 0;
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const members = new Set<string>();
  const connect = (id: string): void => {
    index.set(id, counter);
    low.set(id, counter);
    counter++;
    stack.push(id);
    onStack.add(id);
    for (const next of graph.get(id) ?? []) {
      if (!graph.has(next) || next === id) continue;
      if (!index.has(next)) {
        connect(next);
        low.set(id, Math.min(low.get(id) as number, low.get(next) as number));
      } else if (onStack.has(next)) low.set(id, Math.min(low.get(id) as number, index.get(next) as number));
    }
    if (low.get(id) === index.get(id)) {
      const component: string[] = [];
      let member: string;
      do {
        member = stack.pop() as string;
        onStack.delete(member);
        component.push(member);
      } while (member !== id);
      if (component.length > 1) for (const entry of component) members.add(entry);
    }
  };
  for (const id of graph.keys()) if (!index.has(id)) connect(id);
  return members;
}

/** Type of a column, input or output: the profile data type plus the closed set of an enum. */
interface ValueType {
  readonly type: InputDeclaration['type'];
  readonly values?: ReadonlyArray<string>;
}
const valueType = (declaration: { readonly type: InputDeclaration['type']; readonly values?: ReadonlyArray<string> }): ValueType =>
  declaration.values === undefined ? { type: declaration.type } : { type: declaration.type, values: declaration.values };
const columnName = (column: InputColumn): string => (typeof column === 'string' ? column : column.name);
/** feel.test.order and feel.test.range kinds: safe integers, one-currency money, local dates and UTC-normalized instants. */
const ORDERED_TYPES: ReadonlySet<string> = new Set(['integer', 'money-exact-decimal', 'local-date', 'instant']);

function decisionIdentity(model: DecisionModel): ModelDiagnostic[] {
  const out: Mutable[] = [];
  const add = (path: ModelPath, code: string, message: string) => out.push(locate(model, { path, code, message }));
  for (const [index, name] of duplicates(model.inputs.map((input) => input.name))) add(['inputs', index, 'name'], 'identity.duplicate-input', `Input ${name} is declared twice`);
  for (const [index, id] of duplicates(model.decisions.map((decision) => decision.id)))
    add(['decisions', index, 'id'], 'identity.duplicate-decision', `Decision id ${id} is already used`);
  const inputsByName = new Map<string, InputDeclaration>();
  for (const input of model.inputs) if (!inputsByName.has(input.name)) inputsByName.set(input.name, input);
  const decisionsById = new Map<string, DecisionTable>();
  for (const decision of model.decisions) if (!decisionsById.has(decision.id)) decisionsById.set(decision.id, decision);
  model.decisions.forEach((decision, index) => {
    const at = ['decisions', index] as const;
    const requires = new Set(decision.requires);
    // Column types: declared input facts, or outputs of required decisions (dmn.drg.acyclic data flow).
    const columns = new Map<string, ValueType | undefined>();
    for (const [column, name] of duplicates(decision.inputs.map(columnName))) add([...at, 'inputs', column], 'identity.duplicate-column', `Column ${name} is listed twice`);
    decision.inputs.forEach((column: InputColumn, columnIndex) => {
      const path = [...at, 'inputs', columnIndex] as const;
      if (typeof column === 'string') {
        const declared = inputsByName.get(column);
        if (declared === undefined) add(path, 'identity.unknown-input', `Input ${column} is not declared`);
        if (!columns.has(column)) columns.set(column, declared === undefined ? undefined : valueType(declared));
        return;
      }
      let type: ValueType | undefined;
      if (inputsByName.has(column.name)) add([...path, 'name'], 'identity.column-shadows-input', `Column ${column.name} reuses a declared input name`);
      if (!requires.has(column.decision)) {
        add([...path, 'decision'], 'identity.binding-not-required', `Column binds decision ${column.decision}, which this decision does not list in requires`);
      } else {
        const source = decisionsById.get(column.decision);
        const output = source?.outputs.find((entry) => entry.id === column.output);
        if (source !== undefined && source.id !== decision.id && output === undefined)
          add([...path, 'output'], 'identity.unknown-output', `Decision ${column.decision} declares no output ${column.output}`);
        if (output !== undefined && source?.id !== decision.id) type = valueType(output);
      }
      if (!columns.has(column.name)) columns.set(column.name, type);
    });
    const outputs = new Map<string, OutputDeclaration>();
    for (const output of decision.outputs) if (!outputs.has(output.id)) outputs.set(output.id, output);
    for (const [column, id] of duplicates(decision.outputs.map((output) => output.id)))
      add([...at, 'outputs', column, 'id'], 'identity.duplicate-output', `Output ${id} is declared twice`);
    for (const [rule, id] of duplicates(decision.rules.map((entry) => entry.id)))
      add([...at, 'rules', rule, 'id'], 'identity.duplicate-rule', `Rule id ${id} is already used in this decision`);

    // Literal typing (no cross-kind comparison), enum membership (feel.literal.enum) and one currency per money column.
    const currencies = new Map<string, string>();
    const literal = (path: ModelPath, value: LiteralValue, expected: ValueType | undefined, column: string | null, order: boolean) => {
      if (expected === undefined) return;
      if (value.type === 'null') {
        if (order) add(path, 'feel.null-endpoint', 'Order and range tests take non-null operands');
        return;
      }
      if (value.type !== expected.type) {
        add(path, 'type.mismatch', `Literal type ${value.type} differs from declared type ${expected.type}; values of different kinds are never compared`);
        return;
      }
      if (value.type === 'enum' && !(expected.values ?? []).includes(value.value))
        add([...path, 'value'], 'type.enum-member', `Enum literal ${value.value} is not a declared value`);
      if (value.type === 'money-exact-decimal' && column !== null) {
        const fixed = currencies.get(column);
        if (fixed === undefined) currencies.set(column, value.value.currency);
        else if (fixed !== value.value.currency) add([...path, 'value', 'currency'], 'money.mixed-currency-column', `Money column ${column} compares in ${fixed} only`);
      }
    };
    // Declared input fact operand (eq/ne operands and outputs): the input exists and has the expected type.
    const factOperand = (path: ModelPath, reference: FactReference, expected: ValueType, label: string): InputDeclaration | undefined => {
      const fact = inputsByName.get(reference.input);
      if (fact === undefined) {
        add([...path, 'input'], 'identity.unknown-input', `${label} references the undeclared fact ${reference.input}`);
        return undefined;
      }
      if (fact.type !== expected.type) {
        add([...path, 'input'], 'type.mismatch', `Fact ${fact.name} is ${fact.type} but ${label.toLowerCase()} expects ${expected.type}`);
        return undefined;
      }
      return fact;
    };
    const test = (path: ModelPath, entry: DecisionTest, column: string) => {
      const expected = columns.get(column);
      if (expected === undefined) return;
      switch (entry.op) {
        case 'any':
        case 'is-null':
          return;
        case 'eq':
        case 'ne':
          if (entry.value.type === 'fact') factOperand([...path, 'value'], entry.value, expected, 'Test');
          else literal([...path, 'value'], entry.value, expected, column, false);
          return;
        case 'in':
        case 'not-in':
          entry.values.forEach((value, item) => {
            literal([...path, 'values', item], value, expected, column, false);
          });
          return;
        case 'between':
        case 'not-between':
          if (!ORDERED_TYPES.has(expected.type)) {
            add([...path, 'op'], 'feel.order-unsupported-type', `Range tests apply to integer, money, local-date and instant columns, not ${expected.type}`);
            return;
          }
          literal([...path, 'min'], entry.min, expected, column, true);
          literal([...path, 'max'], entry.max, expected, column, true);
          return;
        default:
          if (!ORDERED_TYPES.has(expected.type)) {
            add([...path, 'op'], 'feel.order-unsupported-type', `Order tests apply to integer, money, local-date and instant columns, not ${expected.type}`);
            return;
          }
          literal([...path, 'value'], entry.value, expected, column, true);
      }
    };
    const assignments = (path: ModelPath, list: ReadonlyArray<{ readonly output: string; readonly value: ConstantOrFact }>, label: string) => {
      list.forEach((entry, entryIndex) => {
        const output = outputs.get(entry.output);
        if (output === undefined) {
          add([...path, entryIndex, 'output'], 'identity.unknown-output', `${label} assigns an undeclared output`);
          return;
        }
        const valuePath = [...path, entryIndex, 'value'];
        // The decision disposition is authored (sem.missing-unknown-not-permission): the outcome output takes a
        // non-null literal only (ADR 0013 D2), and a no-match default never authorizes (D1).
        if (output.id === 'outcome' && (entry.value.type === 'fact' || entry.value.type === 'null')) {
          add(valuePath, 'outcome.not-literal', 'The outcome output is an authored disposition literal, never a fact reference or null');
        }
        if (output.id === 'outcome' && label === 'Default' && entry.value.type === 'enum' && entry.value.value === 'permit') {
          add(valuePath, 'outcome.default-permit', 'A no-match default never authorizes: the default outcome cannot be permit');
        }
        if (entry.value.type !== 'fact') {
          literal(valuePath, entry.value, valueType(output), null, false);
          return;
        }
        const fact = factOperand(valuePath, entry.value, valueType(output), `Output ${output.id}`);
        if (fact === undefined) return;
        const allowed: ReadonlyArray<string> = output.values ?? [];
        const outside = (fact.values ?? []).filter((value) => !allowed.includes(value));
        if (outside.length > 0) add([...valuePath, 'input'], 'type.enum-subset', `Enum fact ${fact.name} has values outside output ${output.id}: ${outside.join(', ')}`);
      });
      for (const [entryIndex, id] of duplicates(list.map((entry) => entry.output)))
        add([...path, entryIndex, 'output'], 'identity.duplicate-assignment', `Output ${id} is assigned twice`);
    };
    decision.rules.forEach((rule, ruleIndex) => {
      rule.when.forEach((entry, entryIndex) => {
        const path = [...at, 'rules', ruleIndex, 'when', entryIndex] as const;
        if (!columns.has(entry.input)) add([...path, 'input'], 'identity.unknown-input', 'Rule tests an input that is not a column of this decision');
        else test([...path, 'test'], entry.test, entry.input);
      });
      assignments([...at, 'rules', ruleIndex, 'then'], rule.then, 'Rule');
    });
    if (decision.noMatch.kind === 'default') assignments([...at, 'noMatch', 'then'], decision.noMatch.then, 'Default');
    decision.requires.forEach((id, dependency) => {
      if (!decisionsById.has(id) || id === decision.id) add([...at, 'requires', dependency], 'identity.unknown-dependency', 'Dependency must name another decision in this model');
    });
  });
  const graph = new Map<string, ReadonlyArray<string>>(model.decisions.map((decision) => [decision.id, decision.requires]));
  const cycle = dependencyCycles(graph);
  const depth = new Map<string, number>();
  const measure = (id: string): number => {
    if (cycle.has(id)) return Number.POSITIVE_INFINITY;
    const known = depth.get(id);
    if (known !== undefined) return known;
    const below = (graph.get(id) ?? []).filter((next) => graph.has(next) && next !== id).map(measure);
    const levels = 1 + Math.max(0, ...below);
    depth.set(id, levels);
    return levels;
  };
  const maxDepth = MODEL_BOUNDS['decision.drg.maxDependencyDepth'];
  model.decisions.forEach((decision, index) => {
    if (cycle.has(decision.id)) add(['decisions', index, 'requires'], 'identity.dependency-cycle', 'Decision dependencies must be acyclic');
    else if (!Number.isFinite(measure(decision.id))) add(['decisions', index, 'requires'], 'identity.depends-on-cycle', 'Decision depends on a cyclic decision');
    else if (measure(decision.id) > maxDepth)
      add(['decisions', index, 'requires'], 'bounds.dependency-depth', `Decision dependency depth exceeds the profile bound of ${maxDepth}`);
  });
  walkTemporalLiterals(model, [], add);
  return out;
}

export function validateWorkflowModel(value: unknown): ModelValidation<WorkflowModel> {
  if (!workflowSchema(value)) return { status: 'invalid', diagnostics: schemaDiagnostics(value, workflowSchema.errors) };
  const diagnostics = workflowIdentity(value);
  return diagnostics.length === 0 ? { status: 'valid', model: value } : { status: 'invalid', diagnostics };
}

export function validateDecisionModel(value: unknown): ModelValidation<DecisionModel> {
  if (!decisionSchema(value)) return { status: 'invalid', diagnostics: schemaDiagnostics(value, decisionSchema.errors) };
  const diagnostics = decisionIdentity(value);
  return diagnostics.length === 0 ? { status: 'valid', model: value } : { status: 'invalid', diagnostics };
}

/** Optimistic concurrency for draft saves: the submitted base must equal the current head. */
export function checkBaseRevision(
  model: { readonly baseRevision: number | null },
  currentRevision: number | null,
): { readonly status: 'current' } | { readonly status: 'stale'; readonly expected: number | null; readonly current: number | null } {
  return model.baseRevision === currentRevision ? { status: 'current' } : { status: 'stale', expected: model.baseRevision, current: currentRevision };
}
