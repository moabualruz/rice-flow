// Evaluation of a CompiledDmn: the DRG (required decisions, input data, business knowledge models, decision services,
// imports), every boxed expression, all decision table hit policies and aggregations, and DMN 1.5 type conformance with
// the implicit conversions. Errors never throw: an erroneous expression evaluates to null and records an error on the
// decision being evaluated.
import {
  compare,
  conforms,
  conformsWithConversion,
  context,
  equals,
  type FeelContext,
  type FeelEnvironment,
  type FeelEvaluator,
  type FeelFunction,
  type FeelInvocationContext,
  type FeelProgram,
  type FeelType,
  type FeelTypeRegistry,
  type FeelValue,
  int,
  kindOf,
  list,
  literal,
} from '@moabualruz/rice-flow-feel';
import { itemKey, parseTypeRef } from './typeref.js';
import type { CompiledDmn, CompiledElement, CompiledExpression, CompiledModel, DecisionTrace, DmnEnvironment, DmnResult, ElementRef } from './types.js';

type Scope = Map<string, FeelValue>;
type Element<K extends CompiledElement['kind']> = Extract<CompiledElement, { kind: K }>;

const key = (ref: ElementRef) => `${ref.namespace}#${ref.id}`;

/** An evaluation request; the compiled models are read only. */
export class Run {
  readonly traces: DecisionTrace[] = [];
  private readonly memo = new Map<string, FeelValue>();
  private readonly functions = new Map<string, FeelFunction>();
  private readonly errorFrames: { errors: string[]; matched: string[] }[] = [{ errors: [], matched: [] }];
  private readonly registries = new Map<string, FeelTypeRegistry>();
  private readonly typeOwners = new Map<string, CompiledModel>();
  /** Element values supplied instead of evaluated (decision service parameters). */
  private readonly overrides: Map<string, FeelValue>;
  private readonly active = new Set<string>();

  constructor(
    readonly compiled: CompiledDmn,
    readonly feel: FeelEvaluator,
    readonly env: DmnEnvironment,
    readonly input: FeelContext,
    overrides?: Map<string, FeelValue>,
  ) {
    this.overrides = overrides ?? new Map();
    for (const model of Object.values(compiled.models)) {
      for (const key of Object.keys(model.types)) this.typeOwners.set(key, model);
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // Models, inputs and errors.

  model(namespace: string): CompiledModel {
    return this.compiled.models[namespace];
  }

  element(ref: ElementRef): CompiledElement {
    return this.model(ref.namespace).elements[ref.id];
  }

  /** The import prefix path from the main model to a namespace, for nested input contexts. */
  private prefixPath(namespace: string): string[] | undefined {
    const start = this.compiled.namespace;
    if (namespace === start) return [];
    const seen = new Set([start]);
    const queue: [string, string[]][] = [[start, []]];
    while (queue.length > 0) {
      const [ns, path] = queue.shift() as [string, string[]];
      for (const imp of this.model(ns).imports) {
        if (seen.has(imp.namespace)) continue;
        const next = imp.prefix === '' ? path : [...path, imp.prefix];
        if (imp.namespace === namespace) return next;
        seen.add(imp.namespace);
        queue.push([imp.namespace, next]);
      }
    }
    return undefined;
  }

  /** The input context for a model: the request input, or the nested context under its import prefixes. */
  inputFor(namespace: string): ReadonlyMap<string, FeelValue> {
    const path = this.prefixPath(namespace);
    let current: FeelValue = this.input;
    for (const prefix of path ?? []) {
      if (kindOf(current) !== 'context') return new Map();
      current = (current as FeelContext).entries.get(prefix) ?? null;
    }
    return kindOf(current) === 'context' ? (current as FeelContext).entries : new Map();
  }

  error(message: string): null {
    const frame = this.errorFrames[this.errorFrames.length - 1];
    if (frame.errors.length < 50) frame.errors.push(message);
    return null;
  }

  private matched(rules: readonly string[]): void {
    this.errorFrames[this.errorFrames.length - 1].matched.push(...rules);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Types.

  /** The registry key of a type name used in a model. */
  typeKey(namespace: string, name: string): string | undefined {
    if (this.typeOwners.has(name)) return name;
    const lookup = (ns: string, local: string) => {
      const types = this.model(ns).types;
      const id = itemKey(ns, local);
      if (Object.hasOwn(types, id)) return id;
      // Previously compiled models stored qualified names as plain strings.
      const old = `${ns}#${local}`;
      return Object.hasOwn(types, old) ? old : undefined;
    };
    const model = this.model(namespace);
    const local = lookup(namespace, name);
    if (local !== undefined) return local;
    for (const imp of model.imports) {
      if (imp.prefix !== '') continue;
      const imported = lookup(imp.namespace, name);
      if (imported !== undefined) return imported;
    }
    const dot = name.indexOf('.');
    if (dot > 0) {
      const target = model.imports.find((i) => i.prefix === name.slice(0, dot))?.namespace;
      if (target !== undefined) return lookup(target, name.slice(dot + 1));
    }
    return undefined;
  }

  /**
   * The type registry of a model. The constrained registry (coercion of declared types) also checks allowed values and
   * type constraints; the structural one (FEEL `instance of` and typed FEEL parameters) checks the type only.
   */
  registry(namespace: string, constrained = true): FeelTypeRegistry {
    const cacheKey = `${constrained ? 'c' : 's'}${namespace}`;
    let registry = this.registries.get(cacheKey);
    if (!registry) {
      const resolve = (name: string) => {
        const k = this.typeKey(namespace, name);
        return k === undefined ? undefined : this.typeOwners.get(k)?.types[k].type;
      };
      registry = constrained
        ? {
            resolve,
            isInstance: (name, value) => {
              const k = this.typeKey(namespace, name);
              return k !== undefined && this.isInstance(k, value);
            },
          }
        : { resolve: (name) => resolve(name) };
      this.registries.set(cacheKey, registry);
    }
    return registry;
  }

  /** Whether a value conforms to an item definition, its structure and its allowed values and type constraint. */
  private isInstance(typeKey: string, value: FeelValue): boolean {
    const owner = this.typeOwners.get(typeKey);
    if (!owner) return false;
    const def = owner.types[typeKey];
    if (value === null) return true;
    const ns = owner.namespace;
    if (!conforms(value, def.type, this.registry(ns))) return false;
    const test = (program: FeelProgram, v: FeelValue) => this.feel.evaluate(program, this.feelEnv(new Map(), ns), v).value === true;
    if (def.allowedValues) {
      const items = def.collection && kindOf(value) === 'list' ? (value as { items: readonly FeelValue[] }).items : [value];
      if (!items.every((item) => item === null || test(def.allowedValues as FeelProgram, item))) return false;
    }
    if (def.typeConstraint && !test(def.typeConstraint, value)) return false;
    return true;
  }

  type(namespace: string, typeRef: string): FeelType | undefined {
    return parseTypeRef(typeRef, (name) => this.typeKey(namespace, name));
  }

  /** Coerces a value to a typeRef: conforming values (after implicit conversions) pass, others become null with an error. */
  coerce(value: FeelValue, typeRef: string | undefined, namespace: string, what: string): FeelValue {
    if (typeRef === undefined || value === null) return value;
    const type = this.type(namespace, typeRef);
    if (type === undefined) return this.error(`${what}: unknown type ${typeRef}`) ?? value;
    const r = conformsWithConversion(value, type, this.registry(namespace));
    if (r === undefined) return this.error(`${what}: ${literal(value)} does not conform to ${typeRef}`);
    return r.value;
  }

  // -------------------------------------------------------------------------------------------------------------
  // FEEL.

  feelEnv(scope: Scope, namespace: string): FeelEnvironment {
    return { ...this.env, variables: { kind: 'context', entries: scope }, types: this.registry(namespace, false) };
  }

  feelEval(program: FeelProgram, scope: Scope, namespace: string, input?: FeelValue): FeelValue {
    const result = this.feel.evaluate(program, this.feelEnv(scope, namespace), input);
    for (const w of result.warnings) this.error(`${w.code}: ${w.message}`);
    if (result.failure) return this.error(`${result.failure.code}: ${result.failure.message}`);
    return result.value;
  }

  // -------------------------------------------------------------------------------------------------------------
  // DRG.

  /** Evaluates a decision, recording a trace with its own errors and matched rules. */
  decision(ref: ElementRef, dependency = false): FeelValue {
    const k = key(ref);
    if (this.overrides.has(k)) return this.overrides.get(k) as FeelValue;
    if (this.memo.has(k)) return this.memo.get(k) as FeelValue;
    const element = this.element(ref) as Element<'decision'>;
    // A required decision may be supplied as an input (TCK 1162). Always evaluate the requested decision.
    if (dependency) {
      const given = this.inputFor(ref.namespace);
      if (given.has(element.name)) return given.get(element.name) as FeelValue;
    }
    if (this.active.has(k)) return this.error(`decision ${element.name} depends on itself`);
    this.active.add(k);
    this.errorFrames.push({ errors: [], matched: [] });
    let value: FeelValue = null;
    try {
      const scope = this.scope(ref.namespace, element.requires, element.knowledge);
      value = element.logic ? this.expression(element.logic, scope, ref.namespace) : null;
      value = this.coerce(value, element.typeRef, ref.namespace, `decision ${element.name}`);
    } finally {
      this.active.delete(k);
      const frame = this.errorFrames.pop() as { errors: string[]; matched: string[] };
      this.traces.push({ id: element.name, result: value, matchedRules: frame.matched, errors: frame.errors });
    }
    this.memo.set(k, value);
    return value;
  }

  /** The value of an input data element, from the request input (or an override), coerced to its type. */
  inputData(ref: ElementRef): FeelValue {
    const k = key(ref);
    if (this.overrides.has(k)) return this.overrides.get(k) as FeelValue;
    if (this.memo.has(k)) return this.memo.get(k) as FeelValue;
    const element = this.element(ref) as Element<'inputData'>;
    const given = this.inputFor(ref.namespace);
    const value = this.coerce(given.has(element.name) ? (given.get(element.name) as FeelValue) : null, element.typeRef, ref.namespace, `input ${element.name}`);
    this.memo.set(k, value);
    return value;
  }

  /** The scope of an element: its required decisions and inputs, and its knowledge requirements, by scope name. */
  scope(namespace: string, requires: readonly ElementRef[], knowledge: readonly ElementRef[]): Scope {
    const scope: Scope = new Map(this.inputFor(namespace));
    const put = (ref: ElementRef, value: FeelValue) => {
      const name = this.element(ref).name;
      if (ref.namespace === namespace) {
        scope.set(name, value);
        return;
      }
      const prefix = this.model(namespace).imports.find((i) => i.namespace === ref.namespace)?.prefix;
      if (prefix === undefined) return;
      if (prefix === '') {
        scope.set(name, value);
        return;
      }
      const existing = scope.get(prefix);
      const entries = new Map(kindOf(existing ?? null) === 'context' ? (existing as FeelContext).entries : []);
      entries.set(name, value);
      scope.set(prefix, context(entries));
    };
    for (const ref of requires) put(ref, this.element(ref).kind === 'inputData' ? this.inputData(ref) : this.decision(ref, true));
    for (const ref of knowledge) put(ref, this.invocable(ref));
    return scope;
  }

  /** A business knowledge model or decision service as a FEEL function. */
  invocable(ref: ElementRef): FeelValue {
    const k = key(ref);
    const known = this.functions.get(k);
    if (known) return known;
    const element = this.element(ref);
    let fn: FeelFunction | null = null;
    if (element.kind === 'businessKnowledgeModel') fn = this.bkmFunction(ref, element);
    else if (element.kind === 'decisionService') fn = this.serviceFunction(ref, element);
    if (fn) this.functions.set(k, fn);
    return fn;
  }

  /**
   * A business knowledge model as a function. Its logic (and so its knowledge requirements) is evaluated on first
   * invocation, so mutually recursive models work.
   */
  private bkmFunction(ref: ElementRef, element: Element<'businessKnowledgeModel'>): FeelFunction | null {
    const logic = element.logic;
    const parameters =
      logic?.kind === 'function'
        ? logic.parameters.map((p) => {
            const type = p.typeRef === undefined ? undefined : this.type(ref.namespace, p.typeRef);
            return type ? { name: p.name, type } : { name: p.name };
          })
        : [];
    let inner: FeelFunction | null | undefined;
    const resolveInner = (): FeelFunction | null => {
      if (inner === undefined) {
        const scope = this.scope(ref.namespace, [], element.knowledge);
        const value = logic ? this.expression(logic, scope, ref.namespace) : null;
        inner = kindOf(value) === 'function' ? (value as FeelFunction) : null;
      }
      return inner;
    };
    // A BKM whose type is a function type coerces its result to the function's result type.
    const type = element.typeRef === undefined ? undefined : this.type(ref.namespace, element.typeRef);
    const resolved = type?.kind === 'named' ? this.registry(ref.namespace).resolve(type.name) : type;
    const resultType = resolved?.kind === 'function' ? resolved.result : undefined;
    return this.makeFunction(
      parameters,
      (args, ctx) => {
        const fn = resolveInner();
        if (fn === null) return logic ? this.error(`${element.name} has no function logic`) : null;
        const r = fn.invoke(args, ctx);
        if (r === null || resultType === undefined) return r;
        const c = conformsWithConversion(r, resultType, this.registry(ref.namespace));
        return c === undefined ? this.error(`${element.name}: result does not conform to ${element.typeRef}`) : c.value;
      },
      element.name,
    );
  }

  private serviceFunction(ref: ElementRef, element: Element<'decisionService'>): FeelFunction {
    // DMN 1.5 6.3.4: the parameters are the input data, then the input decisions
    const params = [...element.inputData, ...element.inputDecisions];
    return this.makeFunction(
      params.map((p) => ({ name: this.element(p).name })),
      (args) => {
        const overrides = new Map<string, FeelValue>();
        for (let i = 0; i < params.length; i++) {
          const p = params[i];
          const target = this.element(p);
          const value = args[i] ?? null;
          const type = target.typeRef === undefined ? undefined : this.type(p.namespace, target.typeRef);
          const converted = type === undefined || value === null ? { value } : conformsWithConversion(value, type, this.registry(p.namespace));
          // A parameter that does not conform means the service is not invoked
          if (converted === undefined) return this.error(`parameter ${target.name}: ${literal(value)} does not conform to ${target.typeRef}`);
          overrides.set(key(p), converted.value);
        }
        const outputs = this.service(ref, element, overrides);
        return outputs.size === 1 ? ([...outputs.values()][0] as FeelValue) : context(outputs);
      },
      element.name,
    );
  }

  /** Evaluates a decision service in a nested run whose inputs are the given overrides. */
  service(ref: ElementRef, element: Element<'decisionService'>, overrides: Map<string, FeelValue>): Map<string, FeelValue> {
    const nested = new Run(this.compiled, this.feel, this.env, context([]), overrides);
    const outputs = new Map<string, FeelValue>();
    for (const out of element.outputs) outputs.set(this.element(out).name, nested.decision(out));
    for (const trace of nested.traces) this.traces.push(trace);
    for (const trace of nested.traces) for (const e of trace.errors) this.error(e);
    if (element.typeRef !== undefined) {
      // The service type is a function type (its result is the output) or the type of the output itself
      const declared = this.type(ref.namespace, element.typeRef);
      const resolved = declared?.kind === 'named' ? this.registry(ref.namespace).resolve(declared.name) : declared;
      const resultType = resolved?.kind === 'function' ? resolved.result : declared;
      const check = (value: FeelValue) => {
        if (value === null || resultType === undefined) return value;
        const c = conformsWithConversion(value, resultType, this.registry(ref.namespace));
        return c === undefined ? this.error(`decision service ${element.name}: ${literal(value)} does not conform to ${element.typeRef}`) : c.value;
      };
      if (outputs.size === 1) {
        const [name, value] = [...outputs][0];
        outputs.set(name, check(value));
      } else if (check(context(outputs)) === null) for (const name of outputs.keys()) outputs.set(name, null);
    }
    return outputs;
  }

  makeFunction(parameters: FeelFunction['parameters'], impl: (args: readonly FeelValue[], ctx: FeelInvocationContext) => FeelValue, name?: string): FeelFunction {
    return { kind: 'function', ...(name ? { name } : {}), parameters, invoke: (args, ctx) => impl(args, ctx) };
  }

  // -------------------------------------------------------------------------------------------------------------
  // Boxed expressions.

  expression(expr: CompiledExpression, scope: Scope, ns: string): FeelValue {
    const value = this.expressionValue(expr, scope, ns);
    return this.coerce(value, expr.typeRef, ns, `${expr.kind} expression`);
  }

  private expressionValue(expr: CompiledExpression, scope: Scope, ns: string): FeelValue {
    switch (expr.kind) {
      case 'literal':
        if (expr.error) return this.error(expr.error);
        return expr.program ? this.feelEval(expr.program, scope, ns) : null;
      case 'context': {
        const inner = new Map(scope);
        const entries = new Map<string, FeelValue>();
        for (const entry of expr.entries) {
          let value = entry.value ? this.expression(entry.value, inner, ns) : null;
          if (entry.name === undefined) return value;
          value = this.coerce(value, entry.typeRef, ns, `context entry ${entry.name}`);
          inner.set(entry.name, value);
          entries.set(entry.name, value);
        }
        return context(entries);
      }
      case 'decisionTable':
        return this.decisionTable(expr, scope, ns);
      case 'invocation':
        return this.invocation(expr, scope, ns);
      case 'list':
        return list(expr.items.map((item) => this.expression(item, scope, ns)));
      case 'relation':
        return list(
          expr.rows.map((row) =>
            context(expr.columns.map((column, i) => [column, row[i] ? this.expression(row[i] as CompiledExpression, scope, ns) : null] as [string, FeelValue])),
          ),
        );
      case 'function':
        return this.functionDefinition(expr, scope, ns);
      case 'conditional': {
        // A boxed conditional, unlike FEEL if, needs a boolean condition (null selects else)
        const condition = this.expression(expr.if, scope, ns);
        if (condition !== null && typeof condition !== 'boolean') return this.error(`the condition is not a boolean: ${literal(condition)}`);
        return condition === true ? this.expression(expr.then, scope, ns) : this.expression(expr.else, scope, ns);
      }
      case 'filter': {
        // Boxed iteration takes a list (a single value is not converted) and a boolean per item
        const items = this.iteration(this.expression(expr.in, scope, ns));
        if (items === null) return null;
        const kept: FeelValue[] = [];
        for (const item of items) {
          const inner = new Map(scope);
          if (kindOf(item) === 'context') for (const [k, v] of (item as FeelContext).entries) inner.set(k, v);
          inner.set('item', item);
          const r = this.expression(expr.match, inner, ns);
          if (typeof r !== 'boolean') return this.error(`the filter match is not a boolean: ${literal(r)}`);
          if (r) kept.push(item);
        }
        return list(kept);
      }
      case 'for': {
        const items = this.iteration(this.expression(expr.in, scope, ns));
        if (items === null) return null;
        const results: FeelValue[] = [];
        for (const item of items) {
          const inner = new Map(scope);
          inner.set(expr.variable, item);
          inner.set('partial', list([...results]));
          results.push(this.expression(expr.return, inner, ns));
        }
        return list(results);
      }
      default: {
        const items = this.iteration(this.expression(expr.in, scope, ns));
        if (items === null) return null;
        const results: boolean[] = [];
        for (const item of items) {
          const inner = new Map(scope);
          inner.set(expr.variable, item);
          const r = this.expression(expr.satisfies, inner, ns);
          if (typeof r !== 'boolean') return this.error(`satisfies is not a boolean: ${literal(r)}`);
          results.push(r);
        }
        return expr.kind === 'some' ? results.some((r) => r) : results.every((r) => r);
      }
    }
  }

  private iteration(value: FeelValue): readonly FeelValue[] | null {
    if (kindOf(value) !== 'list') return this.error(`the iteration context is not a list: ${literal(value)}`);
    return (value as { items: readonly FeelValue[] }).items;
  }

  private functionDefinition(expr: Extract<CompiledExpression, { kind: 'function' }>, scope: Scope, ns: string): FeelValue {
    const parameters = expr.parameters.map((p) => {
      const type = p.typeRef === undefined ? undefined : this.type(ns, p.typeRef);
      return type ? { name: p.name, type } : { name: p.name };
    });
    if (expr.functionKind === 'PMML') return this.error('PMML functions are not supported');
    if (expr.functionKind === 'Java') {
      const definition = expr.body ? this.expression(expr.body, scope, ns) : null;
      const external = kindOf(definition) === 'context' ? this.env.externalFunctions?.resolve(context([['java', definition]])) : undefined;
      if (!external) return this.error('the Java function is not available');
      return this.makeFunction(parameters, (args) => external(args));
    }
    const body = expr.body;
    return this.makeFunction(parameters, (args) => {
      const inner = new Map(scope);
      expr.parameters.forEach((p, i) => {
        inner.set(p.name, this.coerce(args[i] ?? null, p.typeRef, ns, `parameter ${p.name}`));
      });
      return body ? this.expression(body, inner, ns) : null;
    });
  }

  private invocation(expr: Extract<CompiledExpression, { kind: 'invocation' }>, scope: Scope, ns: string): FeelValue {
    const fn = expr.function ? this.expression(expr.function, scope, ns) : null;
    if (kindOf(fn) !== 'function') return this.error('the invoked value is not a function');
    const target = fn as FeelFunction;
    const args: FeelValue[] = target.parameters.map(() => null);
    for (const binding of expr.bindings) {
      const index = target.parameters.findIndex((p) => p.name === binding.name);
      if (index < 0) return this.error(`the function has no parameter ${binding.name}`);
      args[index] = binding.value ? this.expression(binding.value, scope, ns) : null;
    }
    const sink: FeelInvocationContext = { env: this.feelEnv(scope, ns), warn: (w) => this.error(`${w.code}: ${w.message}`) };
    for (let i = 0; i < args.length; i++) {
      const type = target.parameters[i].type;
      if (type === undefined || args[i] === null) continue;
      const c = conformsWithConversion(args[i], type, this.registry(ns));
      if (c === undefined) return this.error(`argument ${target.parameters[i].name} does not conform`);
      args[i] = c.value;
    }
    return target.invoke(args, sink);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Decision tables (DMN 1.5 8.3).

  private decisionTable(table: Extract<CompiledExpression, { kind: 'decisionTable' }>, scope: Scope, ns: string): FeelValue {
    const inputs: FeelValue[] = [];
    for (const input of table.inputs) {
      let value = input.expression ? this.expression(input.expression, scope, ns) : null;
      value = this.coerce(value, input.typeRef, ns, 'decision table input');
      if (input.allowedValues && value !== null && this.feelEval(input.allowedValues, scope, ns, value) !== true) {
        return this.error(`decision table input ${literal(value)} is not one of its input values`);
      }
      inputs.push(value);
    }
    const matched: (typeof table.rules)[number][] = [];
    for (const rule of table.rules) {
      let match = true;
      for (let i = 0; i < rule.inputs.length && match; i++) {
        const test = rule.inputs[i];
        if (test === null) continue;
        match = this.feelEval(test, scope, ns, inputs[i] ?? null) === true;
      }
      if (match) matched.push(rule);
    }
    this.matched(matched.map((r) => r.id));
    const single = table.outputs.length <= 1;
    const outputOf = (rule: (typeof table.rules)[number]): FeelValue | undefined => {
      const values: [string, FeelValue][] = [];
      for (let i = 0; i < table.outputs.length; i++) {
        const output = table.outputs[i];
        let value = rule.outputs[i] ? this.expression(rule.outputs[i], scope, ns) : null;
        value = this.coerce(value, output.typeRef, ns, 'decision table output');
        if (output.allowedValues && value !== null && this.feelEval(output.allowedValues, scope, ns, value) !== true) {
          this.error(`decision table output ${literal(value)} is not one of its output values`);
          return undefined;
        }
        values.push([output.name ?? '', value]);
      }
      return single ? (values[0]?.[1] ?? null) : context(values);
    };
    const results: FeelValue[] = [];
    for (const rule of matched) {
      const r = outputOf(rule);
      if (r === undefined) return null;
      results.push(r);
      if (table.hitPolicy === 'FIRST') break;
    }
    const defaults = (): FeelValue => {
      if (!table.outputs.some((o) => o.defaultValue)) return null;
      const values = table.outputs.map((o) => [o.name ?? '', o.defaultValue ? this.expression(o.defaultValue, scope, ns) : null] as [string, FeelValue]);
      return single ? values[0][1] : context(values);
    };
    switch (table.hitPolicy) {
      case 'UNIQUE':
        if (results.length > 1) return this.error(`UNIQUE hit policy: ${results.length} rules matched`);
        return results.length === 1 ? results[0] : defaults();
      case 'ANY':
        if (results.length === 0) return defaults();
        if (results.some((r) => equals(r, results[0]) !== true)) return this.error('ANY hit policy: matched rules have different outputs');
        return results[0];
      case 'FIRST':
        return results.length > 0 ? results[0] : defaults();
      case 'PRIORITY':
        return results.length > 0 ? this.byPriority(table, results, scope, ns)[0] : defaults();
      case 'RULE ORDER':
        return results.length > 0 ? list(results) : defaults();
      case 'OUTPUT ORDER':
        return results.length > 0 ? list(this.byPriority(table, results, scope, ns)) : defaults();
      default:
        return this.collect(table, results, defaults);
    }
  }

  private byPriority(table: Extract<CompiledExpression, { kind: 'decisionTable' }>, results: FeelValue[], scope: Scope, ns: string): FeelValue[] {
    const priorities = table.outputs.map((o) => {
      const p = o.priorities ? this.feelEval(o.priorities, scope, ns) : null;
      return kindOf(p) === 'list' ? (p as { items: readonly FeelValue[] }).items : [];
    });
    const rank = (r: FeelValue) =>
      table.outputs.map((o, i) => {
        const v = table.outputs.length <= 1 ? r : ((r as FeelContext).entries.get(o.name ?? '') ?? null);
        const index = priorities[i].findIndex((p) => equals(p, v) === true);
        return index < 0 ? Number.MAX_SAFE_INTEGER : index;
      });
    const ranked = results.map((r, i) => ({ r, i, rank: rank(r) }));
    ranked.sort((a, b) => {
      for (let k = 0; k < a.rank.length; k++) if (a.rank[k] !== b.rank[k]) return a.rank[k] - b.rank[k];
      return a.i - b.i;
    });
    return ranked.map((x) => x.r);
  }

  private collect(table: Extract<CompiledExpression, { kind: 'decisionTable' }>, results: FeelValue[], defaults: () => FeelValue): FeelValue {
    if (!table.aggregation) return results.length > 0 ? list(results) : defaults();
    if (table.outputs.length > 1) return this.error('an aggregation needs a single output');
    if (table.aggregation === 'COUNT') return int(results.length);
    if (results.length === 0) return defaults();
    if (table.aggregation === 'SUM') {
      if (!results.every((r) => kindOf(r) === 'number')) return this.error('SUM needs numbers');
      return this.sum(results);
    }
    let best = results[0];
    for (const r of results) {
      const c = compare(r, best);
      if (c === undefined) return this.error(`${table.aggregation} needs comparable outputs`);
      if ((table.aggregation === 'MIN' && c < 0) || (table.aggregation === 'MAX' && c > 0)) best = r;
    }
    return best;
  }

  private sum(values: FeelValue[]): FeelValue {
    const names = values.map((_, i) => `v${i}`);
    const program = this.feel.compileExpression(names.join(' + '), names);
    if (program.kind === 'diagnostics') return null;
    return this.feelEval(program, new Map(values.map((v, i) => [`v${i}`, v])), this.compiled.namespace);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Results.

  /** The result; errors recorded outside any decision (an invocable called directly) form a trace named `name`. */
  result(outputs: Record<string, FeelValue>, name?: string): DmnResult {
    const root = this.errorFrames[0];
    if (name !== undefined && (root.errors.length > 0 || root.matched.length > 0)) {
      this.traces.push({ id: name, result: outputs[name] ?? null, matchedRules: root.matched, errors: root.errors });
    }
    return { outputs, decisions: this.traces };
  }

  /** Finds an element of the main model by name, or of an imported model by its prefixed name (`b.decision001`). */
  lookup(name: string, kinds: readonly CompiledElement['kind'][], namespace = this.compiled.namespace): ElementRef | undefined {
    const model = this.model(namespace);
    const id = model.byName[name] ?? (model.elements[name] ? name : undefined);
    if (id !== undefined && kinds.includes(model.elements[id].kind)) return { namespace, id };
    for (const imp of model.imports) {
      if (imp.prefix === '') {
        const found = this.lookup(name, kinds, imp.namespace);
        if (found) return found;
      } else if (name.startsWith(`${imp.prefix}.`)) {
        const found = this.lookup(name.slice(imp.prefix.length + 1), kinds, imp.namespace);
        if (found) return found;
      }
    }
    return undefined;
  }
}
