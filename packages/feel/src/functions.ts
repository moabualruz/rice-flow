// Function values and argument binding, shared by the interpreter, the built-ins and hosts (DMN invocables).
import type { FeelFunction, FeelInvocationContext, FeelParameter, FeelValue } from './types.js';

/** A parameter that may be omitted (built-in signatures such as `substring(string, start position, length?)`). */
export interface BuiltinParameter extends FeelParameter {
  readonly optional?: boolean;
}

/** The interpreter capabilities built-ins use. A host context without them gets a plain fallback. */
export interface Invoker extends FeelInvocationContext {
  invokeFunction(fn: FeelFunction, args: readonly FeelValue[], names?: readonly string[]): FeelValue;
  fail(code: string, message: string): null;
  tick(n?: number): void;
  checkLength(length: number): void;
}

export function asInvoker(ctx: FeelInvocationContext): Invoker {
  if (typeof (ctx as Partial<Invoker>).invokeFunction === 'function') return ctx as Invoker;
  return {
    env: ctx.env,
    warn: (w) => ctx.warn(w),
    invokeFunction: (fn, args) => fn.invoke(args, ctx),
    fail: (code, message) => {
      ctx.warn({ code, message });
      return null;
    },
    tick: () => {},
    checkLength: () => {},
  };
}

/** A function value implemented in TypeScript (built-ins, closures, DMN invocables). */
export class Fn implements FeelFunction {
  readonly kind = 'function' as const;
  constructor(
    readonly parameters: readonly BuiltinParameter[],
    readonly impl: (args: readonly FeelValue[], ctx: Invoker) => FeelValue,
    readonly name?: string,
    readonly variadic = false,
  ) {}
  invoke(args: readonly FeelValue[], ctx: FeelInvocationContext): FeelValue {
    return this.impl(args, asInvoker(ctx));
  }
}

/** A function value with several signatures (built-ins); the first that binds and converts wins. */
export class Overloaded implements FeelFunction {
  readonly kind = 'function' as const;
  readonly parameters: readonly FeelParameter[];
  readonly variadic: boolean;
  constructor(
    readonly name: string,
    readonly overloads: readonly Fn[],
  ) {
    this.parameters = overloads[0].parameters;
    this.variadic = overloads.some((o) => o.variadic);
  }
  invoke(args: readonly FeelValue[], ctx: FeelInvocationContext): FeelValue {
    return asInvoker(ctx).invokeFunction(this, args);
  }
}

/** Binds positional or named arguments to parameters; undefined when they do not fit the signature. */
export function bind(fn: FeelFunction, args: readonly FeelValue[], names: readonly string[] | undefined): FeelValue[] | undefined {
  const params = fn.parameters as readonly BuiltinParameter[];
  const required = params.filter((p) => !p.optional).length;
  if (names === undefined) {
    if (fn.variadic) return args.length >= Math.max(required, 0) ? [...args] : undefined;
    if (args.length < required || args.length > params.length) return undefined;
    return [...args];
  }
  const byName = new Map<string, FeelValue>();
  for (let i = 0; i < names.length; i++) {
    if (byName.has(names[i])) return undefined;
    byName.set(names[i], args[i]);
  }
  const out: FeelValue[] = [];
  let last = -1;
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    if (byName.has(p.name)) {
      out[i] = byName.get(p.name) as FeelValue;
      byName.delete(p.name);
      last = i;
    } else if (!p.optional) {
      out[i] = null;
      last = Math.max(last, i);
    }
  }
  if (byName.size > 0) return undefined;
  for (let i = 0; i <= last; i++) if (out[i] === undefined) return undefined;
  return out.slice(0, last + 1);
}
