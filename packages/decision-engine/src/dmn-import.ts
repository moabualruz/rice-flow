// DMN 1.5 XML import for the bounded profile. This is the profile validator for interchange: every
// element, attribute, type and FEEL entry outside the accepted subset is rejected with a stable code
// (unsupported content is never dropped or converted). DMNDI layout is recognized and kept apart from
// semantics. The same function filters the conformance corpus, so the gating denominator is tied to
// the code that guards activation.
import { parseInstant } from '@moabualruz/rice-flow-model';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { type FeelEndpoint, type FeelPositive, FeelSubsetError, parseInputExpression, parseOutputEntry, parseUnaryTests } from './feel.js';
import {
  ADAPTER_BOUNDS,
  AUTHORED_OUTCOMES,
  BOUNDS,
  DMN15_FEEL_NS,
  DMN15_MODEL_NS,
  isOutcomeColumn,
  LAYOUT_NAMESPACES,
  OUTCOME_OUTPUT,
  outcomeColumnProblem,
  PROFILE,
} from './profile.js';
import type { BoundedRelease, Cell, Column, DecisionTable, Diagnostic, FieldType, InputDecl, Operand, OutputColumn, Positive, Ref, Rule, ScalarKind, Value } from './types.js';

export type ImportResult =
  | { readonly status: 'valid'; readonly release: BoundedRelease; readonly ignored: { readonly layoutElements: number; readonly vendorAttributes: number } }
  | { readonly status: 'rejected'; readonly diagnostics: ReadonlyArray<Diagnostic> };

const OTHER_DMN_NAMESPACES: Record<string, string> = {
  'http://www.omg.org/spec/DMN/20151101/dmn.xsd': '1.1',
  'http://www.omg.org/spec/DMN/20180521/MODEL/': '1.2',
  'https://www.omg.org/spec/DMN/20191111/MODEL/': '1.3',
  'https://www.omg.org/spec/DMN/20211108/MODEL/': '1.4',
  'https://www.omg.org/spec/DMN/20240513/MODEL/': '1.6',
};

const OUT_OF_PROFILE_ELEMENTS: Record<string, string> = {
  businessKnowledgeModel: 'dmn.bkm',
  decisionService: 'dmn.decision-service',
  import: 'dmn.import',
  knowledgeSource: 'dmn.knowledge-source',
  textAnnotation: 'dmn.artifact',
  association: 'dmn.artifact',
  group: 'dmn.artifact',
  elementCollection: 'dmn.artifact',
  performanceIndicator: 'dmn.artifact',
  organizationUnit: 'dmn.artifact',
};

const BOXED_EXPRESSIONS = new Set(['literalExpression', 'context', 'invocation', 'relation', 'list', 'functionDefinition', 'conditional', 'filter', 'for', 'some', 'every']);
const HIT_POLICIES = new Set(['UNIQUE', 'FIRST', 'PRIORITY', 'ANY', 'COLLECT', 'RULE ORDER', 'OUTPUT ORDER']);
const BUILTIN_TYPES: Record<string, ScalarKind | 'unsupported'> = {
  string: 'string',
  number: 'integer',
  boolean: 'boolean',
  date: 'local-date',
  'date and time': 'instant',
  dateTime: 'instant',
  time: 'unsupported',
  'days and time duration': 'unsupported',
  dayTimeDuration: 'unsupported',
  'years and months duration': 'unsupported',
  yearMonthDuration: 'unsupported',
  duration: 'unsupported',
  context: 'unsupported',
  list: 'unsupported',
  Any: 'unsupported',
  function: 'unsupported',
  range: 'unsupported',
};
const ORDERED: ReadonlySet<ScalarKind> = new Set(['integer', 'money', 'local-date', 'instant']);

type XNode = { readonly [key: string]: unknown };
const TEXT = '#text';
const ATTRS = '@attrs';

class Rejected extends Error {}

interface Ctx {
  readonly diagnostics: Diagnostic[];
  readonly prefix: string;
  readonly namespaces: ReadonlyMap<string, string>;
  readonly modelNamespace: string;
  layoutElements: number;
  vendorAttributes: number;
}

function reject(ctx: Ctx, code: string, message: string, extra: Partial<Diagnostic> = {}): void {
  if (ctx.diagnostics.length < BOUNDS.maxDiagnostics) ctx.diagnostics.push({ code, severity: 'error', message, ...extra });
}

const attrsOf = (node: XNode): Record<string, string> => (node[ATTRS] as Record<string, string> | undefined) ?? {};
const textOf = (node: XNode): string => (typeof node[TEXT] === 'string' ? (node[TEXT] as string) : '');

/** Children in the DMN namespace, by local name; foreign children are reported by the caller. */
/** Elements DMN allows more than once in one parent; every other element is single-valued. */
const REPEATABLE = new Set(['itemDefinition', 'inputData', 'decision', 'informationRequirement', 'itemComponent', 'input', 'output', 'rule', 'inputEntry', 'outputEntry']);
/** Elements whose content is text only. */
const TEXT_ONLY = new Set(['text', 'typeRef']);

function children(ctx: Ctx, node: XNode, at: string, allowed: ReadonlyArray<string>, extra: Partial<Diagnostic> = {}): Map<string, XNode[]> {
  const out = new Map<string, XNode[]>();
  if (textOf(node).trim() !== '') reject(ctx, 'xml.stray-text', `Text content in ${at} is outside the DMN structure`, extra);
  for (const [key, value] of Object.entries(node)) {
    if (key === ATTRS || key === TEXT) continue;
    const colon = key.indexOf(':');
    const prefix = colon < 0 ? '' : key.slice(0, colon);
    const local = colon < 0 ? key : key.slice(colon + 1);
    const items = value as XNode[];
    if (prefix !== ctx.prefix) {
      const ns = ctx.namespaces.get(prefix);
      if (ns !== undefined && LAYOUT_NAMESPACES.includes(ns) && at === 'definitions' && local === 'DMNDI') {
        ctx.layoutElements += items.length;
        continue;
      }
      reject(ctx, 'xml.foreign-element', `Element ${key} is outside the DMN 1.5 model namespace`, extra);
      continue;
    }
    if (local === 'extensionElements') {
      if (items.some((item) => Object.keys(item).some((k) => k !== ATTRS && k !== TEXT) || textOf(item).trim() !== '')) {
        reject(ctx, 'xml.extension-elements', 'Vendor extension elements would be lost and are rejected', extra);
      }
      continue;
    }
    if (['description', 'question', 'allowedAnswers', 'annotation', 'annotationEntry'].includes(local)) continue;
    if (!allowed.includes(local)) {
      const code =
        (Object.hasOwn(OUT_OF_PROFILE_ELEMENTS, local) ? OUT_OF_PROFILE_ELEMENTS[local] : undefined) ??
        (BOXED_EXPRESSIONS.has(local) ? 'dmn.boxed-expression' : 'xml.unknown-element');
      reject(ctx, code, `Element ${local} in ${at} is outside the bounded decision profile`, extra);
      continue;
    }
    if (items.length > 1 && !REPEATABLE.has(local)) {
      reject(ctx, 'xml.duplicate-element', `Element ${local} occurs more than once in ${at}`, extra);
      continue;
    }
    if (TEXT_ONLY.has(local) && items.some((item) => Object.keys(item).some((k) => k !== ATTRS && k !== TEXT))) {
      reject(ctx, 'xml.mixed-content', `Element ${local} in ${at} must contain text only`, extra);
      continue;
    }
    out.set(local, items);
  }
  return out;
}

function checkAttributes(ctx: Ctx, node: XNode, at: string, allowed: ReadonlyArray<string>, extra: Partial<Diagnostic> = {}): Record<string, string> {
  const attrs = attrsOf(node);
  for (const key of Object.keys(attrs)) {
    if (key.startsWith('xmlns')) {
      if (at !== 'definitions') reject(ctx, 'xml.namespace-redeclared', 'Namespace declarations are accepted only on definitions', extra);
      continue;
    }
    if (key.includes(':')) {
      const ns = ctx.namespaces.get(key.slice(0, key.indexOf(':')));
      if (ns === undefined) reject(ctx, 'xml.undeclared-prefix', `Attribute ${key} uses an undeclared namespace prefix`, extra);
      else if (ns === DMN15_MODEL_NS) reject(ctx, 'xml.unknown-attribute', `DMN attributes are unqualified; ${key} is outside the profile`, extra);
      else ctx.vendorAttributes++;
      continue;
    }
    if (!allowed.includes(key)) reject(ctx, 'xml.unknown-attribute', `Attribute ${key} on ${at} is outside the profile`, extra);
  }
  return attrs;
}

type ItemType = { readonly kind: 'scalar'; readonly type: FieldType } | { readonly kind: 'struct'; readonly components: ReadonlyMap<string, ItemType> };

function stringSet(ctx: Ctx, source: string, at: string, extra: Partial<Diagnostic>): ReadonlyArray<string> | undefined {
  try {
    const parsed = parseUnaryTests(source, []);
    if (parsed.kind === 'tests' && !parsed.negated && parsed.tests.every((test) => test.op === 'eq' && test.endpoint.kind === 'string')) {
      return parsed.tests.map((test) => (test as { endpoint: { v: string } }).endpoint.v);
    }
    reject(ctx, 'type.constraint-unsupported', `${at} constraints other than closed string lists are outside the profile`, extra);
  } catch (error) {
    reject(ctx, error instanceof FeelSubsetError ? error.code : 'feel.syntax', `${at}: ${(error as Error).message}`, extra);
  }
  return undefined;
}

function typeResolver(ctx: Ctx, items: ReadonlyArray<XNode>) {
  const byName = new Map<string, XNode>();
  for (const item of items) {
    const name = attrsOf(item).name;
    if (name === undefined) {
      reject(ctx, 'dmn.missing-name', 'itemDefinition without a name');
      continue;
    }
    if (byName.has(name)) reject(ctx, 'dmn.duplicate-name', `itemDefinition ${name} is declared twice`);
    byName.set(name, item);
  }
  const cache = new Map<string, ItemType | null | undefined>();
  const builtin = (ref: string, extra: Partial<Diagnostic>): ItemType | null | 'none' => {
    if (!Object.hasOwn(BUILTIN_TYPES, ref)) return 'none';
    const kind = BUILTIN_TYPES[ref] as ScalarKind | 'unsupported';
    if (kind === 'unsupported') {
      reject(ctx, 'type.unsupported', `Type ${ref} is outside the profile data types`, extra);
      return null;
    }
    return { kind: 'scalar', type: { kind } };
  };
  const strip = (ref: string, extra: Partial<Diagnostic>): string | null => {
    const colon = ref.indexOf(':');
    if (colon < 0) return ref.trim();
    const ns = ctx.namespaces.get(ref.slice(0, colon));
    if (ns === DMN15_FEEL_NS || ns === ctx.modelNamespace) return ref.slice(colon + 1).trim();
    reject(ctx, 'dmn.import', `Type reference ${ref} points outside this model`, extra);
    return null;
  };
  const resolveItem = (name: string, depth: number, extra: Partial<Diagnostic>): ItemType | null => {
    if (cache.has(name)) {
      const known = cache.get(name);
      if (known === undefined) {
        reject(ctx, 'type.cycle', `Item definition ${name} refers to itself`, extra);
        return null;
      }
      return known;
    }
    if (depth > ADAPTER_BOUNDS.maxItemDepth) {
      reject(ctx, 'type.too-deep', `Item definition nesting exceeds ${ADAPTER_BOUNDS.maxItemDepth}`, extra);
      return null;
    }
    const node = byName.get(name);
    if (node === undefined) {
      reject(ctx, 'type.unknown', `Unknown type reference ${name}`, extra);
      return null;
    }
    cache.set(name, undefined);
    const result = itemType(node, 'itemDefinition', depth, extra);
    cache.set(name, result);
    return result;
  };
  const resolve = (ref: string | undefined, extra: Partial<Diagnostic>, depth = 0): ItemType | null => {
    if (ref === undefined || ref.trim() === '') {
      reject(ctx, 'type.missing', 'A typeRef is required for every typed element in the profile', extra);
      return null;
    }
    const local = strip(ref, extra);
    if (local === null) return null;
    if (byName.has(local)) return resolveItem(local, depth + 1, extra);
    const fromBuiltin = builtin(local, extra);
    if (fromBuiltin !== 'none') return fromBuiltin;
    reject(ctx, 'type.unknown', `Unknown type reference ${local}`, extra);
    return null;
  };
  const itemType = (node: XNode, at: string, depth: number, extra: Partial<Diagnostic>): ItemType | null => {
    const attrs = checkAttributes(ctx, node, at, ['id', 'name', 'label', 'isCollection', 'typeLanguage'], extra);
    if (attrs.isCollection === 'true') {
      reject(ctx, 'type.collection', 'Collections are outside the profile data types', extra);
      return null;
    }
    const kids = children(ctx, node, at, ['typeRef', 'itemComponent', 'allowedValues', 'typeConstraint', 'functionItem'], extra);
    if (kids.has('functionItem')) {
      reject(ctx, 'type.unsupported', 'Function item types are outside the profile', extra);
      return null;
    }
    if (kids.has('typeConstraint')) {
      reject(ctx, 'type.constraint-unsupported', 'Type constraints are outside the profile', extra);
      return null;
    }
    const components = kids.get('itemComponent') ?? [];
    if (components.length > 0) {
      if (kids.has('typeRef')) {
        reject(ctx, 'type.unsupported', 'An item definition cannot be both simple and structured', extra);
        return null;
      }
      const map = new Map<string, ItemType>();
      for (const component of components) {
        const componentName = attrsOf(component).name;
        if (componentName === undefined || map.has(componentName)) {
          reject(ctx, 'dmn.duplicate-name', 'Item components need unique names', extra);
          return null;
        }
        const resolved = itemType(component, 'itemComponent', depth + 1, extra);
        if (resolved === null) return null;
        map.set(componentName, resolved);
      }
      return { kind: 'struct', components: map };
    }
    const typeRef = kids.get('typeRef')?.[0];
    const base = resolve(typeRef === undefined ? undefined : textOf(typeRef), extra, depth);
    if (base === null) return null;
    const allowedNode = kids.get('allowedValues')?.[0];
    if (allowedNode === undefined) return base;
    if (base.kind !== 'scalar' || base.type.kind !== 'string') {
      reject(ctx, 'type.constraint-unsupported', 'allowedValues are supported only as closed string sets', extra);
      return null;
    }
    const textNode = children(ctx, allowedNode, 'allowedValues', ['text'], extra).get('text')?.[0];
    const allowed = stringSet(ctx, textNode === undefined ? '' : textOf(textNode), 'allowedValues', extra);
    return allowed === undefined ? null : { kind: 'scalar', type: { kind: 'enum', allowed } };
  };
  return { resolve };
}

const sameType = (a: FieldType, b: FieldType): boolean => {
  const base = (k: ScalarKind) => (k === 'enum' ? 'string' : k);
  return base(a.kind) === base(b.kind);
};

function literalValue(literal: Exclude<FeelEndpoint, { kind: 'path' }>): Value {
  switch (literal.kind) {
    case 'string':
      return { t: 'string', v: literal.v };
    case 'integer':
      return { t: 'integer', v: literal.v };
    case 'boolean':
      return { t: 'boolean', v: literal.v };
    case 'null':
      return { t: 'null' };
    case 'date':
      return { t: 'local-date', v: literal.v };
    case 'instant': {
      const ms = parseInstant(literal.v) as number;
      return { t: 'instant', ms, iso: new Date(ms).toISOString() };
    }
  }
}

const literalKind = (value: Value): ScalarKind | 'null' => (value.t === 'null' ? 'null' : value.t === 'string' ? 'string' : value.t);

interface Scope {
  readonly names: ReadonlyArray<string>;
  /** Resolves a path to a reference and its type, or reports why it cannot. */
  readonly resolve: (segments: ReadonlyArray<string>, extra: Partial<Diagnostic>) => { ref: Ref; type: FieldType } | null;
}

function operand(ctx: Ctx, scope: Scope, endpoint: FeelEndpoint, expected: FieldType, extra: Partial<Diagnostic>): Operand | null {
  if (endpoint.kind === 'path') {
    const resolved = scope.resolve(endpoint.segments, extra);
    if (resolved === null) return null;
    if (!sameType(resolved.type, expected)) {
      reject(ctx, 'type.mismatch', 'Fact reference type differs from the column or output type', extra);
      return null;
    }
    return { kind: 'ref', ref: resolved.ref };
  }
  const value = literalValue(endpoint);
  const kind = literalKind(value);
  if (kind !== 'null' && !sameType({ kind }, expected)) {
    reject(ctx, 'type.mismatch', 'Literal type differs from the declared type', extra);
    return null;
  }
  if (value.t === 'string' && expected.allowed !== undefined && !expected.allowed.includes(value.v)) {
    reject(ctx, 'type.enum-member', 'Literal is not a member of the closed value set', extra);
    return null;
  }
  return { kind: 'literal', value };
}

function cell(ctx: Ctx, scope: Scope, text: string, column: Column, extra: Partial<Diagnostic>): Cell | null {
  let parsed: ReturnType<typeof parseUnaryTests>;
  try {
    parsed = parseUnaryTests(text, scope.names);
  } catch (error) {
    reject(ctx, error instanceof FeelSubsetError ? error.code : 'feel.syntax', (error as Error).message, extra);
    return null;
  }
  if (parsed.kind === 'any') return { kind: 'any' };
  const tests: Positive[] = [];
  for (const test of parsed.tests as FeelPositive[]) {
    if (test.op !== 'eq' && !ORDERED.has(column.type.kind)) {
      reject(ctx, 'feel.order-unsupported-type', 'Order and range tests apply only to integer, money, date and instant values', extra);
      return null;
    }
    if (test.op !== 'eq' && (test.op === 'range' ? test.low.kind === 'path' || test.high.kind === 'path' : test.endpoint.kind === 'path')) {
      reject(ctx, 'feel.order-fact-operand', 'Order and range tests take typed literal operands; facts are compared by equality only', extra);
      return null;
    }
    if (test.op === 'range') {
      const low = operand(ctx, scope, test.low, column.type, extra);
      const high = operand(ctx, scope, test.high, column.type, extra);
      if (low === null || high === null) return null;
      if ((low.kind === 'literal' && low.value.t === 'null') || (high.kind === 'literal' && high.value.t === 'null')) {
        reject(ctx, 'feel.null-endpoint', 'Range endpoints cannot be null', extra);
        return null;
      }
      tests.push({ op: 'range', low, high, lowClosed: test.lowClosed, highClosed: test.highClosed });
    } else {
      const value = operand(ctx, scope, test.endpoint, column.type, extra);
      if (value === null) return null;
      if (test.op !== 'eq' && value.kind === 'literal' && value.value.t === 'null') {
        reject(ctx, 'feel.null-endpoint', 'Order tests cannot compare with null', extra);
        return null;
      }
      tests.push(test.op === 'eq' ? { op: 'eq', operand: value } : { op: test.op, operand: value });
    }
  }
  return { kind: 'tests', negated: parsed.negated, tests };
}

/** Imports DMN 1.5 XML into the bounded release model, or rejects it with every finding. */
export function importDmnXml(xml: string): ImportResult {
  const diagnostics: Diagnostic[] = [];
  const early = (code: string, message: string): ImportResult => ({ status: 'rejected', diagnostics: [{ code, severity: 'error', message }] });
  if (typeof xml !== 'string') return early('xml.malformed', 'DMN XML must be text');
  if (Buffer.byteLength(xml, 'utf8') > BOUNDS.maxXmlBytes) return early('xml.too-large', `DMN XML exceeds ${BOUNDS.maxXmlBytes} bytes`);
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) return early('xml.doctype', 'Document type declarations and entities are rejected before parsing');
  const valid = XMLValidator.validate(xml);
  if (valid !== true) return early('xml.malformed', 'DMN XML is not well formed');
  let document: Record<string, unknown>;
  try {
    document = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: '',
      attributesGroupName: ATTRS,
      textNodeName: TEXT,
      alwaysCreateTextNode: true,
      removeNSPrefix: false,
      isArray: (_name, _path, _leaf, isAttribute) => !isAttribute,
      processEntities: true,
      htmlEntities: false,
      parseTagValue: false,
      parseAttributeValue: false,
      trimValues: false,
      ignoreDeclaration: true,
      ignorePiTags: true,
      commentPropName: false,
    }).parse(xml) as Record<string, unknown>;
  } catch {
    return early('xml.malformed', 'DMN XML could not be parsed');
  }
  const rootKeys = Object.keys(document).filter((key) => key !== TEXT);
  const rootKey = rootKeys.find((key) => key === 'definitions' || key.endsWith(':definitions'));
  if (rootKeys.length !== 1 || rootKey === undefined) return early('xml.root', 'The root element must be DMN definitions');
  const definitions = (document[rootKey] as XNode[])[0] as XNode;
  const prefix = rootKey.includes(':') ? rootKey.slice(0, rootKey.indexOf(':')) : '';
  const rootAttrs = attrsOf(definitions);
  const namespaces = new Map<string, string>();
  for (const [key, value] of Object.entries(rootAttrs)) {
    if (key === 'xmlns') namespaces.set('', value);
    else if (key.startsWith('xmlns:')) namespaces.set(key.slice(6), value);
  }
  const rootNs = namespaces.get(prefix);
  if (rootNs !== DMN15_MODEL_NS) {
    const version = rootNs !== undefined && Object.hasOwn(OTHER_DMN_NAMESPACES, rootNs) ? OTHER_DMN_NAMESPACES[rootNs] : undefined;
    return early(
      version ? 'xml.dmn-version' : 'xml.namespace',
      version ? `DMN ${version} models are outside the DMN 1.5 profile` : 'The root element is not in the DMN 1.5 model namespace',
    );
  }
  const ctx: Ctx = { diagnostics, prefix, namespaces, modelNamespace: rootAttrs.namespace ?? '', layoutElements: 0, vendorAttributes: 0 };
  checkAttributes(ctx, definitions, 'definitions', ['id', 'name', 'namespace', 'exporter', 'exporterVersion', 'expressionLanguage', 'typeLanguage', 'label']);
  for (const key of ['expressionLanguage', 'typeLanguage']) {
    if (rootAttrs[key] !== undefined && rootAttrs[key] !== DMN15_FEEL_NS) reject(ctx, 'dmn.expression-language', `${key} must be FEEL 1.5`);
  }
  const top = children(ctx, definitions, 'definitions', ['itemDefinition', 'inputData', 'decision']);
  const types = typeResolver(ctx, top.get('itemDefinition') ?? []);

  // Inputs: every inputData is typed; structured inputs declare one leaf per scalar component path.
  const inputs: InputDecl[] = [];
  const inputDataById = new Map<string, { name: string; type: ItemType }>();
  const topNames = new Set<string>();
  for (const node of top.get('inputData') ?? []) {
    const attrs = checkAttributes(ctx, node, 'inputData', ['id', 'name', 'label']);
    const name = attrs.name;
    const extra = { input: name ?? '(unnamed)' };
    if (name === undefined) {
      reject(ctx, 'dmn.missing-name', 'inputData without a name');
      continue;
    }
    if (topNames.has(name)) reject(ctx, 'dmn.duplicate-name', `Name ${name} is declared twice`, extra);
    topNames.add(name);
    const variable = children(ctx, node, 'inputData', ['variable'], extra).get('variable')?.[0];
    if (variable === undefined) {
      reject(ctx, 'type.missing', `inputData ${name} needs a typed variable`, extra);
      continue;
    }
    const variableAttrs = checkAttributes(ctx, variable, 'variable', ['id', 'name', 'typeRef', 'label'], extra);
    const type = types.resolve(variableAttrs.typeRef, extra);
    if (type === null) continue;
    inputDataById.set(attrs.id ?? name, { name, type });
    const leaves = (item: ItemType, path: string[]) => {
      if (item.kind === 'scalar') {
        inputs.push({ name: path.join('.'), path, type: item.type, required: true, nullable: false, unknown: 'hold' });
        return;
      }
      for (const [component, child] of item.components) leaves(child, [...path, component]);
    };
    leaves(type, [name]);
  }
  if (inputs.length > BOUNDS.maxInputData) reject(ctx, 'bounds.inputs', `Release declares more than ${BOUNDS.maxInputData} input facts`);
  for (const input of inputs)
    if (input.name.length > BOUNDS.maxFactPathChars) reject(ctx, 'bounds.fact-path', `Fact path exceeds ${BOUNDS.maxFactPathChars} characters`, { input: input.name });

  // Decisions: first pass collects names, ids and output shapes so references resolve in any order.
  interface Pending {
    node: XNode;
    id: string;
    name: string;
    requiresInputs: string[];
    requiresDecisions: string[];
    table: XNode | null;
    variableType: ItemType | null;
  }
  const pending: Pending[] = [];
  const decisionNodes = top.get('decision') ?? [];
  if (decisionNodes.length === 0) reject(ctx, 'dmn.no-decision', 'The model has no decision');
  if (decisionNodes.length > BOUNDS.maxDecisions) reject(ctx, 'bounds.decisions', `Release has more than ${BOUNDS.maxDecisions} decisions`);
  const decisionIds = new Set<string>();
  for (const node of decisionNodes) {
    const attrs = checkAttributes(ctx, node, 'decision', ['id', 'name', 'label']);
    const name = attrs.name;
    if (name === undefined) {
      reject(ctx, 'dmn.missing-name', 'decision without a name');
      continue;
    }
    const id = attrs.id ?? name;
    const extra = { decisionId: id };
    if (topNames.has(name)) reject(ctx, 'dmn.duplicate-name', `Name ${name} is declared twice`, extra);
    if (decisionIds.has(id)) reject(ctx, 'dmn.duplicate-id', `Decision id ${id} is declared twice`, extra);
    topNames.add(name);
    decisionIds.add(id);
    const kids = children(ctx, node, 'decision', ['variable', 'informationRequirement', 'decisionTable', 'knowledgeRequirement', 'authorityRequirement'], extra);
    if (kids.has('knowledgeRequirement')) reject(ctx, 'dmn.bkm', 'Business knowledge model requirements are outside the profile', extra);
    if (kids.has('authorityRequirement')) reject(ctx, 'dmn.knowledge-source', 'Authority requirements are outside the profile', extra);
    const requiresInputs: string[] = [];
    const requiresDecisions: string[] = [];
    for (const requirement of kids.get('informationRequirement') ?? []) {
      checkAttributes(ctx, requirement, 'informationRequirement', ['id', 'label'], extra);
      const req = children(ctx, requirement, 'informationRequirement', ['requiredInput', 'requiredDecision'], extra);
      for (const [kind, list] of [
        ['input', req.get('requiredInput') ?? []],
        ['decision', req.get('requiredDecision') ?? []],
      ] as const) {
        for (const item of list) {
          const href = checkAttributes(ctx, item, `required${kind}`, ['href'], extra).href ?? '';
          if (!href.startsWith('#')) {
            reject(ctx, 'dmn.import', `Requirement ${href} points outside this model`, extra);
            continue;
          }
          (kind === 'input' ? requiresInputs : requiresDecisions).push(href.slice(1));
        }
      }
    }
    const tables = kids.get('decisionTable') ?? [];
    if (tables.length === 0 && ![...kids.keys()].some((key) => BOXED_EXPRESSIONS.has(key))) reject(ctx, 'dmn.no-decision-logic', `Decision ${name} has no decision table`, extra);
    if (tables.length > 1) reject(ctx, 'dmn.boxed-expression', 'A decision holds exactly one decision table', extra);
    const variable = kids.get('variable')?.[0];
    let variableType: ItemType | null = null;
    if (variable !== undefined) {
      const variableAttrs = checkAttributes(ctx, variable, 'variable', ['id', 'name', 'typeRef', 'label'], extra);
      if (variableAttrs.name !== undefined && variableAttrs.name !== name) reject(ctx, 'dmn.variable-name', 'Decision variable name must equal the decision name', extra);
      if (variableAttrs.typeRef !== undefined) variableType = types.resolve(variableAttrs.typeRef, extra);
    }
    pending.push({ node, id, name, requiresInputs, requiresDecisions, table: tables[0] ?? null, variableType });
  }

  const byId = new Map(pending.map((p) => [p.id, p]));
  const decisionOutputs = new Map<string, OutputColumn[]>();
  const contextResults = new Set<string>();
  const decisions: DecisionTable[] = [];

  // Output shapes first (needed by downstream references).
  const outputShape = (p: Pending): OutputColumn[] | null => {
    if (decisionOutputs.has(p.id)) return decisionOutputs.get(p.id) ?? null;
    if (p.table === null) return null;
    const extra = { decisionId: p.id };
    const kids = children(ctx, p.table, 'decisionTable', ['input', 'output', 'rule'], extra);
    const outputs: OutputColumn[] = [];
    const outputNodes = kids.get('output') ?? [];
    for (const node of outputNodes) {
      const attrs = checkAttributes(ctx, node, 'output', ['id', 'name', 'typeRef', 'label'], extra);
      const name = attrs.name ?? (outputNodes.length === 1 ? p.name : undefined);
      if (name === undefined) {
        reject(ctx, 'dmn.missing-name', 'Outputs of a multi-output table need names', extra);
        continue;
      }
      // XML id is a document identity; name is the FEEL/decision output key. Compile the key into both
      // semantic fields so generated unique XML ids remain interchangeable. The reserved raw id outcome
      // may not hide a disposition under another name (the original D1/D2 bypass).
      const id = name;
      const problem = attrs.id === OUTCOME_OUTPUT ? outcomeColumnProblem([{ id: attrs.id, name }]) : null;
      if (problem !== null) {
        reject(ctx, problem.code, problem.message, extra);
        continue;
      }
      const typeRef = attrs.typeRef;
      if (typeRef === undefined && p.variableType !== null) {
        const fromVariable = outputNodes.length === 1 ? p.variableType : p.variableType.kind === 'struct' ? p.variableType.components.get(name) : undefined;
        if (fromVariable?.kind === 'scalar') {
          outputs.push({ id, name, type: fromVariable.type });
          continue;
        }
      }
      const resolved = types.resolve(typeRef, extra);
      if (resolved === null) continue;
      if (resolved.kind !== 'scalar') {
        reject(ctx, 'type.unsupported', 'Structured output columns are outside the profile', extra);
        continue;
      }
      let type = resolved.type;
      const valuesNode = children(ctx, node, 'output', ['outputValues', 'defaultOutputEntry'], extra).get('outputValues')?.[0];
      if (valuesNode !== undefined) {
        if (type.kind !== 'string' && type.kind !== 'enum') {
          reject(ctx, 'type.constraint-unsupported', 'outputValues are supported only as closed string sets', extra);
          continue;
        }
        const text = children(ctx, valuesNode, 'outputValues', ['text'], extra).get('text')?.[0];
        const allowed = stringSet(ctx, text === undefined ? '' : textOf(text), 'outputValues', extra);
        if (allowed === undefined) continue;
        type = { kind: 'enum', allowed };
      }
      outputs.push({ id, name, type });
    }
    if (outputs.length !== outputNodes.length) return null;
    if (outputs.length === 0) {
      reject(ctx, 'dmn.no-output', 'A decision table needs at least one output', extra);
      return null;
    }
    if (outputs.length > BOUNDS.maxOutputColumns) reject(ctx, 'bounds.output-columns', `Table exceeds ${BOUNDS.maxOutputColumns} output columns`, extra);
    const problem = outcomeColumnProblem(outputs);
    if (problem !== null) reject(ctx, problem.code, problem.message, extra);
    if (new Set(outputs.map((o) => o.name)).size !== outputs.length) reject(ctx, 'dmn.duplicate-name', 'Output names must be unique', extra);
    // Decision variable type must agree with the table outputs (a scalar type on a multi-output table is rejected).
    if (p.variableType !== null) {
      const only = outputs[0] as OutputColumn;
      const single = outputs.length === 1 && p.variableType.kind === 'struct' && p.variableType.components.size === 1 ? p.variableType.components.get(only.name) : undefined;
      if (single !== undefined) {
        if (single.kind !== 'scalar' || !sameType(single.type, only.type))
          reject(ctx, 'dmn.variable-type-mismatch', 'Decision variable component differs from its single output type', extra);
        contextResults.add(p.id);
      } else if (outputs.length === 1) {
        if (p.variableType.kind !== 'scalar' || !sameType(p.variableType.type, only.type))
          reject(ctx, 'dmn.variable-type-mismatch', 'Decision variable type differs from its single output type', extra);
      } else if (
        p.variableType.kind !== 'struct' ||
        p.variableType.components.size !== outputs.length ||
        outputs.some((o) => {
          const c = (p.variableType as { components: ReadonlyMap<string, ItemType> }).components.get(o.name);
          return c?.kind !== 'scalar' || !sameType(c.type, o.type);
        })
      ) {
        reject(ctx, 'dmn.variable-type-mismatch', 'Multi-output decision variable type must list exactly the output columns', extra);
      }
    }
    decisionOutputs.set(p.id, outputs);
    return outputs;
  };
  for (const p of pending) outputShape(p);

  const inputByName = new Map(inputs.map((input) => [input.name, input]));
  for (const p of pending) {
    if (p.table === null) continue;
    const extra = { decisionId: p.id };
    const tableAttrs = checkAttributes(ctx, p.table, 'decisionTable', ['id', 'label', 'hitPolicy', 'aggregation', 'preferredOrientation', 'outputLabel', 'typeRef'], extra);
    const hitPolicy = tableAttrs.hitPolicy ?? 'UNIQUE';
    if (!HIT_POLICIES.has(hitPolicy)) {
      reject(ctx, 'dmn.hit-policy-invalid', `Unknown hit policy ${hitPolicy}`, extra);
      continue;
    }
    if (hitPolicy !== 'UNIQUE' && hitPolicy !== 'FIRST') {
      reject(ctx, 'dmn.hit-policy', `Hit policy ${hitPolicy} is outside the profile (UNIQUE and FIRST only)`, extra);
      continue;
    }
    if (tableAttrs.aggregation !== undefined) {
      reject(ctx, 'dmn.hit-policy', 'Aggregation is outside the profile', extra);
      continue;
    }
    const outputs = decisionOutputs.get(p.id);
    if (outputs === undefined) continue;

    // Scope: required inputs and required decisions only (DMN information requirements).
    const scopeInputs = new Map<string, ItemType>();
    for (const id of p.requiresInputs) {
      const data = inputDataById.get(id);
      if (data === undefined) {
        reject(ctx, 'dmn.missing-reference', `Required input ${id} does not exist`, extra);
        continue;
      }
      scopeInputs.set(data.name, data.type);
    }
    const scopeDecisions = new Map<string, Pending>();
    for (const id of p.requiresDecisions) {
      const dependency = byId.get(id);
      if (dependency === undefined) {
        reject(ctx, 'dmn.missing-reference', `Required decision ${id} does not exist`, extra);
        continue;
      }
      scopeDecisions.set(dependency.name, dependency);
    }
    const names: string[] = [...scopeInputs.keys(), ...scopeDecisions.keys()];
    const componentNames = (item: ItemType): string[] => (item.kind === 'struct' ? [...item.components].flatMap(([k, v]) => [k, ...componentNames(v)]) : []);
    for (const item of scopeInputs.values()) names.push(...componentNames(item));
    for (const dependency of scopeDecisions.values()) names.push(...(decisionOutputs.get(dependency.id) ?? []).map((o) => o.name));
    const scope: Scope = {
      names,
      resolve(segments, at) {
        const [head, ...rest] = segments as [string, ...string[]];
        const data = scopeInputs.get(head);
        if (data !== undefined) {
          let item: ItemType | undefined = data;
          for (const segment of rest) item = item?.kind === 'struct' ? item.components.get(segment) : undefined;
          if (item?.kind !== 'scalar') {
            reject(ctx, 'feel.unknown-name', `Path ${segments.join('.')} is not a declared scalar fact`, at);
            return null;
          }
          const input = inputByName.get(segments.join('.'));
          if (input === undefined) {
            reject(ctx, 'feel.unknown-name', `Path ${segments.join('.')} is not a declared fact`, at);
            return null;
          }
          return { ref: { kind: 'input', input: input.name }, type: input.type };
        }
        const dependency = scopeDecisions.get(head);
        if (dependency !== undefined) {
          const depOutputs = decisionOutputs.get(dependency.id) ?? [];
          const scalar = depOutputs.length === 1 && !contextResults.has(dependency.id);
          if (rest.length === 0 && scalar) return { ref: { kind: 'decision', decision: dependency.id, output: null }, type: (depOutputs[0] as OutputColumn).type };
          const column = rest.length === 1 ? depOutputs.find((o) => o.name === rest[0]) : undefined;
          if (column === undefined || scalar) {
            reject(ctx, 'feel.unknown-name', `Path ${segments.join('.')} is not an output of ${dependency.name}`, at);
            return null;
          }
          return { ref: { kind: 'decision', decision: dependency.id, output: column.name }, type: column.type };
        }
        if (topNames.has(head)) reject(ctx, 'dmn.undeclared-requirement', `Reference ${head} is not an information requirement of this decision`, at);
        else reject(ctx, 'feel.unknown-name', `Unknown name ${head}`, at);
        return null;
      },
    };

    const kids = children(ctx, p.table, 'decisionTable', ['input', 'output', 'rule'], extra);
    const columns: Column[] = [];
    const inputNodes = kids.get('input') ?? [];
    if (inputNodes.length === 0) reject(ctx, 'dmn.no-input', 'A decision table needs at least one input column', extra);
    if (inputNodes.length > BOUNDS.maxInputColumns) reject(ctx, 'bounds.input-columns', `Table exceeds ${BOUNDS.maxInputColumns} input columns`, extra);
    for (const [index, node] of inputNodes.entries()) {
      const attrs = checkAttributes(ctx, node, 'input', ['id', 'label'], extra);
      const parts = children(ctx, node, 'input', ['inputExpression', 'inputValues'], extra);
      const expression = parts.get('inputExpression')?.[0];
      if (expression === undefined) {
        reject(ctx, 'dmn.input-expression', 'Input column without an input expression', extra);
        continue;
      }
      const expressionAttrs = checkAttributes(ctx, expression, 'inputExpression', ['id', 'typeRef', 'label', 'typeLanguage', 'expressionLanguage'], extra);
      if (expressionAttrs.expressionLanguage !== undefined && expressionAttrs.expressionLanguage !== DMN15_FEEL_NS)
        reject(ctx, 'dmn.expression-language', 'Input expressions must be FEEL 1.5', extra);
      const textNode = children(ctx, expression, 'inputExpression', ['text'], extra).get('text')?.[0];
      let path: ReturnType<typeof parseInputExpression>;
      try {
        path = parseInputExpression(textNode === undefined ? '' : textOf(textNode), names);
      } catch (error) {
        reject(ctx, error instanceof FeelSubsetError ? error.code : 'feel.syntax', (error as Error).message, extra);
        continue;
      }
      const resolved = scope.resolve(path.segments, extra);
      if (resolved === null) continue;
      let type = resolved.type;
      if (expressionAttrs.typeRef !== undefined) {
        const declared = types.resolve(expressionAttrs.typeRef, extra);
        if (declared === null) continue;
        if (declared.kind !== 'scalar' || !sameType(declared.type, type)) {
          reject(ctx, 'type.mismatch', 'Input expression typeRef differs from the referenced fact type', extra);
          continue;
        }
      }
      const valuesNode = parts.get('inputValues')?.[0];
      if (valuesNode !== undefined) {
        if (type.kind !== 'string' && type.kind !== 'enum') {
          reject(ctx, 'type.constraint-unsupported', 'inputValues are supported only as closed string sets', extra);
          continue;
        }
        const text = children(ctx, valuesNode, 'inputValues', ['text'], extra).get('text')?.[0];
        const allowed = stringSet(ctx, text === undefined ? '' : textOf(text), 'inputValues', extra);
        if (allowed === undefined) continue;
        type = { ...type, allowed };
      }
      columns.push({ id: attrs.id ?? `input#${index}`, ref: resolved.ref, type });
    }
    if (columns.length !== inputNodes.length) continue;

    const ruleNodes = kids.get('rule') ?? [];
    if (ruleNodes.length > BOUNDS.maxRules) {
      reject(ctx, 'bounds.rules', `Table exceeds ${BOUNDS.maxRules} rules`, extra);
      continue;
    }
    const rules: Rule[] = [];
    const ruleIds = new Set<string>();
    for (const node of ruleNodes) {
      const attrs = checkAttributes(ctx, node, 'rule', ['id', 'label'], extra);
      const ruleId = attrs.id;
      const at = { decisionId: p.id, ...(ruleId ? { ruleId } : {}) };
      if (ruleId === undefined) {
        reject(ctx, 'dmn.rule-id', 'Every rule needs a stable id', at);
        continue;
      }
      if (ruleIds.has(ruleId)) reject(ctx, 'dmn.duplicate-id', `Rule id ${ruleId} is used twice`, at);
      ruleIds.add(ruleId);
      const parts = children(ctx, node, 'rule', ['inputEntry', 'outputEntry'], at);
      const inEntries = parts.get('inputEntry') ?? [];
      const outEntries = parts.get('outputEntry') ?? [];
      if (inEntries.length !== columns.length || outEntries.length !== outputs.length) {
        reject(ctx, 'dmn.entry-count', 'Rule entries must equal the input and output column counts', at);
        continue;
      }
      const entryText = (entry: XNode, kind: string): string => {
        const entryAttrs = checkAttributes(ctx, entry, kind, ['id', 'label', 'expressionLanguage'], at);
        if (entryAttrs.expressionLanguage !== undefined && entryAttrs.expressionLanguage !== DMN15_FEEL_NS) reject(ctx, 'dmn.expression-language', 'Entries must be FEEL 1.5', at);
        const text = children(ctx, entry, kind, ['text'], at).get('text')?.[0];
        return text === undefined ? '' : textOf(text);
      };
      const cells = inEntries.map((entry, index) => cell(ctx, scope, entryText(entry, 'inputEntry'), columns[index] as Column, at));
      const values = outEntries.map((entry, index) => outputOperand(entryText(entry, 'outputEntry'), outputs[index] as OutputColumn, at));
      if (cells.some((c) => c === null) || values.some((v) => v === null)) continue;
      rules.push({ id: ruleId, cells: cells as Cell[], outputs: values as Operand[] });
    }
    function outputOperand(text: string, column: OutputColumn, at: Partial<Diagnostic>, isDefault = false): Operand | null {
      let endpoint: ReturnType<typeof parseOutputEntry>;
      try {
        endpoint = parseOutputEntry(text, names);
      } catch (error) {
        reject(ctx, error instanceof FeelSubsetError ? error.code : 'feel.syntax', (error as Error).message, at);
        return null;
      }
      const value = operand(ctx, scope, endpoint, column.type, at);
      if (value === null) return null;
      if (value.kind === 'ref' && endpoint.kind === 'path' && column.type.allowed !== undefined) {
        // An enum fact assigned to a closed output must have a closed set that is a subset of the output's.
        const fact = scope.resolve(endpoint.segments, at);
        const allowed = column.type.allowed;
        if (fact?.type.allowed === undefined || fact.type.allowed.some((v) => !allowed.includes(v))) {
          reject(ctx, 'type.enum-subset', 'Fact values are not a subset of the output values', at);
          return null;
        }
      }
      if (isOutcomeColumn(column) && (value.kind !== 'literal' || value.value.t === 'null')) {
        reject(ctx, 'outcome.not-literal', 'The outcome output is an authored disposition literal, never a fact reference or null', at);
        return null;
      }
      if (isOutcomeColumn(column) && value.kind === 'literal' && value.value.t === 'string' && !(AUTHORED_OUTCOMES as ReadonlyArray<string>).includes(value.value.v)) {
        reject(ctx, 'outcome.invalid', 'Outcome outputs are limited to authored dispositions', at);
        return null;
      }
      if (isOutcomeColumn(column) && isDefault && value.kind === 'literal' && value.value.t === 'string' && value.value.v === 'permit') {
        reject(ctx, 'outcome.default-permit', 'A no-match default never authorizes: the default outcome cannot be permit', at);
        return null;
      }
      return value;
    }
    const outputNodes = kids.get('output') ?? [];
    const defaultTexts = outputNodes.map((node) => children(ctx, node, 'output', ['outputValues', 'defaultOutputEntry'], extra).get('defaultOutputEntry')?.[0]);
    let defaults: Operand[] | null = null;
    if (defaultTexts.some((d) => d !== undefined)) {
      if (defaultTexts.some((d) => d === undefined)) {
        reject(ctx, 'dmn.partial-default', 'Default output entries must cover every output or none', extra);
        continue;
      }
      const parsed = defaultTexts.map((node, index) => {
        const text = children(ctx, node as XNode, 'defaultOutputEntry', ['text'], extra).get('text')?.[0];
        return outputOperand(text === undefined ? '' : textOf(text), outputs[index] as OutputColumn, extra, true);
      });
      if (parsed.some((d) => d === null)) continue;
      defaults = parsed as Operand[];
    }
    if (rules.length !== ruleNodes.length) continue;
    decisions.push({
      id: p.id,
      name: p.name,
      hitPolicy,
      columns,
      outputs,
      scalarResult: outputs.length === 1 && !contextResults.has(p.id),
      rules,
      defaults,
      requires: p.requiresDecisions.filter((id) => byId.has(id)),
    });
  }

  // Acyclic dependency order and depth.
  const order: string[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const depth = new Map<string, number>();
  const visit = (id: string): number => {
    if (state.get(id) === 'done') return depth.get(id) ?? 1;
    if (state.get(id) === 'visiting') {
      reject(ctx, 'dmn.cycle', 'Decision dependencies form a cycle', { decisionId: id });
      throw new Rejected();
    }
    state.set(id, 'visiting');
    const p = byId.get(id);
    const level = 1 + Math.max(0, ...(p?.requiresDecisions ?? []).filter((dep) => byId.has(dep)).map(visit));
    state.set(id, 'done');
    depth.set(id, level);
    order.push(id);
    return level;
  };
  try {
    for (const p of pending)
      if (visit(p.id) > BOUNDS.maxDependencyDepth) reject(ctx, 'bounds.dependency-depth', `Dependency depth exceeds ${BOUNDS.maxDependencyDepth}`, { decisionId: p.id });
  } catch (error) {
    if (!(error instanceof Rejected)) throw error;
  }
  if (diagnostics.length > 0) return { status: 'rejected', diagnostics };
  const release: BoundedRelease = {
    format: 'rice-flow-bounded-release/1',
    profile: PROFILE,
    source: 'dmn-xml',
    modelId: rootAttrs.id ?? rootAttrs.name ?? 'dmn-model',
    evaluator: null,
    inputs,
    decisions,
    order,
  };
  return { status: 'valid', release, ignored: { layoutElements: ctx.layoutElements, vendorAttributes: ctx.vendorAttributes } };
}
