// The FEEL-only slice: test cases whose model is a DRG of literal FEEL decisions over input data, every typeRef a FEEL
// built-in type, with no BKM, decision service, import or other boxed expression. A FEEL engine runs the slice through
// `feelSliceEngine`, which evaluates that small DRG itself and needs only four functions from the engine, so the FEEL
// package (plan unit U01) can measure TCK conformance before the DMN evaluator exists.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import type { TckTestCase } from './corpus.js';
import type { TckEngine, TckEvaluation, TckLoadInput, TckResultValue } from './runner.js';
import type { TckActual, TckValue } from './values.js';

/** What a FEEL engine provides to run the slice. `V` is the engine's own value type. */
export interface FeelSliceEvaluator<V> {
  readonly name: string;
  readonly version: string;
  /** Converts a test input value (XSD typed lexical forms). */
  fromTck(value: TckValue): V;
  /** Evaluates FEEL `expression` with `scope` as its context. */
  evaluate(expression: string, scope: ReadonlyMap<string, V>): { readonly value: V; readonly errors?: readonly string[] };
  toActual(value: V): TckActual;
}

export interface SliceDecision {
  readonly id: string;
  readonly name: string;
  readonly typeRef?: string;
  readonly text: string;
  readonly requiredInputs: readonly string[];
  readonly requiredDecisions: readonly string[];
}

export interface SliceModel {
  readonly inputs: ReadonlyMap<string, { readonly name: string; readonly typeRef?: string }>;
  readonly decisions: ReadonlyMap<string, SliceDecision>;
}

const FEEL_URIS = /^https:\/\/www\.omg\.org\/spec\/DMN\/\d+\/FEEL\/$/;
const BUILTIN = new Set([
  'number',
  'string',
  'boolean',
  'date',
  'time',
  'date and time',
  'days and time duration',
  'years and months duration',
  'Any',
  'Null',
  'context',
  'list',
  'range',
  'function',
]);

/** True when `typeRef` names a FEEL built-in type (including the generic list, context, range and function forms). */
export function isBuiltinType(typeRef: string): boolean {
  const t = typeRef.trim();
  return BUILTIN.has(t) || /^(list|context|range|function)\s*</.test(t);
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  attributesGroupName: '@',
  textNodeName: '#text',
  alwaysCreateTextNode: true,
  removeNSPrefix: true,
  isArray: (_name, _path, _leaf, isAttribute) => !isAttribute,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  ignoreDeclaration: true,
  ignorePiTags: true,
});

// biome-ignore lint/suspicious/noExplicitAny: fast-xml-parser output is untyped.
type Node = any;
const attrs = (node: Node): Record<string, string> => node?.['@'] ?? {};
const kids = (node: Node, name: string): Node[] => node?.[name] ?? [];
const text = (node: Node): string => (typeof node?.['#text'] === 'string' ? node['#text'] : '');
const hrefId = (node: Node): string => (attrs(node).href ?? '').replace(/^.*#/, '');

const ALLOWED_ROOT = new Set(['@', '#text', 'description', 'extensionElements', 'decision', 'inputData', 'DMNDI', 'textAnnotation', 'association', 'group', 'knowledgeSource']);
const ALLOWED_DECISION = new Set([
  '@',
  '#text',
  'description',
  'extensionElements',
  'question',
  'allowedAnswers',
  'variable',
  'informationRequirement',
  'authorityRequirement',
  'literalExpression',
]);

/** Parses a model into the slice form, or returns why it is outside the slice. */
export function sliceModel(xml: string): SliceModel | { readonly outside: string } {
  const root = kids(parser.parse(xml), 'definitions')[0];
  if (root === undefined) return { outside: 'no definitions root' };
  for (const child of Object.keys(root)) if (!ALLOWED_ROOT.has(child)) return { outside: `model has ${child}` };
  const inputs = new Map<string, { name: string; typeRef?: string }>();
  for (const input of kids(root, 'inputData')) {
    const typeRef = attrs(kids(input, 'variable')[0]).typeRef;
    if (typeRef !== undefined && !isBuiltinType(typeRef)) return { outside: `input type ${typeRef}` };
    inputs.set(attrs(input).id ?? '', { name: attrs(input).name ?? '', ...(typeRef === undefined ? {} : { typeRef }) });
  }
  const decisions = new Map<string, SliceDecision>();
  for (const decision of kids(root, 'decision')) {
    for (const child of Object.keys(decision)) if (!ALLOWED_DECISION.has(child)) return { outside: `decision has ${child}` };
    const literal = kids(decision, 'literalExpression')[0];
    if (literal === undefined) return { outside: 'decision without a literal expression' };
    const language = attrs(literal).expressionLanguage ?? attrs(root).expressionLanguage;
    if (language !== undefined && !FEEL_URIS.test(language)) return { outside: `expression language ${language}` };
    const typeRef = attrs(kids(decision, 'variable')[0]).typeRef ?? attrs(literal).typeRef;
    if (typeRef !== undefined && !isBuiltinType(typeRef)) return { outside: `decision type ${typeRef}` };
    const requirements = kids(decision, 'informationRequirement');
    decisions.set(attrs(decision).id ?? '', {
      id: attrs(decision).id ?? '',
      name: attrs(decision).name ?? '',
      ...(typeRef === undefined ? {} : { typeRef }),
      text: text(kids(literal, 'text')[0]),
      requiredInputs: requirements.flatMap((r: Node) => kids(r, 'requiredInput').map(hrefId)),
      requiredDecisions: requirements.flatMap((r: Node) => kids(r, 'requiredDecision').map(hrefId)),
    });
  }
  return { inputs, decisions };
}

const sliceCache = new Map<string, SliceModel | { outside: string }>();

/** True when the test case belongs to the FEEL-only slice. */
export function isFeelSliceCase(testCase: TckTestCase): boolean {
  if (testCase.type !== 'decision') return false;
  const path = join(testCase.directory, testCase.modelFile);
  let model = sliceCache.get(path);
  if (model === undefined) {
    model = sliceModel(readFileSync(path, 'utf8'));
    sliceCache.set(path, model);
  }
  if ('outside' in model) return false;
  const decisionNames = new Set([...model.decisions.values()].map((d) => d.name));
  return testCase.results.every((r) => decisionNames.has(r.name) && r.namespace === undefined) && testCase.inputs.every((i) => i.namespace === undefined);
}

const PROBE = 'rf_tck_value';

/** Wraps a FEEL engine as a TCK engine for the slice. Test cases outside the slice are reported unsupported. */
export function feelSliceEngine<V>(feel: FeelSliceEvaluator<V>): TckEngine<SliceModel> {
  const isTrue = (value: V): boolean => {
    const actual = feel.toActual(value);
    return actual.k === 'boolean' && actual.b;
  };
  const conformsTo = (value: V, typeRef: string): boolean => {
    try {
      return isTrue(feel.evaluate(`${PROBE} instance of ${typeRef}`, new Map([[PROBE, value]])).value);
    } catch {
      return false;
    }
  };
  // DMN 1.5 10.3.2.9.4: a value that does not conform is converted from or to a singleton list when that conforms;
  // otherwise the result is null with an error.
  const coerce = (value: V, typeRef: string | undefined, nullValue: V): { value: V; errors: string[] } => {
    if (typeRef === undefined || feel.toActual(value).k === 'null' || conformsTo(value, typeRef)) return { value, errors: [] };
    for (const conversion of [`${PROBE}[1]`, `[${PROBE}]`]) {
      const actual = feel.toActual(value);
      if (conversion.endsWith('[1]') && !(actual.k === 'list' && actual.items.length === 1)) continue;
      if (conversion.startsWith('[') && actual.k === 'list') continue;
      const converted = feel.evaluate(conversion, new Map([[PROBE, value]])).value;
      if (conformsTo(converted, typeRef)) return { value: converted, errors: [] };
    }
    return { value: nullValue, errors: [`value does not conform to ${typeRef}`] };
  };
  return {
    name: feel.name,
    version: feel.version,
    load(input: TckLoadInput): SliceModel {
      const model = sliceModel(input.mainModel.xml);
      if ('outside' in model) throw new Error(`outside the FEEL slice: ${model.outside}`);
      return model;
    },
    evaluate(model: SliceModel, testCase: TckTestCase): TckEvaluation {
      if (!isFeelSliceCase(testCase)) return { status: 'unsupported', reason: 'outside the FEEL slice' };
      const nullValue = feel.fromTck({ k: 'null' });
      const given = new Map(testCase.inputs.map((i) => [i.name, i.value]));
      const memo = new Map<string, TckResultValue & { feel: V }>();
      const inputValue = (id: string): [string, V] => {
        const input = model.inputs.get(id);
        if (input === undefined) throw new Error(`unknown input data ${id}`);
        const raw = given.get(input.name);
        return [input.name, raw === undefined ? nullValue : coerce(feel.fromTck(raw), input.typeRef, nullValue).value];
      };
      const decide = (decision: SliceDecision, stack: readonly string[]): TckResultValue & { feel: V } => {
        const cached = memo.get(decision.id);
        if (cached !== undefined) return cached;
        if (stack.includes(decision.id)) throw new Error(`decision cycle at ${decision.name}`);
        const override = given.get(decision.name);
        let result: TckResultValue & { feel: V };
        if (override !== undefined) {
          const value = feel.fromTck(override);
          result = { feel: value, value: feel.toActual(value) };
        } else {
          const scope = new Map<string, V>(decision.requiredInputs.map(inputValue));
          for (const id of decision.requiredDecisions) {
            const required = model.decisions.get(id);
            if (required === undefined) throw new Error(`unknown required decision ${id}`);
            scope.set(required.name, decide(required, [...stack, decision.id]).feel);
          }
          const evaluated = feel.evaluate(decision.text, scope);
          const coerced = coerce(evaluated.value, decision.typeRef, nullValue);
          const errors = [...(evaluated.errors ?? []), ...coerced.errors];
          result = { feel: coerced.value, value: feel.toActual(coerced.value), ...(errors.length > 0 ? { errors } : {}) };
        }
        memo.set(decision.id, result);
        return result;
      };
      const byName = new Map([...model.decisions.values()].map((d) => [d.name, d]));
      const results: Record<string, TckResultValue> = {};
      for (const node of testCase.results) {
        const decision = byName.get(node.name);
        if (decision === undefined) continue;
        const { feel: _value, ...result } = decide(decision, []);
        results[node.name] = result;
      }
      return { status: 'evaluated', results };
    },
  };
}
