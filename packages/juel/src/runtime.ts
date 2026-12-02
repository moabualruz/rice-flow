// The token engine's JUEL language evaluator: the twin of rice-flow-xpath's `xpathLanguageEvaluator`, plugged into
// rice-flow-bpmn-runtime as `byLanguage({ feel, xpath, juel: juelLanguageEvaluator })`. Structural: it depends on no
// rice-flow runtime package. JSON variables in, a JSON value or a failure out; the engine raises a failure as an incident.
//
// The dispatcher cannot apply effects, so a program that reports one (`execution.setVariable`, a bean's host effect)
// fails closed instead of losing the write. Without an injected resolver, `execution` is a built-in read-only Camunda
// execution over the variables, so `${execution.getVariable('x')}` works; any other bean is an unknown identifier.

import { camundaFunctions } from './camunda.js';
import { DEFAULT_JUEL_LIMITS, evaluateProgram } from './evaluator.js';
import type { IrJuelProgram, Json, JuelFunctionRegistry, JuelHostObject, JuelHostResult, JuelLimits, JuelProgram, JuelResolver, JuelValue } from './types.js';
import { coerceToString, fromJson, JuelError, listValue, toJson } from './values.js';

export type JuelLanguageResult = { readonly ok: true; readonly value: Json } | { readonly ok: false; readonly message: string };

export interface JuelLanguageEvaluatorOptions {
  /** Engine objects and beans. Without one, only the built-in read-only `execution` resolves. */
  readonly resolver?: JuelResolver;
  /** Keep the built-in read-only `execution` active when `resolver` does not resolve `execution`. */
  readonly fallbackExecution?: boolean;
  /** The function mapper. Without one, Camunda 7's context functions (`camundaFunctions` at the context's `now`). */
  readonly functions?: JuelFunctionRegistry;
  readonly limits?: JuelLimits;
}

/**
 * The dispatcher context: the visible variables (the scope chain, inner scopes shadowing outer ones), the engine clock
 * (unused), and optionally the evaluating scope's own variables. Without `local`, the `*Local` reads fall back to the
 * visible set, which is not Camunda 7 semantics (issue #43: the token engine does not pass `local` yet).
 */
export interface JuelLanguageContext {
  readonly variables: { readonly [name: string]: Json };
  readonly now: string;
  readonly local?: { readonly [name: string]: Json };
}

export interface JuelLanguageEvaluator {
  evaluate(program: IrJuelProgram | JuelProgram, context: JuelLanguageContext): JuelLanguageResult;
}

const ok = (value: JuelValue): JuelHostResult => ({ ok: true, value });
const fail = (code: string, message: string): JuelHostResult => ({ ok: false, failure: { code, message } });

function variableName(args: readonly JuelValue[], method: string): string {
  const [name] = args;
  if (name === null || name === undefined) throw new JuelError('juel.host', `execution.${method}: the variable name is null`);
  return coerceToString(name);
}

function variablesMap(variables: { readonly [name: string]: Json }): JuelValue {
  return fromJson(variables as Json);
}

/**
 * A read-only Camunda `DelegateExecution`: `getVariable` and friends read the visible variables, the `*Local` reads read
 * `local` (the evaluating scope's own variables) and fall back to the visible set when `local` is absent (issue #43).
 * Writes report effects, which the language evaluator refuses.
 */
export function readOnlyExecution(variables: { readonly [name: string]: Json }, local: { readonly [name: string]: Json } = variables): JuelHostObject {
  type Scope = { readonly [name: string]: Json };
  const names = (scope: Scope) => (): JuelValue => listValue(Object.keys(scope));
  const read = (scope: Scope, args: readonly JuelValue[], method: string): JuelHostResult => {
    const name = variableName(args, method);
    return ok(Object.hasOwn(scope, name) ? fromJson(scope[name]) : null);
  };
  const has = (scope: Scope, args: readonly JuelValue[], method: string): JuelHostResult => ok(Object.hasOwn(scope, variableName(args, method)));
  const write = (args: readonly JuelValue[], method: string, isLocal: boolean): JuelHostResult => {
    const name = variableName(args, method);
    return { ok: true, value: null, effects: [{ kind: 'setVariable', name, value: toJson(args[1] ?? null), local: isLocal }] };
  };
  const remove = (args: readonly JuelValue[], method: string, isLocal: boolean): JuelHostResult => ({
    ok: true,
    value: null,
    effects: [{ kind: 'removeVariable', name: variableName(args, method), local: isLocal }],
  });
  const methods: Readonly<Record<string, (args: readonly JuelValue[]) => JuelHostResult>> = {
    'getVariable/1': (args) => read(variables, args, 'getVariable'),
    'getVariableLocal/1': (args) => read(local, args, 'getVariableLocal'),
    'hasVariable/1': (args) => has(variables, args, 'hasVariable'),
    'hasVariableLocal/1': (args) => has(local, args, 'hasVariableLocal'),
    'hasVariables/0': () => ok(Object.keys(variables).length > 0),
    'hasVariablesLocal/0': () => ok(Object.keys(local).length > 0),
    'getVariables/0': () => ok(variablesMap(variables)),
    'getVariablesLocal/0': () => ok(variablesMap(local)),
    'getVariableNames/0': () => ok(names(variables)()),
    'getVariableNamesLocal/0': () => ok(names(local)()),
    'setVariable/2': (args) => write(args, 'setVariable', false),
    'setVariableLocal/2': (args) => write(args, 'setVariableLocal', true),
    'removeVariable/1': (args) => remove(args, 'removeVariable', false),
    'removeVariableLocal/1': (args) => remove(args, 'removeVariableLocal', true),
    'toString/0': () => ok('execution'),
  };
  const properties: Readonly<Record<string, () => JuelValue>> = {
    variables: () => variablesMap(variables),
    variablesLocal: () => variablesMap(local),
    variableNames: names(variables),
    variableNamesLocal: names(local),
  };
  return {
    type: 'execution',
    get(property) {
      const getter = properties[property];
      return getter ? ok(getter()) : fail('juel.property-not-found', `property ${property} is not available on the read-only execution`);
    },
    invoke(method, args) {
      const impl = methods[`${method}/${args.length}`];
      if (!impl) return fail('juel.method-not-found', `method ${method} with ${args.length} parameter(s) is not available on the read-only execution`);
      try {
        return impl(args);
      } catch (error) {
        if (error instanceof JuelError) return fail(error.code, error.message);
        throw error;
      }
    },
  };
}

/** The default resolver: `execution` only, resolved ahead of a variable of the same name as Camunda 7 does. */
export function executionResolver(variables: { readonly [name: string]: Json }, local?: { readonly [name: string]: Json }): JuelResolver {
  const execution = readOnlyExecution(variables, local);
  return { contextNames: ['execution'], resolve: (name) => (name === 'execution' ? { kind: 'object', object: execution } : undefined) };
}

function describeEffect(effect: { readonly kind: string; readonly name?: string; readonly object?: string; readonly operation?: string }): string {
  return effect.kind === 'host' ? `${effect.object}.${effect.operation}` : `${effect.kind} ${effect.name}`;
}

/** Wraps a primary resolver so unmatched identifiers fall back to `fallback`. */
export function withFallbackResolver(primary: JuelResolver, fallback: JuelResolver): JuelResolver {
  const names = [...new Set([...(primary.contextNames ?? []), ...(fallback.contextNames ?? [])])];
  return {
    ...(names.length > 0 ? { contextNames: names } : {}),
    resolve: (name) => primary.resolve(name) ?? fallback.resolve(name),
  };
}

/** Resolves named beans (`JuelHostObject`) by identifier; unmatched names return `undefined`. */
export function beanResolver(beans: Readonly<Record<string, JuelHostObject>>): JuelResolver {
  return {
    resolve: (name) => (Object.hasOwn(beans, name) ? { kind: 'object', object: beans[name] } : undefined),
  };
}

/** The JUEL evaluator for the engine's language dispatcher. `now` (workflow time) is read only by the date functions. */
export function createJuelLanguageEvaluator(options: JuelLanguageEvaluatorOptions = {}): JuelLanguageEvaluator {
  const limits = options.limits ?? DEFAULT_JUEL_LIMITS;
  return {
    evaluate(program, context) {
      const exec = executionResolver(context.variables, context.local);
      const resolver = options.resolver ? (options.fallbackExecution ? withFallbackResolver(options.resolver, exec) : options.resolver) : exec;
      const result = evaluateProgram(program, { variables: context.variables, resolver, functions: options.functions ?? camundaFunctions(context.now), limits });
      const label = `JUEL ${JSON.stringify(program.source)}`;
      if (!result.ok) return { ok: false, message: `${label}: ${result.failure.code}: ${result.failure.message}` };
      if (result.effects.length > 0) {
        return {
          ok: false,
          message: `${label}: side effects are not applied by the expression dispatcher (${result.effects.map(describeEffect).join(', ')}); the expression fails closed`,
        };
      }
      return { ok: true, value: result.value };
    },
  };
}

/** The default instance: built-in read-only `execution`, no beans, Camunda 7's context functions at `now`, default limits. */
export const juelLanguageEvaluator: JuelLanguageEvaluator = createJuelLanguageEvaluator();
