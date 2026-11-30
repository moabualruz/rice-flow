// The FEEL `java` external function kind, emulated through a fixed registry of java.lang static methods (ADR 0001,
// owner decision on `0076-feel-external-java`). No Java runs and no other class or method resolves.
import { Decimal, dec, isNumber, num } from './number.js';
import type { ExternalFunction, ExternalFunctionRegistry, FeelContext, FeelValue } from './types.js';
import { isContext } from './values.js';

type Coerce = (v: FeelValue) => unknown;
type Emit = (v: unknown) => FeelValue;

const integral =
  (bits: number): Coerce =>
  (v) => {
    if (!isNumber(v)) return undefined;
    const d = dec(v);
    if (!d.isInteger()) return undefined;
    const limit = new Decimal(2).pow(bits - 1);
    return d.gte(limit.neg()) && d.lt(limit) ? BigInt(d.toFixed()) : undefined;
  };
const doubleArg: Coerce = (v) => (isNumber(v) ? Number(v.decimal) : undefined);
const floatArg: Coerce = (v) => (isNumber(v) ? Math.fround(Number(v.decimal)) : undefined);
const stringArg: Coerce = (v) => (typeof v === 'string' ? v : undefined);
const charArg: Coerce = (v) => (typeof v === 'string' && Array.from(v).length === 1 ? v : undefined);
const objectArg: Coerce = (v) => v;

const ARGS: Record<string, Coerce> = {
  double: doubleArg,
  float: floatArg,
  int: integral(32),
  long: integral(64),
  short: integral(16),
  byte: integral(8),
  char: charArg,
  'java.lang.String': stringArg,
  'java.lang.Object': objectArg,
};

const fromDouble: Emit = (v) => (typeof v === 'number' && Number.isFinite(v) ? num(new Decimal(String(v))) : null);
const fromFloat: Emit = (v) => (typeof v === 'number' && Number.isFinite(v) ? num(new Decimal(shortestFloat(v))) : null);
const fromInteger: Emit = (v) => (typeof v === 'bigint' ? num(new Decimal(v.toString())) : null);
const fromString: Emit = (v) => (typeof v === 'string' ? v : null);

/** The shortest decimal text that reads back as the same 32-bit float (Java Float.toString digits). */
function shortestFloat(f: number): string {
  for (let p = 1; p <= 9; p++) {
    const text = f.toPrecision(p);
    if (Math.fround(Number(text)) === f) return String(Number(text));
  }
  return String(f);
}

interface Method {
  args: string[];
  impl: (...args: unknown[]) => unknown;
  emit: Emit;
}

const parseIntegral = (bits: number) => (s: unknown) => {
  if (typeof s !== 'string' || !/^[+-]?\d+$/.test(s)) return undefined;
  const v = BigInt(s);
  const limit = 1n << BigInt(bits - 1);
  return v >= -limit && v < limit ? v : undefined;
};
const parseDouble = (s: unknown) =>
  typeof s === 'string' && /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?[dDfF]?\s*$/.test(s) ? Number(s.trim().replace(/[dDfF]$/, '')) : undefined;

const METHODS: Record<string, Method> = {
  'java.lang.Math.max(double,double)': { args: ['double', 'double'], impl: (a, b) => Math.max(a as number, b as number), emit: fromDouble },
  'java.lang.Math.max(float,float)': { args: ['float', 'float'], impl: (a, b) => Math.max(a as number, b as number), emit: fromFloat },
  'java.lang.Math.max(int,int)': { args: ['int', 'int'], impl: (a, b) => ((a as bigint) > (b as bigint) ? a : b), emit: fromInteger },
  'java.lang.Math.max(long,long)': { args: ['long', 'long'], impl: (a, b) => ((a as bigint) > (b as bigint) ? a : b), emit: fromInteger },
  'java.lang.Math.min(double,double)': { args: ['double', 'double'], impl: (a, b) => Math.min(a as number, b as number), emit: fromDouble },
  'java.lang.Math.min(int,int)': { args: ['int', 'int'], impl: (a, b) => ((a as bigint) < (b as bigint) ? a : b), emit: fromInteger },
  'java.lang.Math.min(long,long)': { args: ['long', 'long'], impl: (a, b) => ((a as bigint) < (b as bigint) ? a : b), emit: fromInteger },
  'java.lang.Math.abs(double)': { args: ['double'], impl: (a) => Math.abs(a as number), emit: fromDouble },
  'java.lang.Math.cos(double)': { args: ['double'], impl: (a) => Math.cos(a as number), emit: fromDouble },
  'java.lang.Math.sin(double)': { args: ['double'], impl: (a) => Math.sin(a as number), emit: fromDouble },
  'java.lang.Math.tan(double)': { args: ['double'], impl: (a) => Math.tan(a as number), emit: fromDouble },
  'java.lang.Math.sqrt(double)': { args: ['double'], impl: (a) => Math.sqrt(a as number), emit: fromDouble },
  'java.lang.Math.floor(double)': { args: ['double'], impl: (a) => Math.floor(a as number), emit: fromDouble },
  'java.lang.Math.ceil(double)': { args: ['double'], impl: (a) => Math.ceil(a as number), emit: fromDouble },
  'java.lang.Short.valueOf(short)': { args: ['short'], impl: (a) => a, emit: fromInteger },
  'java.lang.Byte.valueOf(byte)': { args: ['byte'], impl: (a) => a, emit: fromInteger },
  'java.lang.Integer.valueOf(int)': { args: ['int'], impl: (a) => a, emit: fromInteger },
  'java.lang.Long.valueOf(long)': { args: ['long'], impl: (a) => a, emit: fromInteger },
  'java.lang.Double.valueOf(double)': { args: ['double'], impl: (a) => a, emit: fromDouble },
  'java.lang.Float.valueOf(float)': { args: ['float'], impl: (a) => a, emit: fromFloat },
  'java.lang.String.valueOf(char)': { args: ['char'], impl: (a) => a, emit: fromString },
  'java.lang.String.valueOf(int)': { args: ['int'], impl: (a) => String(a), emit: fromString },
  'java.lang.String.valueOf(double)': { args: ['double'], impl: (a) => String(a), emit: fromString },
  'java.lang.Integer.valueOf(java.lang.String)': { args: ['java.lang.String'], impl: parseIntegral(32), emit: fromInteger },
  'java.lang.Integer.parseInt(java.lang.String)': { args: ['java.lang.String'], impl: parseIntegral(32), emit: fromInteger },
  'java.lang.Long.valueOf(java.lang.String)': { args: ['java.lang.String'], impl: parseIntegral(64), emit: fromInteger },
  'java.lang.Long.parseLong(java.lang.String)': { args: ['java.lang.String'], impl: parseIntegral(64), emit: fromInteger },
  'java.lang.Double.valueOf(java.lang.String)': { args: ['java.lang.String'], impl: parseDouble, emit: fromDouble },
  'java.lang.Double.parseDouble(java.lang.String)': { args: ['java.lang.String'], impl: parseDouble, emit: fromDouble },
  'java.lang.Float.valueOf(java.lang.String)': {
    args: ['java.lang.String'],
    impl: (s) => {
      const d = parseDouble(s);
      return d === undefined ? undefined : Math.fround(d);
    },
    emit: fromFloat,
  },
  'java.lang.String.format(java.lang.String,[Ljava.lang.Object;)': {
    args: ['java.lang.String', '...'],
    impl: (format, ...rest) => javaFormat(format as string, rest as FeelValue[]),
    emit: fromString,
  },
};

function javaFormat(format: string, args: FeelValue[]): string | undefined {
  let i = 0;
  let failed = false;
  const out = format.replace(/%([sd%n])/g, (_m, c: string) => {
    if (c === '%') return '%';
    if (c === 'n') return '\n';
    const v = args[i++];
    if (v === undefined) {
      failed = true;
      return '';
    }
    if (typeof v === 'string' || typeof v === 'boolean' || v === null) return String(v);
    if (isNumber(v)) return v.decimal;
    failed = true;
    return '';
  });
  return failed ? undefined : out;
}

function text(ctx: FeelContext, key: string): string | undefined {
  const v = ctx.entries.get(key);
  return typeof v === 'string' ? v : undefined;
}

/** The fixed java.lang registry used for `function(...) external { java: { class, method signature } }`. */
export const javaLangRegistry: ExternalFunctionRegistry = {
  resolve(definition: FeelContext): ExternalFunction | undefined {
    const java = definition.entries.get('java');
    if (!isContext(java ?? null)) return undefined;
    const cls = text(java as FeelContext, 'class');
    const signature = text(java as FeelContext, 'method signature');
    if (cls === undefined || signature === undefined) return undefined;
    const key = `${cls}.${signature.replace(/\s+/g, '')}`;
    const method = METHODS[key];
    if (!method) return undefined;
    return (args) => {
      const variadic = method.args[method.args.length - 1] === '...';
      const fixed = variadic ? method.args.slice(0, -1) : method.args;
      if (variadic ? args.length < fixed.length : args.length !== fixed.length) return null;
      const coerced: unknown[] = [];
      for (let i = 0; i < fixed.length; i++) {
        const c = ARGS[fixed[i]](args[i]);
        if (c === undefined) return null;
        coerced.push(c);
      }
      if (variadic) coerced.push(...args.slice(fixed.length));
      const r = method.impl(...coerced);
      return r === undefined ? null : method.emit(r);
    };
  },
};
