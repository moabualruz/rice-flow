// The JUEL evaluator: compiles source to a JSON program and evaluates it against variables, an injected resolver for
// engine objects and beans, and a function registry. Evaluation is pure, deterministic and bounded by the limits.

import { feelLiteral } from './feel.js';
import { IMPLEMENTATION_DIGEST, PACKAGE_VERSION } from './identity.generated.js';
import { expectedTypeOf, toIrJuelProgram, toJuelProgram } from './ir.js';
import { invokeMethod, valueProperty } from './methods.js';
import { longToInt, parseJavaDouble } from './numbers.js';
import { parseJuel } from './parser.js';
import type {
  EvaluatorIdentity,
  IrJuelProgram,
  JuelCompileOptions,
  JuelDiagnostics,
  JuelEffect,
  JuelEnvironment,
  JuelEvaluator,
  JuelHostResult,
  JuelNode,
  JuelProgram,
  JuelResult,
  JuelValue,
} from './types.js';
import {
  arithmetic,
  coerceToBoolean,
  coerceToExpected,
  coerceToLong,
  coerceToString,
  divide,
  doubleValue,
  equals,
  fromJson,
  isEmpty,
  isHost,
  isList,
  isMap,
  JuelError,
  longValue,
  modulo,
  negate,
  relational,
  toJson,
} from './values.js';

export const JUEL_EVALUATOR_ID = 'rice-flow.juel';

export const juelIdentity: EvaluatorIdentity = Object.freeze({ id: JUEL_EVALUATOR_ID, version: PACKAGE_VERSION, implementationDigest: IMPLEMENTATION_DIGEST });

/** Limits a caller can start from: generous for model expressions, bounded for hostile ones. */
export const DEFAULT_JUEL_LIMITS = Object.freeze({ maxSteps: 100_000, maxDepth: 200, maxStringLength: 1_000_000 });

class Run {
  private steps = 0;
  private depth = 0;
  readonly effects: JuelEffect[] = [];

  constructor(private readonly env: JuelEnvironment) {}

  /** Charges steps spent outside node evaluation (a regex match), against the same `maxSteps` budget. */
  readonly charge = (steps: number): void => {
    this.steps += steps;
    if (this.steps > this.env.limits.maxSteps) throw new JuelError('juel.limit', `evaluation exceeded maxSteps ${this.env.limits.maxSteps}`);
  };

  private host(result: JuelHostResult): JuelValue {
    if (!result.ok) throw new JuelError(result.failure.code, result.failure.message);
    if (result.effects) this.effects.push(...result.effects);
    return this.checkString(result.value);
  }

  checkString<T extends JuelValue>(value: T): T {
    const text = typeof value === 'string' ? value : value !== null && typeof value === 'object' && (value.kind === 'bigInteger' || value.kind === 'bigDecimal') ? value.value : '';
    if (text.length > this.env.limits.maxStringLength) {
      throw new JuelError('juel.limit', `a value of ${text.length} characters exceeds maxStringLength ${this.env.limits.maxStringLength}`);
    }
    return value;
  }

  eval(node: JuelNode): JuelValue {
    if (++this.steps > this.env.limits.maxSteps) throw new JuelError('juel.limit', `evaluation exceeded maxSteps ${this.env.limits.maxSteps}`);
    if (++this.depth > this.env.limits.maxDepth) throw new JuelError('juel.limit', `evaluation exceeded maxDepth ${this.env.limits.maxDepth}`);
    try {
      return this.checkString(this.evalNode(node));
    } finally {
      this.depth--;
    }
  }

  private evalNode(node: JuelNode): JuelValue {
    switch (node.k) {
      case 'composite': {
        let text = '';
        for (const part of node.parts) text = this.checkString(text + coerceToString(this.eval(part)));
        return text;
      }
      case 'text':
        return node.value;
      case 'eval':
        return this.eval(node.expr);
      case 'literal':
        return literal(node);
      case 'ident':
        return this.identifier(node.name);
      case 'member': {
        const base = this.eval(node.base);
        return base === null ? null : this.member(base, this.eval(node.property));
      }
      case 'call': {
        const base = this.eval(node.base);
        if (base === null) throw new JuelError('juel.property-not-found', 'target unreachable: the method base is null');
        const method = this.eval(node.method);
        if (method === null) throw new JuelError('juel.property-not-found', 'the method name evaluated to null');
        const args = node.args.map((arg) => this.eval(arg));
        const name = coerceToString(method);
        if (isHost(base)) return this.host(base.object.invoke(name, args));
        return invokeMethod(base, name, args, { maxLength: this.env.limits.maxStringLength, charge: this.charge });
      }
      case 'function': {
        const key = node.prefix === '' ? node.name : `${node.prefix}:${node.name}`;
        const fn = this.env.functions?.[key];
        if (!fn) throw new JuelError('juel.unknown-function', `function ${key} is not mapped`);
        return this.host(fn(node.args.map((arg) => this.eval(arg))));
      }
      case 'unary': {
        const value = this.eval(node.arg);
        if (node.op === '-') return negate(value);
        if (node.op === '!') return !coerceToBoolean(value);
        return isEmpty(value);
      }
      case 'binary':
        return this.binary(node);
      case 'choice':
        return coerceToBoolean(this.eval(node.test)) ? this.eval(node.then) : this.eval(node.else);
      case 'list':
        return { kind: 'list', items: node.items.map((item) => this.eval(item)) };
      case 'map':
        return { kind: 'map', entries: node.entries.map(([key, item]) => [key, this.eval(item)] as const) };
    }
  }

  private binary(node: Extract<JuelNode, { k: 'binary' }>): JuelValue {
    if (node.op === '&&') return coerceToBoolean(this.eval(node.left)) ? coerceToBoolean(this.eval(node.right)) : false;
    if (node.op === '||') return coerceToBoolean(this.eval(node.left)) ? true : coerceToBoolean(this.eval(node.right));
    const a = this.eval(node.left);
    const b = this.eval(node.right);
    switch (node.op) {
      case '+':
      case '-':
      case '*':
        return arithmetic(node.op, a, b);
      case '/':
        return divide(a, b);
      case '%':
        return modulo(a, b);
      case '==':
        return equals(a, b);
      case '!=':
        return !equals(a, b);
      default:
        return relational(node.op, a, b);
    }
  }

  /** Camunda 7 order: the resolver's context names, then variables, then the resolver (beans). */
  private identifier(name: string): JuelValue {
    const resolver = this.env.resolver;
    if (resolver?.contextNames?.includes(name)) {
      const value = resolver.resolve(name);
      if (value !== undefined) return value;
    }
    if (Object.hasOwn(this.env.variables, name)) return fromJson(this.env.variables[name]);
    const value = resolver?.resolve(name);
    if (value !== undefined) return value;
    throw new JuelError('juel.unknown-identifier', `cannot resolve identifier '${name}'`);
  }

  /** Section 1.6: `a.b` and `a[b]`. Null base or property is null; maps, lists, value beans and host objects. */
  private member(base: JuelValue, property: JuelValue): JuelValue {
    if (base === null || property === null) return null;
    if (isMap(base)) return typeof property === 'string' ? (base.entries.find(([key]) => key === property)?.[1] ?? null) : null;
    if (isList(base)) {
      const index = listIndex(property);
      return index >= 0 && index < base.items.length ? base.items[index] : null;
    }
    const name = coerceToString(property);
    if (isHost(base)) return this.host(base.object.get(name));
    return valueProperty(base, name);
  }
}

/** ListELResolver's index: a Number's int value, or a String parsed as an int. */
function listIndex(property: JuelValue): number {
  if (typeof property === 'string') {
    if (!/^[+-]?[0-9]+$/.test(property)) throw new JuelError('juel.coercion', `cannot parse list index ${property}`);
    return Number(property);
  }
  if (typeof property === 'boolean' || property === null || !('kind' in property) || property.kind === 'list' || property.kind === 'map' || property.kind === 'object') {
    throw new JuelError('juel.coercion', 'a list index must be a number');
  }
  return longToInt(coerceToLong(property));
}

function literal(node: Extract<JuelNode, { k: 'literal' }>): JuelValue {
  switch (node.type) {
    case 'string':
      return node.value;
    case 'boolean':
      return node.value === 'true';
    case 'null':
      return null;
    case 'long':
      return longValue(BigInt(node.value));
    case 'double':
      return doubleValue(parseJavaDouble(node.value) ?? Number.NaN);
  }
}

/** Evaluates a program: pure and deterministic given the environment and the host objects' answers. */
export function evaluateProgram(program: JuelProgram | IrJuelProgram, env: JuelEnvironment): JuelResult {
  const run = new Run(env);
  try {
    const value = coerceToExpected(run.eval(program.ast), expectedTypeOf(program));
    return { ok: true, value: toJson(run.checkString(value)), effects: run.effects };
  } catch (error) {
    if (error instanceof JuelError) return { ok: false, failure: { code: error.code, message: error.message } };
    if (error instanceof RangeError) return { ok: false, failure: { code: 'juel.limit', message: `evaluation exceeded a host bound: ${error.message}` } };
    throw error;
  }
}

/** Parses JUEL source into a program; valid EL 2.2 is never refused. */
export function compileJuel(source: string, options?: JuelCompileOptions): JuelProgram | JuelDiagnostics {
  const parsed = parseJuel(source);
  if ('diagnostics' in parsed) return { kind: 'diagnostics', diagnostics: parsed.diagnostics };
  return {
    kind: 'juel',
    source,
    ast: parsed.ast,
    expectedType: options?.expectedType ?? 'object',
    identifiers: parsed.identifiers,
    functions: parsed.functions,
    literal: parsed.literal,
    evaluator: juelIdentity,
  };
}

/** The exact FEEL form of a program, or undefined (see feel.ts): only constants translate. */
export function juelToFeel(program: JuelProgram | IrJuelProgram): string | undefined {
  const { identifiers, functions } = toJuelProgram(program);
  if (identifiers.length > 0 || functions.length > 0) return undefined;
  const result = evaluateProgram(program, { variables: {}, limits: DEFAULT_JUEL_LIMITS });
  return result.ok ? feelLiteral(result.value) : undefined;
}

/** Creates the JUEL evaluator (plan contract C10). */
export function createJuelEvaluator(): JuelEvaluator {
  return { identity: juelIdentity, compileExpression: compileJuel, evaluate: evaluateProgram, toFeel: juelToFeel };
}

/** A compile diagnostic with its source range, as the BPMN compiler's diagnostics carry it. */
export interface JuelRangedDiagnostics {
  readonly kind: 'diagnostics';
  readonly diagnostics: readonly { readonly code: string; readonly message: string; readonly from: number; readonly to: number }[];
}

/**
 * A compiler for the BPMN compiler's `languages.juel` seam: `compile(source)` answers the IR form, or diagnostics with a
 * source range. The compiler passes the expected type where the context fixes it (a condition is `boolean`).
 */
export const juelCompiler = Object.freeze({
  identity: juelIdentity,
  compile(source: string, options?: JuelCompileOptions): IrJuelProgram | JuelRangedDiagnostics {
    const program = compileJuel(source, options);
    if (program.kind === 'diagnostics') {
      return { kind: 'diagnostics', diagnostics: program.diagnostics.map((d) => ({ code: d.code, message: d.message, from: d.from ?? 0, to: d.to ?? source.length })) };
    }
    return toIrJuelProgram(program);
  },
});
