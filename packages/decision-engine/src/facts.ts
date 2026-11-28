// Fact boundary. sanitizeFacts runs on the caller's thread before anything is cloned to a worker:
// it accepts only plain JSON data properties, never invokes getters, proxies or functions, and
// copies into fresh null-prototype objects. validateFacts then checks every value against the
// declared release inputs: declared names only, declared types only, no coercion. Missing required
// facts and undeclared nulls are reported as unknown, so they never reach a table as null.
import { types } from 'node:util';
import { CURRENCY_MINOR_UNITS, type CurrencyCode, isIanaZone, isLocalDate, moneyToMinorUnits, parseInstant, toMinorUnitMoney } from '@moabualruz/rice-flow-model';
import { ADAPTER_BOUNDS, BOUNDS } from './profile.js';
import type { BoundedRelease, Diagnostic, InputDecl, Value } from './types.js';

export type PlainFact = null | boolean | number | string | { readonly [key: string]: PlainFact };
export type SanitizedFacts = { readonly [key: string]: PlainFact };

const fail = (code: string, message: string, path: ReadonlyArray<string | number>): Diagnostic => ({ code, severity: 'error', message, path });

export type SanitizeResult = { readonly ok: true; readonly facts: SanitizedFacts } | { readonly ok: false; readonly diagnostics: ReadonlyArray<Diagnostic> };

/** Copies a caller fact document into inert plain data or rejects it without running host code. */
export function sanitizeFacts(raw: unknown): SanitizeResult {
  let nodes = 0;
  const walk = (value: unknown, path: Array<string | number>, depth: number): PlainFact => {
    if (++nodes > ADAPTER_BOUNDS.maxFactNodes) throw fail('fact.too-large', `Fact document exceeds ${ADAPTER_BOUNDS.maxFactNodes} values`, path);
    if (value === null) return null;
    switch (typeof value) {
      case 'boolean':
        return value;
      case 'string':
        // Bounded before any copy or clone: no profile fact string is longer than a string literal.
        if (value.length > BOUNDS.maxStringChars) throw fail('fact.too-long', `Fact strings are limited to ${BOUNDS.maxStringChars} characters`, path);
        return value;
      case 'number':
        if (!Number.isFinite(value)) throw fail('fact.non-finite', 'Non-finite numbers are not facts', path);
        return value;
      case 'bigint':
        throw fail('fact.not-json', 'BigInt is not a JSON fact value; use a safe integer or money', path);
      case 'function':
        throw fail('fact.function', 'Functions are never accepted as facts', path);
      case 'symbol':
        throw fail('fact.not-json', 'Symbols are not facts', path);
      case 'undefined':
        throw fail('fact.not-json', 'Undefined is not a fact value; omit the fact instead', path);
      case 'object':
        break;
    }
    if (types.isProxy(value)) throw fail('fact.proxy', 'Proxy objects are not accepted as facts', path);
    if (Array.isArray(value)) throw fail('fact.list-unsupported', 'Lists are outside the bounded fact profile', path);
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw fail('fact.not-plain', 'Only plain objects are accepted as fact records', path);
    if (depth >= ADAPTER_BOUNDS.maxFactDepth) throw fail('fact.too-deep', `Fact nesting exceeds ${ADAPTER_BOUNDS.maxFactDepth}`, path);
    const out: Record<string, PlainFact> = Object.create(null);
    for (const key of Reflect.ownKeys(value as object)) {
      if (typeof key !== 'string') throw fail('fact.not-json', 'Symbol keys are not facts', path);
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined) continue;
      if (!('value' in descriptor)) throw fail('fact.accessor', 'Accessor properties are never invoked; supply plain data', [...path, key]);
      if (!descriptor.enumerable) throw fail('fact.not-plain', 'Non-enumerable properties are not facts', [...path, key]);
      out[key] = walk(descriptor.value, [...path, key], depth + 1);
    }
    return out;
  };
  try {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, diagnostics: [fail('fact.document', 'Facts must be a plain object', [])] };
    const facts = walk(raw, [], 0);
    return { ok: true, facts: facts as SanitizedFacts };
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error && 'severity' in error) return { ok: false, diagnostics: [error as Diagnostic] };
    return { ok: false, diagnostics: [fail('fact.document', 'Facts could not be read as plain data', [])] };
  }
}

export type FactSlot = Value | 'absent';

export interface FactValidation {
  readonly values: ReadonlyMap<string, FactSlot>;
  /** Required inputs that were missing, or null without a nullable declaration. */
  readonly unknown: ReadonlyMap<string, 'missing' | 'null'>;
  readonly diagnostics: ReadonlyArray<Diagnostic>;
}

interface PathNode {
  readonly children: Map<string, PathNode>;
  leaf?: InputDecl;
}

function pathTree(inputs: ReadonlyArray<InputDecl>): PathNode {
  const root: PathNode = { children: new Map() };
  for (const input of inputs) {
    let node = root;
    for (const segment of input.path) {
      let next = node.children.get(segment);
      if (next === undefined) {
        next = { children: new Map() };
        node.children.set(segment, next);
      }
      node = next;
    }
    node.leaf = input;
  }
  return root;
}

const SAFE_MINOR = BigInt(Number.MAX_SAFE_INTEGER);
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const keysExactly = (record: Record<string, unknown>, keys: ReadonlyArray<string>) => {
  const own = Object.keys(record).sort();
  return own.length === keys.length && [...keys].sort().every((key, index) => own[index] === key);
};

let zoneCache: Map<string, boolean> | undefined;
/** Shape check plus membership in this runtime's tz database (deterministic per ICU build). */
export function isSupportedZone(zone: string): boolean {
  if (!isIanaZone(zone)) return false;
  zoneCache ??= new Map();
  const known = zoneCache.get(zone);
  if (known !== undefined) return known;
  let supported = true;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
  } catch {
    supported = false;
  }
  zoneCache.set(zone, supported);
  return supported;
}

/** Converts one supplied JSON value to the declared type; never coerces between kinds. */
export function convertFact(input: InputDecl, raw: PlainFact, path: ReadonlyArray<string>): Value | Diagnostic {
  const wrong = (message: string, code = 'fact.type') => fail(code, message, path);
  const type = input.type;
  switch (type.kind) {
    case 'boolean':
      return typeof raw === 'boolean' ? { t: 'boolean', v: raw } : wrong(`Expected a boolean for ${input.name}`);
    case 'integer':
      if (typeof raw !== 'number') return wrong(`Expected a safe integer number for ${input.name}`);
      if (!Number.isSafeInteger(raw)) return wrong(`Integer fact ${input.name} is not a safe integer`, 'fact.unsafe-integer');
      return { t: 'integer', v: BigInt(raw) };
    case 'string':
    case 'enum':
    case 'time-zone': {
      if (typeof raw !== 'string') return wrong(`Expected a string for ${input.name}`);
      if (raw.length > BOUNDS.maxStringChars) return wrong(`String fact ${input.name} exceeds ${BOUNDS.maxStringChars} characters`, 'fact.too-long');
      if (type.kind === 'enum' && type.allowed === undefined && !/^[a-z][a-z0-9._-]*$/.test(raw)) return wrong(`Enum fact ${input.name} is not a stable enum value`, 'fact.enum');
      if (type.allowed !== undefined && !type.allowed.includes(raw)) return wrong(`Value of ${input.name} is not in its closed value set`, 'fact.not-allowed');
      if (type.kind === 'time-zone' && !isSupportedZone(raw)) return wrong(`Unknown or unsupported IANA time zone for ${input.name}`, 'fact.zone');
      return { t: 'string', v: raw };
    }
    case 'local-date':
      if (typeof raw !== 'string' || !isLocalDate(raw)) return wrong(`Expected a valid calendar date YYYY-MM-DD for ${input.name}`, 'fact.date');
      return { t: 'local-date', v: raw };
    case 'instant': {
      const ms = typeof raw === 'string' ? parseInstant(raw) : undefined;
      if (ms === undefined) return wrong(`Expected an instant with an explicit offset or Z for ${input.name}`, 'fact.instant');
      return { t: 'instant', ms, iso: new Date(ms).toISOString() };
    }
    case 'money': {
      if (!isRecord(raw)) return wrong(`Expected money as {currency, minorUnits} or {amount, currency} for ${input.name}`, 'fact.money');
      const currency = raw.currency;
      if (typeof currency !== 'string' || !Object.hasOwn(CURRENCY_MINOR_UNITS, currency)) return wrong(`Unsupported currency for ${input.name}`, 'fact.money-currency');
      let minor: bigint;
      if (keysExactly(raw, ['currency', 'minorUnits'])) {
        const units = raw.minorUnits;
        if (typeof units !== 'number' || !Number.isSafeInteger(units) || units < 0)
          return wrong(`Money minor units must be a non-negative safe integer for ${input.name}`, 'fact.money-precision');
        minor = BigInt(units);
      } else if (keysExactly(raw, ['amount', 'currency'])) {
        if (typeof raw.amount !== 'string') return wrong(`Money amount must be an exact decimal string, never a binary float, for ${input.name}`, 'fact.money-precision');
        try {
          minor = moneyToMinorUnits({ amount: raw.amount, currency: currency as CurrencyCode });
          toMinorUnitMoney({ amount: raw.amount, currency: currency as CurrencyCode });
        } catch {
          return wrong(`Money amount does not match the currency scale or the safe minor-unit bound for ${input.name}`, 'fact.money-precision');
        }
      } else {
        return wrong(`Money record has unexpected fields for ${input.name}`, 'fact.money');
      }
      if (minor > SAFE_MINOR) return wrong(`Money exceeds the safe minor-unit bound for ${input.name}`, 'fact.money-precision');
      if (type.currency !== undefined && type.currency !== currency)
        return wrong(`Money currency ${currency} differs from the column currency ${type.currency}`, 'money.currency-mismatch');
      return { t: 'money', currency, minor };
    }
  }
}

/** Validates a sanitized fact document against the release inputs. */
export function validateFacts(release: BoundedRelease, facts: SanitizedFacts): FactValidation {
  const values = new Map<string, FactSlot>();
  const unknown = new Map<string, 'missing' | 'null'>();
  const diagnostics: Diagnostic[] = [];
  const tree = pathTree(release.inputs);
  const visit = (node: PathNode, value: PlainFact | undefined, path: string[]) => {
    if (node.leaf !== undefined) {
      const input = node.leaf;
      if (value === undefined) {
        if (input.required) unknown.set(input.name, 'missing');
        else values.set(input.name, 'absent');
        return;
      }
      if (value === null) {
        if (input.nullable) values.set(input.name, { t: 'null' });
        // D3: an optional input has no unknown route; an explicit null it does not admit is an invalid fact.
        else if (!input.required)
          diagnostics.push({ ...fail('fact.null-not-allowed', `Optional fact ${input.name} is not nullable; omit it instead of sending null`, path), input: input.name });
        else unknown.set(input.name, 'null');
        return;
      }
      const converted = convertFact(input, value, path);
      if ('code' in converted) diagnostics.push({ ...converted, input: input.name });
      else values.set(input.name, converted);
      return;
    }
    if (value === undefined || value === null) {
      for (const child of node.children.values()) visit(child, undefined, path);
      return;
    }
    if (!isRecord(value)) {
      diagnostics.push(fail('fact.type', `Expected a fact record at ${path.join('.') || '(root)'}`, path));
      return;
    }
    for (const key of Object.keys(value)) {
      if (!node.children.has(key)) diagnostics.push(fail('fact.undeclared', `Fact ${[...path, key].join('.')} is not a declared input of this release`, [...path, key]));
    }
    for (const [key, child] of node.children) visit(child, Object.hasOwn(value, key) ? (value as Record<string, PlainFact>)[key] : undefined, [...path, key]);
  };
  visit(tree, facts, []);
  return { values, unknown, diagnostics };
}
