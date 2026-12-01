// The token engine's JUEL language evaluator: the twin of rice-flow-xpath's `xpathLanguageEvaluator`, plugged into
// rice-flow-bpmn-runtime as `byLanguage({ feel, xpath, juel: juelLanguageEvaluator })`. Structural: it depends on no
// rice-flow runtime package. JSON variables in, a JSON value or a failure out; the engine raises a failure as an incident.
//
// The dispatcher cannot apply effects, so a program that reports one (`execution.setVariable`, a bean's host effect)
// fails closed instead of losing the write. Without an injected resolver, `execution` is a built-in read-only Camunda
// execution over the variables, so `${execution.getVariable('x')}` works; any other bean is an unknown identifier.

import { DEFAULT_JUEL_LIMITS, evaluateProgram } from './evaluator.js';
import type { IrJuelProgram, Json, JuelFunctionRegistry, JuelHostObject, JuelHostResult, JuelLimits, JuelProgram, JuelResolver, JuelValue } from './types.js';
import { coerceToString, fromJson, JuelError, listValue, toJson } from './values.js';

export type JuelLanguageResult = { readonly ok: true; readonly value: Json } | { readonly ok: false; readonly message: string };

export interface JuelLanguageEvaluatorOptions {
  /** Engine objects and beans. Without one, only the built-in read-only `execution` resolves. */
  readonly resolver?: JuelResolver;
  readonly functions?: JuelFunctionRegistry;
  readonly limits?: JuelLimits;
}

export interface JuelLanguageEvaluator {
  evaluate(program: IrJuelProgram | JuelProgram, context: { readonly variables: { readonly [name: string]: Json }; readonly now: string }): JuelLanguageResult;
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
 * A read-only Camunda `DelegateExecution` over the expression's variables. Local and non-local reads see the same
 * variables (the dispatcher passes the variables visible at the element). Writes report effects, which the language
 * evaluator refuses.
 */
export function readOnlyExecution(variables: { readonly [name: string]: Json }): JuelHostObject {
  const names = (): JuelValue => listValue(Object.keys(variables));
  const read = (args: readonly JuelValue[], method: string): JuelHostResult => {
    const name = variableName(args, method);
    return ok(Object.hasOwn(variables, name) ? fromJson(variables[name]) : null);
  };
  const has = (args: readonly JuelValue[], method: string): JuelHostResult => ok(Object.hasOwn(variables, variableName(args, method)));
  const write = (args: readonly JuelValue[], method: string, local: boolean): JuelHostResult => {
    const name = variableName(args, method);
    return { ok: true, value: null, effects: [{ kind: 'setVariable', name, value: toJson(args[1] ?? null), local }] };
  };
  const remove = (args: readonly JuelValue[], method: string, local: boolean): JuelHostResult => ({
    ok: true,
    value: null,
    effects: [{ kind: 'removeVariable', name: variableName(args, method), local }],
  });
  const methods: Readonly<Record<string, (args: readonly JuelValue[]) => JuelHostResult>> = {
    'getVariable/1': (args) => read(args, 'getVariable'),
    'getVariableLocal/1': (args) => read(args, 'getVariableLocal'),
    'hasVariable/1': (args) => has(args, 'hasVariable'),
    'hasVariableLocal/1': (args) => has(args, 'hasVariableLocal'),
    'hasVariables/0': () => ok(Object.keys(variables).length > 0),
    'getVariables/0': () => ok(variablesMap(variables)),
    'getVariablesLocal/0': () => ok(variablesMap(variables)),
    'getVariableNames/0': names,
    'getVariableNamesLocal/0': names,
    'setVariable/2': (args) => write(args, 'setVariable', false),
    'setVariableLocal/2': (args) => write(args, 'setVariableLocal', true),
    'removeVariable/1': (args) => remove(args, 'removeVariable', false),
    'removeVariableLocal/1': (args) => remove(args, 'removeVariableLocal', true),
    'toString/0': () => ok('execution'),
  };
  const properties: Readonly<Record<string, () => JuelValue>> = {
    variables: () => variablesMap(variables),
    variablesLocal: () => variablesMap(variables),
    variableNames: names,
    variableNamesLocal: names,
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
export function executionResolver(variables: { readonly [name: string]: Json }): JuelResolver {
  const execution = readOnlyExecution(variables);
  return { contextNames: ['execution'], resolve: (name) => (name === 'execution' ? { kind: 'object', object: execution } : undefined) };
}

function describeEffect(effect: { readonly kind: string; readonly name?: string; readonly object?: string; readonly operation?: string }): string {
  return effect.kind === 'host' ? `${effect.object}.${effect.operation}` : `${effect.kind} ${effect.name}`;
}

/** The JUEL evaluator for the engine's language dispatcher. `now` is not read: JUEL has no clock of its own. */
export function createJuelLanguageEvaluator(options: JuelLanguageEvaluatorOptions = {}): JuelLanguageEvaluator {
  const limits = options.limits ?? DEFAULT_JUEL_LIMITS;
  return {
    evaluate(program, context) {
      const resolver = options.resolver ?? executionResolver(context.variables);
      const result = evaluateProgram(program, { variables: context.variables, resolver, functions: options.functions, limits });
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

/** The default instance: built-in read-only `execution`, no beans, no functions, default limits. */
export const juelLanguageEvaluator: JuelLanguageEvaluator = createJuelLanguageEvaluator();
