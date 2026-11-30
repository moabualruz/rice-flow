// The FEEL interpreter: walks the JSON AST under explicit step, depth and size limits. FEEL semantic errors evaluate to
// null and record a warning; only an exceeded limit aborts (LimitExceeded), which the evaluator reports as a failure.
import type { Ast, Iter } from './ast.js';
import { builtin } from './builtins.js';
import { conformsWithConversion, convertTo } from './conversion.js';
import { bind, Fn, type Invoker, Overloaded } from './functions.js';
import { Decimal, dec, int, isNumber, type Num, num, parseNumber } from './number.js';
import { normalizeName } from './parser.js';
import * as T from './temporal.js';
import type {
  FeelContext,
  FeelDate,
  FeelDateTime,
  FeelDaysTimeDuration,
  FeelEnvironment,
  FeelFunction,
  FeelList,
  FeelParameter,
  FeelRange,
  FeelTime,
  FeelType,
  FeelValue,
  FeelWarning,
  FeelYearsMonthsDuration,
} from './types.js';
import { compare, context, equals, isContext, isFunction, isList, isRange, kindOf, list, range } from './values.js';

export class LimitExceeded extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** A lexical scope. The root scope reads the environment variables. */
export class Scope {
  private normalized: Map<string, string> | undefined;
  constructor(
    readonly vars: ReadonlyMap<string, FeelValue>,
    readonly parent?: Scope,
    readonly contextItem = false,
  ) {}

  lookup(name: string): FeelValue | undefined {
    for (let s: Scope | undefined = this; s !== undefined; s = s.parent) {
      if (s.vars.has(name)) return s.vars.get(name) as FeelValue;
      const key = s.normalizedKey(name);
      if (key !== undefined) return s.vars.get(key) as FeelValue;
    }
    return undefined;
  }

  private normalizedKey(name: string): string | undefined {
    if (this.normalized === undefined) {
      this.normalized = new Map();
      for (const key of this.vars.keys()) {
        const n = normalizeName(key);
        if (n !== key && !this.normalized.has(n)) this.normalized.set(n, key);
      }
    }
    return this.normalized.get(normalizeName(name));
  }

  child(vars: ReadonlyMap<string, FeelValue>, contextItem = false): Scope {
    return new Scope(vars, this, contextItem);
  }

  /** True inside a filter over context items, where a name an item lacks is null rather than an error. */
  inContextItem(): boolean {
    for (let s: Scope | undefined = this; s !== undefined; s = s.parent) if (s.contextItem) return true;
    return false;
  }
}

const numCache = new WeakMap<object, FeelValue>();
const usesInputCache = new WeakMap<object, boolean>();

export class Interpreter implements Invoker {
  readonly warnings: FeelWarning[] = [];
  private steps = 0;
  private depth = 0;

  constructor(readonly env: FeelEnvironment) {}

  warn(warning: FeelWarning): void {
    if (this.warnings.length < 100) this.warnings.push(warning);
  }

  fail(code: string, message: string): null {
    this.warn({ code, message });
    return null;
  }

  tick(n = 1): void {
    this.steps += n;
    if (this.steps > this.env.limits.maxSteps) throw new LimitExceeded('feel.limit.steps', `evaluation exceeded ${this.env.limits.maxSteps} steps`);
  }

  checkLength(length: number): void {
    if (length > this.env.limits.maxListLength) throw new LimitExceeded('feel.limit.length', `a list or string exceeded ${this.env.limits.maxListLength} elements`);
  }

  enter(): void {
    this.depth++;
    if (this.depth > this.env.limits.maxDepth) throw new LimitExceeded('feel.limit.depth', `evaluation exceeded depth ${this.env.limits.maxDepth}`);
  }

  leave(): void {
    this.depth--;
  }

  eval(node: Ast, scope: Scope): FeelValue {
    this.tick();
    this.enter();
    try {
      return this.evalNode(node, scope);
    } finally {
      this.leave();
    }
  }

  private evalNode(node: Ast, scope: Scope): FeelValue {
    switch (node.t) {
      case 'num': {
        let v = numCache.get(node);
        if (v === undefined) {
          v = parseNumber(node.v) ?? null;
          numCache.set(node, v);
        }
        return v;
      }
      case 'str':
        return node.v;
      case 'bool':
        return node.v;
      case 'null':
        return null;
      case 'name':
        return this.name(node.n, scope);
      case 'input': {
        const v = scope.lookup('?');
        return v === undefined ? this.fail('feel.unknown-name', 'no input value (?) in scope') : v;
      }
      case 'at':
        return this.atLiteral(node.v);
      case 'list': {
        this.checkLength(node.items.length);
        return list(node.items.map((item) => this.eval(item, scope)));
      }
      case 'ctx': {
        const entries = new Map<string, FeelValue>();
        const inner = scope.child(entries);
        for (const [key, value] of node.entries) {
          if (entries.has(key)) return this.fail('feel.duplicate-key', `duplicate context key ${JSON.stringify(key)}`);
          entries.set(key, this.eval(value, inner));
        }
        return { kind: 'context', entries };
      }
      case 'path':
        return this.path(this.eval(node.e, scope), node.n);
      case 'filter':
        return this.filter(node, scope);
      case 'call':
        return this.call(
          node.f,
          scope,
          node.args.map((a) => this.eval(a, scope)),
          undefined,
        );
      case 'callNamed':
        return this.call(
          node.f,
          scope,
          node.args.map(([, a]) => this.eval(a, scope)),
          node.args.map(([n]) => n),
        );
      case 'arith':
        return arithmetic(node.op, this.eval(node.l, scope), this.eval(node.r, scope), this);
      case 'neg':
        return negate(this.eval(node.e, scope), this);
      case 'cmp':
        return this.compareOrWarn(node.op, this.eval(node.l, scope), this.eval(node.r, scope));
      case 'between': {
        const v = this.eval(node.e, scope);
        const lo = this.eval(node.lo, scope);
        const hi = this.eval(node.hi, scope);
        if (v === null || lo === null || hi === null) return this.fail('feel.null-operand', 'between with a null operand');
        return and3(this.compareOrWarn('>=', v, lo), this.compareOrWarn('<=', v, hi));
      }
      case 'in': {
        const v = this.eval(node.e, scope);
        if (v === null) return this.fail('feel.null-operand', 'in with a null operand');
        return this.testsMatch(v, node.tests, scope, true);
      }
      case 'and': {
        const l = this.eval(node.l, scope);
        if (l === false) return false;
        return and3(asBool(l), asBool(this.eval(node.r, scope)));
      }
      case 'or': {
        const l = this.eval(node.l, scope);
        if (l === true) return true;
        return or3(asBool(l), asBool(this.eval(node.r, scope)));
      }
      case 'if':
        return this.eval(node.c, scope) === true ? this.eval(node.a, scope) : this.eval(node.b, scope);
      case 'for':
        return this.forLoop(node.iters, node.body, scope);
      case 'some':
      case 'every':
        return this.quantified(node.t, node.iters, node.cond, scope);
      case 'instanceOf':
        return this.instanceOf(this.eval(node.e, scope), node.type);
      case 'fn':
        return this.functionDefinition(node, scope);
      case 'interval': {
        const lo = node.lo === null ? null : this.eval(node.lo, scope);
        const hi = node.hi === null ? null : this.eval(node.hi, scope);
        return makeRange(lo, hi, node.loIn, node.hiIn, this);
      }
      case 'unaryCmp':
        return unaryRange(node.op, this.eval(node.e, scope), this);
      case 'tests': {
        const input = scope.lookup('?');
        const r = this.testsMatch(input === undefined ? null : input, node.items, scope);
        return node.negated ? not3(r) : r;
      }
      case 'any':
        return true;
    }
  }

  /** A comparison whose undefined (null) result is a FEEL error, except equality with null, which is defined. */
  compareOrWarn(op: string, a: FeelValue, b: FeelValue): boolean | null {
    const r = comparison(op, a, b);
    if (r === null && a !== null && b !== null) this.warn({ code: 'feel.incomparable', message: `cannot compare ${kindOf(a)} ${op} ${kindOf(b)}` });
    return r;
  }

  name(name: string, scope: Scope): FeelValue {
    const v = scope.lookup(name);
    if (v !== undefined) return v;
    const f = builtin(name);
    if (f) return f;
    if (scope.inContextItem()) return null;
    return this.fail('feel.unknown-name', `unknown name ${JSON.stringify(name)}`);
  }

  private atLiteral(text: string): FeelValue {
    let v: FeelValue | undefined;
    if (/^-?P/.test(text)) v = T.parseYearsMonthsDuration(text) ?? T.parseDaysTimeDuration(text);
    else if (/^-?\d{4,}-\d{2}-\d{2}T/.test(text)) v = T.parseDateTime(text);
    else if (/^\d{2}:/.test(text)) v = T.parseTime(text);
    else v = T.parseDate(text);
    return v ?? this.fail('feel.invalid-literal', `invalid temporal literal @${JSON.stringify(text)}`);
  }

  path(base: FeelValue, name: string, quiet = false): FeelValue {
    const k = kindOf(base);
    if (k === 'null') return this.fail('feel.null-path', `cannot select ${JSON.stringify(name)} from null`);
    if (k === 'context') {
      const entries = (base as FeelContext).entries;
      if (entries.has(name)) return entries.get(name) as FeelValue;
      const key = [...entries.keys()].find((key) => normalizeName(key) === normalizeName(name));
      if (key !== undefined) return entries.get(key) as FeelValue;
      return quiet ? null : this.fail('feel.missing-key', `no context entry ${JSON.stringify(name)}`);
    }
    if (k === 'list') {
      const items = (base as FeelList).items;
      this.tick(items.length);
      return list(items.map((item) => (item === null ? null : this.path(item, name, true))));
    }
    const value = property(base, name);
    return value === undefined ? this.fail('feel.missing-property', `no property ${JSON.stringify(name)} on ${k}`) : value;
  }

  private filter(node: Extract<Ast, { t: 'filter' }>, scope: Scope): FeelValue {
    const base = this.eval(node.e, scope);
    if (base === null) return null;
    const items = isList(base) ? base.items : [base];
    const itemScope = (item: FeelValue) => {
      const vars = new Map<string, FeelValue>([['item', item]]);
      if (isContext(item)) for (const [k, v] of item.entries) vars.set(k, v);
      return scope.child(vars, isContext(item));
    };
    if (items.length === 0) {
      const probe = this.eval(node.f, itemScope(null));
      return isNumber(probe) ? null : list([]);
    }
    const out: FeelValue[] = [];
    for (let i = 0; i < items.length; i++) {
      const r = this.eval(node.f, itemScope(items[i]));
      if (i === 0 && isNumber(r)) {
        const index = dec(r);
        if (!index.isInteger()) return this.fail('feel.invalid-index', 'a list index must be an integer');
        const n = index.toNumber();
        const at = n > 0 ? n - 1 : items.length + n;
        if (n === 0 || at < 0 || at >= items.length) return null;
        return items[at];
      }
      if (r === true) out.push(items[i]);
    }
    return list(out);
  }

  private call(f: Ast, scope: Scope, args: FeelValue[], names: string[] | undefined): FeelValue {
    let fn: FeelValue | undefined;
    if (f.t === 'name') {
      const v = scope.lookup(f.n);
      fn = v !== undefined ? v : builtin(f.n);
      if (fn === undefined) return this.fail('feel.unknown-function', `unknown function ${JSON.stringify(f.n)}`);
    } else fn = this.eval(f, scope);
    if (!isFunction(fn)) return this.fail('feel.not-a-function', 'invocation of a value that is not a function');
    return this.invokeFunction(fn, args, names);
  }

  /** Binds positional or named arguments to a function's parameters, converts them and invokes it. */
  invokeFunction(fn: FeelFunction, args: readonly FeelValue[], names?: readonly string[]): FeelValue {
    const overloads = fn instanceof Overloaded ? fn.overloads : [fn];
    for (const candidate of overloads) {
      const bound = bind(candidate, args, names);
      if (bound === undefined) continue;
      const converted: FeelValue[] = [];
      let ok = true;
      for (let i = 0; i < bound.length; i++) {
        const param = candidate.parameters[Math.min(i, candidate.parameters.length - 1)];
        const type = param?.type;
        if (type === undefined || type.kind === 'any') {
          converted.push(bound[i]);
          continue;
        }
        const c = conformsWithConversion(bound[i], type, this.env.types);
        if (c === undefined) {
          ok = false;
          break;
        }
        converted.push(c.value);
      }
      if (!ok) {
        if (overloads.length > 1) continue;
        return this.fail('feel.invalid-argument', `invalid argument type for ${fn.name ?? 'function'}`);
      }
      this.enter();
      try {
        return candidate.invoke(converted, this);
      } finally {
        this.leave();
      }
    }
    return this.fail('feel.invalid-arguments', `no matching signature for ${fn.name ?? 'function'}`);
  }

  testsMatch(input: FeelValue, tests: readonly Ast[], scope: Scope, strict = false): boolean | null {
    let sawNull = false;
    const inner = scope.child(new Map([['?', input]]));
    for (const test of tests) {
      const r = this.testMatch(input, test, inner, strict);
      if (r === true) return true;
      if (r === null) sawNull = true;
    }
    return sawNull ? null : false;
  }

  private testMatch(input: FeelValue, test: Ast, scope: Scope, strict: boolean): boolean | null {
    if (test.t === 'unaryCmp') {
      const v = this.eval(test.e, scope);
      return comparison(test.op, input, v);
    }
    if (test.t === 'any') return true;
    const v = this.eval(test, scope);
    if (typeof v === 'boolean' && usesInput(test)) return v;
    if (isRange(v)) {
      // An included null end point makes the test an error; an excluded one only makes it null.
      if (strict && ((v.startIncluded && v.start === null) || (v.endIncluded && v.end === null))) this.warn({ code: 'feel.null-operand', message: 'a range end point is null' });
      return inRange(input, v);
    }
    if (isList(v)) {
      if (isList(input) && equals(input, v) === true) return true;
      // List membership: an item that is not comparable with the input simply does not match.
      for (const item of v.items) if ((isRange(item) ? inRange(input, item) : equals(input, item)) === true) return true;
      return false;
    }
    if (isFunction(v)) {
      const r = this.invokeFunction(v, [input]);
      return typeof r === 'boolean' ? r : null;
    }
    return equals(input, v);
  }

  private iterationValues(iter: Iter, scope: Scope): FeelValue[] | null {
    const start = this.eval(iter.e, scope);
    if (iter.to !== undefined) {
      const end = this.eval(iter.to, scope);
      return this.rangeValues(start, end, true, true);
    }
    if (isList(start)) return [...start.items];
    if (isRange(start)) {
      if (start.start === undefined || start.end === undefined || start.start === null || start.end === null)
        return this.fail('feel.invalid-iteration', 'cannot iterate an unbounded range');
      return this.rangeValues(start.start, start.end, start.startIncluded, start.endIncluded);
    }
    if (start === null) return this.fail('feel.invalid-iteration', 'iteration context is null');
    return [start];
  }

  private rangeValues(start: FeelValue, end: FeelValue, startIn: boolean, endIn: boolean): FeelValue[] | null {
    if (isNumber(start) && isNumber(end)) {
      const a = dec(start);
      const b = dec(end);
      if (!a.isInteger() || !b.isInteger()) return this.fail('feel.invalid-iteration', 'range iteration needs integer bounds');
      const out: FeelValue[] = [];
      const step = a.lte(b) ? 1 : -1;
      const count = a.minus(b).abs().toNumber() + 1;
      this.checkLength(count);
      for (let i = 0, x = a; i < count; i++, x = x.plus(step)) {
        if ((i === 0 && !startIn) || (i === count - 1 && !endIn)) continue;
        out.push(num(x));
      }
      return out;
    }
    if (kindOf(start) === 'date' && kindOf(end) === 'date') {
      const a = T.dateDays(start as FeelDate);
      const b = T.dateDays(end as FeelDate);
      const step = a <= b ? 1 : -1;
      const count = Math.abs(b - a) + 1;
      this.checkLength(count);
      const out: FeelValue[] = [];
      for (let i = 0; i < count; i++) {
        if ((i === 0 && !startIn) || (i === count - 1 && !endIn)) continue;
        out.push(T.dateFromDays(a + i * step) ?? null);
      }
      return out;
    }
    return this.fail('feel.invalid-iteration', 'range iteration needs number or date bounds');
  }

  private forLoop(iters: Iter[], body: Ast, scope: Scope): FeelValue {
    const results: FeelValue[] = [];
    const visit = (i: number, s: Scope): boolean => {
      if (i === iters.length) {
        const partial = list([...results]);
        const v = this.eval(body, s.child(new Map([['partial', partial]])));
        results.push(v);
        this.checkLength(results.length);
        return true;
      }
      const values = this.iterationValues(iters[i], s);
      if (values === null) return false;
      for (const v of values) {
        this.tick();
        if (!visit(i + 1, s.child(new Map([[iters[i].n, v]])))) return false;
      }
      return true;
    };
    return visit(0, scope) ? list(results) : null;
  }

  private quantified(kind: 'some' | 'every', iters: Iter[], cond: Ast, scope: Scope): FeelValue {
    let sawNull = false;
    let decided: boolean | undefined;
    const visit = (i: number, s: Scope): boolean => {
      if (i === iters.length) {
        const r = this.eval(cond, s);
        if (kind === 'some' && r === true) decided = true;
        else if (kind === 'every' && r === false) decided = false;
        else if (r !== true && r !== false) sawNull = true;
        return decided === undefined;
      }
      const values = this.iterationValues(iters[i], s);
      if (values === null) {
        sawNull = true;
        return false;
      }
      for (const v of values) {
        this.tick();
        if (!visit(i + 1, s.child(new Map([[iters[i].n, v]])))) return false;
      }
      return true;
    };
    visit(0, scope);
    if (decided !== undefined) return decided;
    if (sawNull) return null;
    return kind === 'every';
  }

  instanceOf(value: FeelValue, type: FeelType): boolean {
    if (type.kind === 'any') return value !== null;
    if (value === null) return type.kind === 'null';
    return conformsWithConversion(value, type, this.env.types, false) !== undefined;
  }

  private functionDefinition(node: Extract<Ast, { t: 'fn' }>, scope: Scope): FeelValue {
    const params: FeelParameter[] = node.params.map((p) => (p.type ? { name: p.n, type: p.type } : { name: p.n }));
    if (node.external) {
      const definition = this.eval(node.body, scope);
      if (!isContext(definition)) return this.fail('feel.invalid-external', 'an external function body must be a context');
      const impl = this.env.externalFunctions?.resolve(definition);
      if (!impl) return this.fail('feel.unknown-external', 'the external function is not available');
      return new Fn(params, (args) => impl(args));
    }
    return new Fn(params, (args, ctx) => {
      const vars = new Map<string, FeelValue>();
      params.forEach((p, i) => {
        vars.set(p.name, args[i] ?? null);
      });
      const interpreter = ctx instanceof Interpreter ? ctx : this;
      return interpreter.eval(node.body, scope.child(vars));
    });
  }
}

// -----------------------------------------------------------------------------------------------------------------
// Operators.

function asBool(v: FeelValue): boolean | null {
  return typeof v === 'boolean' ? v : null;
}

export function and3(a: boolean | null, b: boolean | null): boolean | null {
  if (a === false || b === false) return false;
  if (a === true && b === true) return true;
  return null;
}

export function or3(a: boolean | null, b: boolean | null): boolean | null {
  if (a === true || b === true) return true;
  if (a === false && b === false) return false;
  return null;
}

export function not3(a: FeelValue): boolean | null {
  return typeof a === 'boolean' ? !a : null;
}

export function comparison(op: string, a: FeelValue, b: FeelValue): boolean | null {
  if (op === '=') return equals(a, b);
  if (op === '!=') {
    const e = equals(a, b);
    return e === null ? null : !e;
  }
  if (a === null || b === null) return null;
  const c = compare(a, b);
  if (c === undefined) return null;
  switch (op) {
    case '<':
      return c < 0;
    case '<=':
      return c <= 0;
    case '>':
      return c > 0;
    default:
      return c >= 0;
  }
}

export function inRange(v: FeelValue, r: FeelRange): boolean | null {
  if (r.operator !== undefined) {
    const e = equals(v, r.start ?? null);
    return r.operator === '=' ? e : e === null ? null : !e;
  }
  if (v === null) return null;
  if (r.start !== undefined) {
    const c = compare(v, r.start);
    if (c === undefined) return null;
    if (c < 0 || (c === 0 && !r.startIncluded)) return false;
  }
  if (r.end !== undefined) {
    const c = compare(v, r.end);
    if (c === undefined) return null;
    if (c > 0 || (c === 0 && !r.endIncluded)) return false;
  }
  return true;
}

function usesInput(node: Ast): boolean {
  let hit = usesInputCache.get(node);
  if (hit === undefined) {
    hit = JSON.stringify(node).includes('{"t":"input"}');
    usesInputCache.set(node, hit);
  }
  return hit;
}

const RANGE_KINDS = new Set(['number', 'string', 'date', 'time', 'dateTime', 'daysTimeDuration', 'yearsMonthsDuration']);

export function makeRange(lo: FeelValue, hi: FeelValue, loIn: boolean, hiIn: boolean, ctx: Interpreter): FeelValue {
  if (lo === null && hi === null) return ctx.fail('feel.invalid-range', 'a range needs at least one bound');
  for (const v of [lo, hi]) if (v !== null && !RANGE_KINDS.has(kindOf(v))) return ctx.fail('feel.invalid-range', 'range bounds must be comparable values');
  if (lo !== null && hi !== null) {
    const c = compare(lo, hi);
    if (c === undefined) return ctx.fail('feel.invalid-range', 'range bounds must have the same type');
    if (c > 0) return ctx.fail('feel.invalid-range', 'a range start must not exceed its end');
  }
  return range(lo, hi, loIn, hiIn);
}

export function unaryRange(op: string, v: FeelValue, ctx: Interpreter): FeelValue {
  if (v === null) return ctx.fail('feel.invalid-range', 'a range bound is null');
  if (!RANGE_KINDS.has(kindOf(v))) return ctx.fail('feel.invalid-range', 'range bounds must be comparable values');
  switch (op) {
    case '<':
      return range(undefined, v, false, false);
    case '<=':
      return range(undefined, v, false, true);
    case '>':
      return range(v, undefined, false, false);
    case '>=':
      return range(v, undefined, true, false);
    default:
      return { ...range(v, v, true, true), operator: op as '=' | '!=' };
  }
}

function negate(v: FeelValue, ctx: Interpreter): FeelValue {
  switch (kindOf(v)) {
    case 'number':
      return num(dec(v as Num).neg());
    case 'daysTimeDuration':
      return T.dtDuration(-T.durationNs(v as FeelDaysTimeDuration));
    case 'yearsMonthsDuration':
      return T.ymDuration(-(v as FeelYearsMonthsDuration).months) ?? null;
    default:
      return ctx.fail('feel.invalid-operand', `cannot negate a ${kindOf(v)}`);
  }
}

export function arithmetic(op: string, a: FeelValue, b: FeelValue, ctx: Interpreter): FeelValue {
  if (a === null || b === null) return ctx.fail('feel.null-operand', `${op} with a null operand`);
  const ka = kindOf(a);
  const kb = kindOf(b);
  const bad = () => ctx.fail('feel.invalid-operand', `invalid operands for ${op}: ${ka} and ${kb}`);
  if (ka === 'number' && kb === 'number') {
    const x = dec(a as Num);
    const y = dec(b as Num);
    switch (op) {
      case '+':
        return num(x.plus(y));
      case '-':
        return num(x.minus(y));
      case '*':
        return num(x.times(y));
      case '/':
        return y.isZero() ? ctx.fail('feel.division-by-zero', 'division by zero') : num(x.div(y));
      default:
        return power(x, y, ctx);
    }
  }
  if (op === '**') return bad();
  if (op === '+' && ka === 'string' && kb === 'string') {
    ctx.checkLength((a as string).length + (b as string).length);
    return (a as string) + (b as string);
  }
  const r = temporalArithmetic(op, a, b, ka, kb);
  return r === undefined ? bad() : r;
}

function power(x: InstanceType<typeof Decimal>, y: InstanceType<typeof Decimal>, ctx: Interpreter): FeelValue {
  if (y.isInteger() && y.abs().lte(999_999_999)) {
    if (x.isZero() && y.isNeg()) return ctx.fail('feel.division-by-zero', 'zero to a negative power');
    return num(x.pow(y));
  }
  const r = x.pow(y);
  return r.isFinite() ? num(r) : ctx.fail('feel.invalid-operand', 'the power is not a finite number');
}

function temporalArithmetic(op: string, a: FeelValue, b: FeelValue, ka: string, kb: string): FeelValue | undefined {
  const dt = (v: FeelValue) => T.durationNs(v as FeelDaysTimeDuration);
  const ym = (v: FeelValue) => (v as FeelYearsMonthsDuration).months;
  const n = (v: FeelValue) => dec(v as Num);
  if (op === '+' || op === '-') {
    const sign = op === '+' ? 1 : -1;
    if (ka === 'daysTimeDuration' && kb === 'daysTimeDuration') return T.dtDuration(dt(a) + BigInt(sign) * dt(b));
    if (ka === 'yearsMonthsDuration' && kb === 'yearsMonthsDuration') return T.ymDuration(ym(a) + sign * ym(b)) ?? null;
    if (ka === 'dateTime' && kb === 'daysTimeDuration') return T.addDurationToDateTime(a as FeelDateTime, BigInt(sign) * dt(b)) ?? null;
    if (ka === 'dateTime' && kb === 'yearsMonthsDuration') return addMonthsDateTime(a as FeelDateTime, sign * ym(b));
    if (ka === 'date' && kb === 'daysTimeDuration') {
      const r = T.addDurationToDateTime(T.dateToDateTime(a as FeelDate), BigInt(sign) * dt(b));
      return r ? T.dateOf(r) : null;
    }
    if (ka === 'date' && kb === 'yearsMonthsDuration') return T.addMonthsToDate(a as FeelDate, sign * ym(b)) ?? null;
    if (ka === 'time' && kb === 'daysTimeDuration') return T.addDurationToTime(a as FeelTime, BigInt(sign) * dt(b)) ?? null;
    if (op === '+') {
      if (kb === 'dateTime' || kb === 'date' || kb === 'time') {
        if (ka === 'daysTimeDuration' || ka === 'yearsMonthsDuration') return temporalArithmetic('+', b, a, kb, ka);
      }
      return undefined;
    }
    // Subtraction of two points in time.
    if (ka === 'date' && kb === 'date') return T.dtDuration(BigInt(T.dateDays(a as FeelDate) - T.dateDays(b as FeelDate)) * T.DAY_NS);
    if ((ka === 'dateTime' || ka === 'date') && (kb === 'dateTime' || kb === 'date')) {
      // A date is midnight UTC here, so a date minus a local date and time is an error.
      const x = ka === 'date' ? T.dateToDateTime(a as FeelDate) : (a as FeelDateTime);
      const y = kb === 'date' ? T.dateToDateTime(b as FeelDate) : (b as FeelDateTime);
      if (T.hasTimezone(x) !== T.hasTimezone(y)) return undefined;
      const xi = T.hasTimezone(x) ? (T.instantNs(x) as bigint) : T.wallNs(x);
      const yi = T.hasTimezone(y) ? (T.instantNs(y) as bigint) : T.wallNs(y);
      return T.dtDuration(xi - yi);
    }
    if (ka === 'time' && kb === 'time') {
      const x = a as FeelTime;
      const y = b as FeelTime;
      if (T.hasTimezone(x) !== T.hasTimezone(y)) return null;
      return T.dtDuration(T.timeNs(x) - T.timeNs(y));
    }
    return undefined;
  }
  if (op === '*') {
    if (ka === 'daysTimeDuration' && kb === 'number') return dtTimes(dt(a), n(b));
    if (ka === 'number' && kb === 'daysTimeDuration') return dtTimes(dt(b), n(a));
    if (ka === 'yearsMonthsDuration' && kb === 'number') return ymTimes(ym(a), n(b));
    if (ka === 'number' && kb === 'yearsMonthsDuration') return ymTimes(ym(b), n(a));
    return undefined;
  }
  if (op === '/') {
    if (ka === 'daysTimeDuration' && kb === 'number') return n(b).isZero() ? undefined : dtTimes(dt(a), new Decimal(1).div(n(b)), n(b));
    if (ka === 'yearsMonthsDuration' && kb === 'number') return n(b).isZero() ? undefined : ymTimes(ym(a), new Decimal(1).div(n(b)), n(b));
    if (ka === 'daysTimeDuration' && kb === 'daysTimeDuration') return dt(b) === 0n ? undefined : num(new Decimal(dt(a).toString()).div(new Decimal(dt(b).toString())));
    if (ka === 'yearsMonthsDuration' && kb === 'yearsMonthsDuration') return ym(b) === 0 ? undefined : num(new Decimal(ym(a)).div(ym(b)));
    return undefined;
  }
  return undefined;
}

function addMonthsDateTime(value: FeelDateTime, months: number): FeelValue {
  const date = T.addMonthsToDate(value, months);
  if (!date) return null;
  return T.makeDateTime(date, value) ?? null;
}

function dtTimes(ns: bigint, factor: InstanceType<typeof Decimal>, divisor?: InstanceType<typeof Decimal>): FeelValue {
  const exact = divisor ? new Decimal(ns.toString()).div(divisor) : new Decimal(ns.toString()).times(factor);
  if (!exact.isFinite()) return null;
  return T.dtDuration(BigInt(exact.toDecimalPlaces(0, Decimal.ROUND_HALF_EVEN).toFixed()));
}

function ymTimes(months: number, factor: InstanceType<typeof Decimal>, divisor?: InstanceType<typeof Decimal>): FeelValue {
  const exact = divisor ? new Decimal(months).div(divisor) : new Decimal(months).times(factor);
  if (!exact.isFinite()) return null;
  return T.ymDuration(exact.trunc().toNumber()) ?? null;
}

// -----------------------------------------------------------------------------------------------------------------
// Properties of temporal values and ranges.

export function property(v: FeelValue, name: string): FeelValue | undefined {
  const k = kindOf(v);
  if (k === 'date' || k === 'dateTime') {
    const d = v as FeelDateTime;
    switch (name) {
      case 'year':
        return int(d.year);
      case 'month':
        return int(d.month);
      case 'day':
        return int(d.day);
      case 'weekday':
        return int(T.weekday(T.dateDays(d)));
    }
    if (k === 'date') return undefined;
  }
  if (k === 'time' || k === 'dateTime') {
    const c = v as FeelTime;
    switch (name) {
      case 'hour':
        return int(c.hour);
      case 'minute':
        return int(c.minute);
      case 'second':
        return c.nanosecond === 0 ? int(c.second) : num(new Decimal(c.second).plus(new Decimal(c.nanosecond).div(1e9)));
      case 'time offset': {
        if (k === 'dateTime') {
          const offset = (v as FeelDateTime).zone !== null ? null : c.offsetSeconds;
          return offset === null ? null : T.dtDuration(BigInt(offset) * T.NS);
        }
        return c.offsetSeconds === null ? null : T.dtDuration(BigInt(c.offsetSeconds) * T.NS);
      }
      case 'timezone':
        return c.zone;
    }
    return undefined;
  }
  if (k === 'daysTimeDuration') {
    const ns = T.durationNs(v as FeelDaysTimeDuration);
    const sign = ns < 0n ? -1n : 1n;
    const abs = ns * sign;
    switch (name) {
      case 'days':
        return int(Number((abs / T.DAY_NS) * sign));
      case 'hours':
        return int(Number(((abs % T.DAY_NS) / (3600n * T.NS)) * sign));
      case 'minutes':
        return int(Number(((abs % (3600n * T.NS)) / (60n * T.NS)) * sign));
      case 'seconds': {
        const rest = abs % (60n * T.NS);
        return num(new Decimal(T.nsToSecondsText(rest * sign)));
      }
    }
    return undefined;
  }
  if (k === 'yearsMonthsDuration') {
    const m = (v as FeelYearsMonthsDuration).months;
    if (name === 'years') return int(Math.trunc(m / 12));
    if (name === 'months') return int(m % 12 === 0 ? 0 : m % 12);
    return undefined;
  }
  if (k === 'range') {
    const r = v as FeelRange;
    switch (name) {
      case 'start':
        return r.start ?? null;
      case 'end':
        return r.end ?? null;
      case 'start included':
        return r.startIncluded;
      case 'end included':
        return r.endIncluded;
    }
  }
  return undefined;
}

export { context, convertTo, Fn, Overloaded };
