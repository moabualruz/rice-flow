// XPath for BPMN: the BPMN 2.0.2 default expression language (`expressionLanguage` http://www.w3.org/1999/XPath). Adopts
// fontoxpath (MIT; XPath 3.1, a superset of XPath 1.0 and 2.0 with the deviations listed in README.md) over slimdom (MIT)
// nodes. Portable: no Node built-ins or host globals, so the same module runs at deploy time and in the Temporal workflow
// sandbox. Deterministic: the clock functions read the injected `now`, never the host clock.
//
// Data binding (BPMN 2.0.2 section 10.4.1): a Data Object, Data Input, Data Output or Property is manifested as a node set
// with one element node named after it. A JSON value maps to that element: a scalar is its text, an object has one child
// element per key, an array has one `item` child per member, null is an empty element. A selected element maps back to
// exactly the value it was made from. So `getDataObject('order')/total`
// navigates a JSON object, and the effective boolean value of `getDataObject('x')` is true whenever x exists, as in XPath 1.0.

import type { IrXPathProgram, XPathCompiler } from '@moabualruz/rice-flow-bpmn';
import type { EvaluatorIdentity, FeelDiagnostics, Json } from '@moabualruz/rice-flow-feel';
import { sha256Hex } from '@moabualruz/rice-flow-model';
import * as fontoxpathModule from 'fontoxpath';
import { Document, type Element, type Node } from 'slimdom';

export const BPMN_MODEL_NAMESPACE = 'http://www.omg.org/spec/BPMN/20100524/MODEL';
export const XPATH_1_LANGUAGE = 'http://www.w3.org/1999/XPath';

// fontoxpath 3.34.0 has no "exports" map: Node loads its UMD `main` (named exports reach only `default`), bundlers its ESM
// `module` (both forms). Reading through `default` when present works for both.
const fontoxpath: typeof fontoxpathModule = (fontoxpathModule as unknown as { default?: typeof fontoxpathModule }).default ?? fontoxpathModule;
const { evaluateXPath: fxEvaluate, evaluateXPathToBoolean: fxEvaluateToBoolean, parseScript, registerCustomXPathFunction } = fontoxpath;

const IMPLEMENTATION = 'rice-flow-xpath/0.1.0;fontoxpath/3.34.0;slimdom/4.3.5;binding/2;clock/2';

/** Identity of this evaluator; pinned in every compiled program and in the IR. */
export const XPATH_EVALUATOR_IDENTITY: EvaluatorIdentity = { id: 'rice-flow-xpath', version: '0.1.0', implementationDigest: sha256Hex(IMPLEMENTATION) };

/** A compiled XPath expression: the IR program type (`rice-flow-bpmn`). */
export type XPathProgram = IrXPathProgram;

/** Resolves a BPMN XPath extension function call to a JSON value; undefined is the empty node set (the spec's error value). */
export type XPathDataResolver = (fn: BpmnXPathFunction, args: readonly string[]) => Json | undefined;

export interface XPathEnvironment {
  /** Variables visible to the expression (data objects, properties, inputs and outputs of the enclosing scope). */
  readonly variables: Readonly<Record<string, Json>>;
  /** Workflow time as an ISO 8601 date-time; `current-dateTime()` and its relatives read it. */
  readonly now: string;
  /** Seed of `random-number-generator()` without arguments. */
  readonly seed?: number;
  /** Overrides how the extension functions find values; the default reads `variables` for the one-argument data forms. */
  readonly resolve?: XPathDataResolver;
}

/** The BPMN 2.0.2 XPath extension functions (Tables 10.65 to 10.68). */
export const BPMN_XPATH_FUNCTIONS = {
  getDataObject: [1, 2],
  getDataInput: [1],
  getDataOutput: [1],
  getProcessProperty: [1, 2],
  getActivityProperty: [2],
  getEventProperty: [2],
  getProcessInstanceAttribute: [1, 2],
  getChoreographyInstanceAttribute: [1],
  getActivityInstanceAttribute: [2],
} as const;
export type BpmnXPathFunction = keyof typeof BPMN_XPATH_FUNCTIONS;

// ---- Data binding --------------------------------------------------------------------------------

// An XML 1.0 name without a colon, so that a key in any script can be a path step.
const NAME_START =
  'A-Z_a-z\\u{C0}-\\u{D6}\\u{D8}-\\u{F6}\\u{F8}-\\u{2FF}\\u{370}-\\u{37D}\\u{37F}-\\u{1FFF}\\u{200C}\\u{200D}\\u{2070}-\\u{218F}\\u{2C00}-\\u{2FEF}\\u{3001}-\\u{D7FF}\\u{F900}-\\u{FDCF}\\u{FDF0}-\\u{FFFD}\\u{10000}-\\u{EFFFF}';
const XML_NAME = new RegExp(`^[${NAME_START}][${NAME_START}\\-.0-9\\u{B7}\\u{300}-\\u{36F}\\u{203F}\\u{2040}]*$`, 'u');

// The JSON value each bound element stands for, so that a selected element maps back to exactly that value.
const boundValues = new WeakMap<Node, Json>();

function toElement(xmlDocument: Document, name: string, value: Json): Element {
  const element = xmlDocument.createElementNS(null, XML_NAME.test(name) ? name : 'value');
  boundValues.set(element, value);
  if (value === null) return element;
  if (Array.isArray(value)) {
    for (const member of value) element.appendChild(toElement(xmlDocument, 'item', member));
  } else if (typeof value === 'object') {
    for (const [key, member] of Object.entries(value)) element.appendChild(toElement(xmlDocument, key, member));
  } else element.appendChild(xmlDocument.createTextNode(String(value)));
  return element;
}

function fromNode(node: Node): Json {
  const bound = boundValues.get(node);
  if (bound !== undefined) return bound;
  const children = Array.from(node.childNodes);
  const elements = children.filter((child): child is Element => child.nodeType === 1);
  if (elements.length === 0) return node.textContent ?? '';
  if (elements.every((child) => child.localName === 'item') && elements.length > 0) return elements.map(fromNode);
  return Object.fromEntries(elements.map((child) => [child.localName, fromNode(child)]));
}

interface CallContext {
  readonly xmlDocument: Document;
  readonly environment: XPathEnvironment;
}

function resolveValue(context: CallContext, fn: BpmnXPathFunction, args: readonly string[]): Json | undefined {
  const custom = context.environment.resolve?.(fn, args);
  if (custom !== undefined) return custom;
  const single = fn === 'getDataObject' || fn === 'getDataInput' || fn === 'getDataOutput' || fn === 'getProcessProperty' || fn === 'getProcessInstanceAttribute';
  if (single && args.length === 1 && Object.hasOwn(context.environment.variables, args[0])) return context.environment.variables[args[0]];
  return undefined;
}

let registered = false;
function registerFunctions() {
  if (registered) return;
  registered = true;
  for (const [name, arities] of Object.entries(BPMN_XPATH_FUNCTIONS) as [BpmnXPathFunction, readonly number[]][]) {
    for (const arity of arities) {
      registerCustomXPathFunction(
        { namespaceURI: BPMN_MODEL_NAMESPACE, localName: name },
        Array(arity).fill('xs:string'),
        'element()?',
        (call: { currentContext: CallContext }, ...args: string[]) => {
          const value = resolveValue(call.currentContext, name, args);
          return value === undefined ? null : toElement(call.currentContext.xmlDocument, args[args.length - 1], value);
        },
      );
    }
  }
}

// ---- Compile ---------------------------------------------------------------------------------------

const FUNCTIONS_NAMESPACE = 'http://www.w3.org/2005/xpath-functions';
const nameIn = (names: string) => `(?<![\\w.:-])(?:fn:|Q\\{${FUNCTIONS_NAMESPACE.replaceAll('.', '\\.')}\\})?(${names})`;
const CLOCK_CALL = new RegExp(`${nameIn('current-dateTime|current-date|current-time|implicit-timezone')}\\s*(?:\\(\\s*\\)|(#\\s*0)(?!\\d))`, 'g');
const RANDOM_CALL = new RegExp(`(=>\\s*)?${nameIn('random-number-generator')}\\s*(\\(\\s*\\)|#\\s*0(?!\\d)|#\\s*1(?!\\d)|(?=\\())`, 'g');
const SEEDED = 'random-number-generator($rf-seed)';
// An empty seed means "any random numbers" in XPath, so it becomes the injected seed.
const SEEDED_BY = '(function($rf-given as xs:anyAtomicType?) { random-number-generator(if (empty($rf-given)) then $rf-seed else $rf-given) })';
const CLOCK_REPLACEMENT: Readonly<Record<string, string>> = {
  'current-dateTime': '($rf-now)',
  'current-date': 'xs:date($rf-now)',
  'current-time': 'xs:time($rf-now)',
  'implicit-timezone': "xs:dayTimeDuration('PT0S')",
};

/** Rewrites the host clock and unseeded random functions to injected values, outside string literals. A comment becomes a space. */
export function deterministicSource(source: string): string {
  let out = '';
  let code = '';
  let index = 0;
  const flush = () => {
    out += code
      .replace(RANDOM_CALL, (_match, arrow: string | undefined, _name, form: string) => {
        if (arrow) return `${arrow}${SEEDED_BY}${form}`;
        if (form.startsWith('#')) return form.endsWith('0') ? `(function() { ${SEEDED} })` : SEEDED_BY;
        return form === '' ? SEEDED_BY : SEEDED;
      })
      .replace(CLOCK_CALL, (_match, name: string, reference: string | undefined) => (reference ? `(function() { ${CLOCK_REPLACEMENT[name]} })` : CLOCK_REPLACEMENT[name]));
    code = '';
  };
  while (index < source.length) {
    const char = source[index];
    if (char === '"' || char === "'") {
      flush();
      let end = index + 1;
      while (end < source.length && !(source[end] === char && source[end + 1] !== char)) end += source[end] === char ? 2 : 1;
      out += source.slice(index, end + 1);
      index = end + 1;
    } else if (char === '(' && source[index + 1] === ':') {
      let depth = 0;
      let end = index;
      while (end < source.length) {
        if (source[end] === '(' && source[end + 1] === ':') {
          depth++;
          end += 2;
        } else if (source[end] === ':' && source[end + 1] === ')') {
          depth--;
          end += 2;
          if (depth === 0) break;
        } else end++;
      }
      // An unterminated comment stays, so that the parser reports it.
      code += depth === 0 ? ' ' : source.slice(index);
      index = end;
    } else {
      code += char;
      index++;
    }
  }
  flush();
  return out;
}

// A minimal node factory so the XQueryX parse tree can be read as JSON without a DOM.
interface TreeNode {
  readonly nodeType: number;
  readonly data?: string;
  readonly localName?: string;
  readonly attributes: { name: string; value: string }[];
  readonly childNodes: TreeNode[];
}
function treeElement(_namespace: string | null, name: string) {
  const node = {
    nodeType: 1,
    localName: name.includes(':') ? name.slice(name.indexOf(':') + 1) : name,
    attributes: [] as { name: string; value: string }[],
    childNodes: [] as TreeNode[],
    get firstChild() {
      return node.childNodes[0] ?? null;
    },
    appendChild(child: TreeNode) {
      node.childNodes.push(child);
      return child;
    },
    insertBefore(child: TreeNode, reference: TreeNode | null) {
      const at = reference === null ? -1 : node.childNodes.indexOf(reference);
      if (at < 0) node.childNodes.push(child);
      else node.childNodes.splice(at, 0, child);
      return child;
    },
    setAttributeNS(_namespace: string | null, name: string, value: string) {
      node.attributes.push({ name, value: String(value) });
    },
    setAttribute(name: string, value: string) {
      node.attributes.push({ name, value: String(value) });
    },
  };
  return node;
}
const treeFactory = {
  createElementNS: treeElement,
  createElement: (name: string) => treeElement(null, name),
  createTextNode: (data: string) => ({ nodeType: 3, data, attributes: [], childNodes: [] }),
  createComment: (data: string) => ({ nodeType: 8, data, attributes: [], childNodes: [] }),
};
function treeJson(node: TreeNode): Json {
  if (node.nodeType === 3) return node.data ?? '';
  const children = node.childNodes.filter((child) => child.nodeType !== 8).map(treeJson);
  return {
    n: node.localName ?? '',
    ...(node.attributes.length > 0 ? { a: Object.fromEntries(node.attributes.map((attribute) => [attribute.name, attribute.value])) } : {}),
    ...(children.length > 0 ? { c: children } : {}),
  };
}

function resolvers(namespaces: Readonly<Record<string, string>>) {
  // Unprefixed names in paths are in no namespace (XPath 1.0); `bpmn` falls back to the BPMN model namespace.
  const namespaceResolver = (prefix: string | null) => {
    const key = prefix ?? '';
    if (key === '') return null;
    if (Object.hasOwn(namespaces, key)) return namespaces[key];
    return key === 'bpmn' ? BPMN_MODEL_NAMESPACE : null;
  };
  // The spec's examples call the extension functions unprefixed (`getDataInput('order')/address`).
  const functionNameResolver = ({ prefix, localName }: { prefix: string; localName: string }, arity: number) => {
    if (prefix === '' && Object.hasOwn(BPMN_XPATH_FUNCTIONS, localName) && (BPMN_XPATH_FUNCTIONS[localName as BpmnXPathFunction] as readonly number[]).includes(arity)) {
      return { namespaceURI: BPMN_MODEL_NAMESPACE, localName };
    }
    const namespaceURI = prefix === '' || prefix === 'fn' ? FUNCTIONS_NAMESPACE : namespaceResolver(prefix);
    return namespaceURI === null ? null : { namespaceURI, localName };
  };
  return { namespaceResolver, functionNameResolver };
}

/** The first function that would read the clock or the random numbers of the host: a form the rewrite does not know, or a lookup by name. */
function hostFunction(node: TreeNode, namespaces: Readonly<Record<string, string>>): string | null {
  const at = node.childNodes.findIndex((child) => child.localName === 'functionName' || child.localName === 'EQName');
  if (at >= 0) {
    const name = node.childNodes[at];
    const localName = name.childNodes[0]?.data ?? '';
    const attribute = (key: string) => name.attributes.find((entry) => entry.name === key)?.value;
    const prefix = attribute('xqx:prefix');
    const uri = prefix === undefined ? attribute('xqx:URI') : prefix === '' ? FUNCTIONS_NAMESPACE : (namespaces[prefix] ?? (prefix === 'fn' ? FUNCTIONS_NAMESPACE : undefined));
    // The rewrite writes the name without a prefix and always with the injected seed.
    const seeded = prefix === '' && text(node.childNodes[at + 1]).includes('rf-seed');
    if (uri === FUNCTIONS_NAMESPACE && (localName === 'function-lookup' || Object.hasOwn(CLOCK_REPLACEMENT, localName) || (localName === 'random-number-generator' && !seeded)))
      return localName;
  }
  for (const child of node.childNodes) {
    const found = hostFunction(child, namespaces);
    if (found !== null) return found;
  }
  return null;
}
const text = (node: TreeNode | undefined): string => (node === undefined ? '' : node.nodeType === 3 ? (node.data ?? '') : node.childNodes.map(text).join(''));

/** Compiles an XPath expression; a syntax error is a `xpath.syntax` diagnostic, a function of the host `xpath.host-function`. */
export function compileXPath(source: string, namespaces: Readonly<Record<string, string>> = {}, result: 'boolean' | 'value' = 'value'): XPathProgram | FeelDiagnostics {
  try {
    const tree = parseScript(deterministicSource(source), { language: fxEvaluate.XPATH_3_1_LANGUAGE }, treeFactory as never) as unknown as TreeNode;
    const host = hostFunction(tree, namespaces);
    if (host !== null) {
      const message =
        host === 'function-lookup' ? 'function-lookup is not supported: it can reach the clock of the host' : `${host} can only be called as ${host}() or fn:${host}()`;
      return { kind: 'diagnostics', diagnostics: [{ code: 'xpath.host-function', message, from: 0, to: source.length }] };
    }
    return { kind: 'xpath', source, namespaces: { ...namespaces }, result, ast: treeJson(tree), evaluator: XPATH_EVALUATOR_IDENTITY };
  } catch (cause) {
    return { kind: 'diagnostics', diagnostics: [{ code: 'xpath.syntax', message: String((cause as Error).message).split('\n')[0], from: 0, to: source.length }] };
  }
}

// ---- Evaluate --------------------------------------------------------------------------------------

function run<T>(program: XPathProgram, environment: XPathEnvironment, evaluate: (source: string, context: Document, variables: Record<string, unknown>, options: object) => T): T {
  registerFunctions();
  const xmlDocument = new Document();
  const variables: Record<string, unknown> = { 'rf-now': new Date(environment.now), 'rf-seed': environment.seed ?? 0 };
  const call: CallContext = { xmlDocument, environment };
  return evaluate(deterministicSource(program.source), xmlDocument, variables, { ...resolvers(program.namespaces), currentContext: call });
}

function toJson(value: unknown): Json {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.length === 0 ? null : value.length === 1 ? toJson(value[0]) : value.map(toJson);
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Map) return Object.fromEntries([...value.entries()].map(([key, member]) => [String(key), toJson(member)]));
  if (typeof value === 'object' && typeof (value as { nodeType?: unknown }).nodeType === 'number') return fromNode(value as Node);
  if (Object.getPrototypeOf(value) === Object.prototype) return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, toJson(member)]));
  return String(value);
}

/** Evaluates to the expression's effective boolean value (sequence flow and gateway conditions). */
export function evaluateXPathBoolean(program: XPathProgram, environment: XPathEnvironment): boolean {
  return run(program, environment, (source, context, variables, options) => fxEvaluateToBoolean(source, context, null, variables, options));
}

/** Evaluates to a JSON value: an empty sequence is null, one item is that item, several are an array; nodes map back to JSON. */
export function evaluateXPathValue(program: XPathProgram, environment: XPathEnvironment): Json {
  return toJson(run(program, environment, (source, context, variables, options) => fxEvaluate(source, context, null, variables, fxEvaluate.ANY_TYPE, options)));
}

/** The compiler the BPMN compiler takes as `languages.xpath`. */
export const xpathCompiler: XPathCompiler = { identity: XPATH_EVALUATOR_IDENTITY, compile: compileXPath };

/** Evaluates a program as compiled: the effective boolean value for `result: 'boolean'`, else the JSON value. */
export function evaluateXPath(program: XPathProgram, environment: XPathEnvironment): Json {
  return program.result === 'boolean' ? evaluateXPathBoolean(program, environment) : evaluateXPathValue(program, environment);
}

/**
 * The token engine's language evaluator (`byLanguage({ feel, xpath: xpathLanguageEvaluator })` in rice-flow-bpmn-runtime).
 * The variables visible to the expression are its data; XPath errors become failures, which the engine raises as incidents.
 */
export const xpathLanguageEvaluator = {
  evaluate(
    program: XPathProgram,
    context: { readonly variables: Readonly<Record<string, Json>>; readonly now: string },
  ): { ok: true; value: Json } | { ok: false; message: string } {
    try {
      return { ok: true, value: evaluateXPath(program, { variables: context.variables, now: context.now }) };
    } catch (cause) {
      return { ok: false, message: `XPath ${JSON.stringify(program.source)}: ${String((cause as Error).message).split('\n')[0]}` };
    }
  },
};
