// Bounded FEEL subset reader for DMN XML import. It is not a FEEL engine: it recognizes exactly the
// profile's unary tests ('-', literals, comparisons, ranges, literal lists, not(...)), declared fact
// paths and constant/fact outputs, and rejects everything else with a stable code. Scanning is a
// single left-to-right pass with no backtracking regular expressions, so cost is linear in the text,
// which is itself capped at feel.expression.maxChars before scanning starts.
import { isLocalDate, parseInstant } from '@moabualruz/rice-flow-model';
import { BOUNDS } from './profile.js';

export type FeelLiteral =
  | { readonly kind: 'string'; readonly v: string }
  | { readonly kind: 'integer'; readonly v: bigint }
  | { readonly kind: 'boolean'; readonly v: boolean }
  | { readonly kind: 'null' }
  | { readonly kind: 'date'; readonly v: string }
  | { readonly kind: 'instant'; readonly v: string };
export type FeelPath = { readonly kind: 'path'; readonly segments: ReadonlyArray<string> };
export type FeelEndpoint = FeelLiteral | FeelPath;
export type FeelPositive =
  | { readonly op: 'eq' | 'lt' | 'le' | 'gt' | 'ge'; readonly endpoint: FeelEndpoint }
  | { readonly op: 'range'; readonly low: FeelEndpoint; readonly high: FeelEndpoint; readonly lowClosed: boolean; readonly highClosed: boolean };
export type FeelUnaryTests = { readonly kind: 'any' } | { readonly kind: 'tests'; readonly negated: boolean; readonly tests: ReadonlyArray<FeelPositive> };

export class FeelSubsetError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly offset: number,
  ) {
    super(message);
  }
}

type Token =
  | { readonly t: 'string'; readonly v: string; readonly at: number }
  | { readonly t: 'number'; readonly v: string; readonly at: number }
  | { readonly t: 'name'; readonly v: string; readonly at: number }
  | { readonly t: 'sym'; readonly v: string; readonly at: number };

const SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const KEYWORDS = new Set([
  'true',
  'false',
  'null',
  'not',
  'and',
  'or',
  'if',
  'then',
  'else',
  'for',
  'in',
  'return',
  'some',
  'every',
  'satisfies',
  'between',
  'instance',
  'of',
  'function',
  'external',
  'date',
  'time',
  'duration',
]);
const AMBIENT = new Set(['now', 'today']);
const REGEX = new Set(['matches', 'replace', 'split']);
const TEMPORAL = new Set(['date', 'time', 'duration']);
const isNameStart = (c: string) => /[A-Za-z_À-￿]/.test(c);
const isNamePart = (c: string) => /[A-Za-z0-9_À-￿]/.test(c);

/** Tokenizes with longest match against declared names (FEEL names may contain spaces and symbols). */
function tokenize(text: string, names: ReadonlyArray<string>): Token[] {
  const sorted = [...new Set(names)].filter((name) => name.length > 0).sort((a, b) => b.length - a.length);
  const out: Token[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i] as string;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === '"') {
      let value = '';
      let j = i + 1;
      for (;;) {
        if (j >= text.length) throw new FeelSubsetError('feel.syntax', 'Unterminated string literal', i);
        const d = text[j] as string;
        if (d === '"') break;
        if (d === '\\') {
          const e = text[j + 1];
          const simple: Record<string, string> = { '"': '"', '\\': '\\', n: '\n', r: '\r', t: '\t', "'": "'" };
          if (e !== undefined && simple[e] !== undefined) {
            value += simple[e];
            j += 2;
            continue;
          }
          if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(j + 2, j + 6))) {
            value += String.fromCharCode(parseInt(text.slice(j + 2, j + 6), 16));
            j += 6;
            continue;
          }
          throw new FeelSubsetError('feel.syntax', 'Unsupported string escape', j);
        }
        value += d;
        j++;
      }
      if (value.length > BOUNDS.maxStringChars) throw new FeelSubsetError('feel.string-too-long', `String literal exceeds ${BOUNDS.maxStringChars} characters`, i);
      out.push({ t: 'string', v: value, at: i });
      i = j + 1;
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(text[i + 1] ?? ''))) {
      let j = i;
      while (j < text.length && /[0-9]/.test(text[j] as string)) j++;
      if (text[j] === '.' && text[j + 1] !== '.') {
        throw new FeelSubsetError('feel.non-integer-number', 'Non-integer number literals are outside the profile', i);
      }
      if (j < text.length && /[eE]/.test(text[j] as string)) throw new FeelSubsetError('feel.non-integer-number', 'Exponent number literals are outside the profile', i);
      out.push({ t: 'number', v: text.slice(i, j), at: i });
      i = j;
      continue;
    }
    if (isNameStart(c)) {
      const declared = sorted.find((name) => text.startsWith(name, i) && !isNamePart(text[i + name.length] ?? ' '));
      if (declared !== undefined) {
        out.push({ t: 'name', v: declared, at: i });
        i += declared.length;
        continue;
      }
      let j = i + 1;
      while (j < text.length && isNamePart(text[j] as string)) j++;
      out.push({ t: 'name', v: text.slice(i, j), at: i });
      i = j;
      continue;
    }
    const two = text.slice(i, i + 2);
    if (['<=', '>=', '!=', '..', '**'].includes(two)) {
      out.push({ t: 'sym', v: two, at: i });
      i += 2;
      continue;
    }
    if ('<>=()[],.-+*/?{}:@'.includes(c)) {
      out.push({ t: 'sym', v: c, at: i });
      i++;
      continue;
    }
    throw new FeelSubsetError('feel.syntax', 'Unexpected character', i);
  }
  return out;
}

class Reader {
  private index = 0;
  nodes = 0;
  constructor(
    private readonly tokens: Token[],
    private readonly text: string,
  ) {}
  peek(offset = 0): Token | undefined {
    return this.tokens[this.index + offset];
  }
  next(): Token | undefined {
    return this.tokens[this.index++];
  }
  done(): boolean {
    return this.index >= this.tokens.length;
  }
  at(): number {
    return this.peek()?.at ?? this.text.length;
  }
  isSym(v: string, offset = 0): boolean {
    const token = this.peek(offset);
    return token?.t === 'sym' && token.v === v;
  }
  isWord(v: string, offset = 0): boolean {
    const token = this.peek(offset);
    return token?.t === 'name' && token.v === v;
  }
  expectSym(v: string): void {
    if (!this.isSym(v)) throw new FeelSubsetError('feel.syntax', `Expected ${v}`, this.at());
    this.index++;
  }
  count(): void {
    if (++this.nodes > BOUNDS.maxAstNodes) throw new FeelSubsetError('feel.too-many-nodes', `Expression exceeds ${BOUNDS.maxAstNodes} AST nodes`, this.at());
  }
}

function unsupportedConstruct(reader: Reader): never {
  const token = reader.peek();
  const at = reader.at();
  if (token === undefined) throw new FeelSubsetError('feel.syntax', 'Unexpected end of expression', at);
  if (token.t === 'sym' && token.v === '@') throw new FeelSubsetError('feel.temporal-literal', 'Temporal at-literals are outside the profile', at);
  if (token.t === 'sym' && ['+', '*', '/', '**', '-'].includes(token.v)) throw new FeelSubsetError('feel.arithmetic', 'Arithmetic is outside the profile', at);
  if (token.t === 'sym' && ['=', '!='].includes(token.v))
    throw new FeelSubsetError('feel.unsupported-construct', 'Comparison operators other than < <= > >= are outside the profile unary tests', at);
  if (token.t === 'sym' && token.v === '?') throw new FeelSubsetError('feel.unsupported-construct', 'Input-value (?) expressions are outside the profile', at);
  if (token.t === 'sym' && token.v === '{') throw new FeelSubsetError('feel.unsupported-construct', 'Context literals are outside the profile', at);
  if (token.t === 'sym' && token.v === '[') throw new FeelSubsetError('feel.unsupported-construct', 'List literals and filters are outside the profile', at);
  if (token.t === 'name' && ['for', 'some', 'every'].includes(token.v)) throw new FeelSubsetError('feel.iteration', 'Loops and quantifiers are outside the profile', at);
  if (token.t === 'name' && token.v === 'function') throw new FeelSubsetError('feel.function-definition', 'Function definitions are outside the profile', at);
  if (token.t === 'name' && ['and', 'or'].includes(token.v))
    throw new FeelSubsetError('feel.unsupported-construct', 'Boolean expressions inside one cell are outside the profile; use comma lists, not(...) and columns', at);
  throw new FeelSubsetError('feel.unsupported-construct', 'Construct outside the bounded FEEL profile', at);
}

function functionCall(token: Token, text: string): never {
  const rest = text.slice(token.at);
  if (/^date\s+and\s+time\s*\(/.test(rest) || /^years\s+and\s+months\s+duration\s*\(/.test(rest) || TEMPORAL.has(token.v)) {
    throw new FeelSubsetError('feel.temporal-literal', 'Temporal constructors other than date("YYYY-MM-DD") are outside the profile', token.at);
  }
  if (token.v === 'function') throw new FeelSubsetError('feel.function-definition', 'Function definitions and external functions are outside the profile', token.at);
  if (AMBIENT.has(token.v)) throw new FeelSubsetError('feel.ambient-time', 'Ambient now() and today() are outside the profile', token.at);
  if (REGEX.has(token.v)) throw new FeelSubsetError('feel.regex', 'Regular expression functions are outside the profile', token.at);
  throw new FeelSubsetError('feel.function-call', 'Function invocation is outside the profile', token.at);
}

function literalOrPath(reader: Reader, text: string): FeelEndpoint {
  reader.count();
  const token = reader.peek();
  if (token === undefined) throw new FeelSubsetError('feel.syntax', 'Expected a literal or a fact path', text.length);
  if (token.t === 'string') {
    reader.next();
    return { kind: 'string', v: token.v };
  }
  if (token.t === 'number' || (token.t === 'sym' && token.v === '-' && reader.peek(1)?.t === 'number')) {
    const negative = token.t === 'sym';
    if (negative) reader.next();
    const digits = (reader.next() as Token).v;
    const value = BigInt(digits) * (negative ? -1n : 1n);
    if (value > SAFE || value < -SAFE) throw new FeelSubsetError('feel.unsafe-integer', 'Integer literal outside the safe integer range', token.at);
    return { kind: 'integer', v: value };
  }
  if (token.t === 'name') {
    if (token.v === 'true' || token.v === 'false') {
      reader.next();
      return { kind: 'boolean', v: token.v === 'true' };
    }
    if (token.v === 'null') {
      reader.next();
      return { kind: 'null' };
    }
    // Instant constant: date and time("...") with an explicit offset or Z (feel.literal.temporal).
    if (token.v === 'date' && reader.isWord('and', 1) && reader.isWord('time', 2) && reader.isSym('(', 3) && reader.peek(4)?.t === 'string' && reader.isSym(')', 5)) {
      const value = (reader.peek(4) as Token).v;
      if (parseInstant(value) === undefined)
        throw new FeelSubsetError('feel.temporal-literal', 'Only instants with an explicit offset or Z (-12:00..+14:00) are temporal constants in the profile', token.at);
      for (let i = 0; i < 6; i++) reader.next();
      return { kind: 'instant', v: value };
    }
    if (reader.isSym('(', 1) || /^date\s+and\s+time\s*\(/.test(text.slice(token.at)) || /^years\s+and\s+months\s+duration\s*\(/.test(text.slice(token.at))) {
      const arg = reader.peek(2);
      if (token.v === 'date' && arg?.t === 'string' && reader.isSym(')', 3)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(arg.v) || !isLocalDate(arg.v))
          throw new FeelSubsetError('feel.invalid-date', 'date() literal is not a valid calendar date YYYY-MM-DD', arg.at);
        reader.next();
        reader.next();
        reader.next();
        reader.next();
        return { kind: 'date', v: arg.v };
      }
      functionCall(token, text);
    }
    if (KEYWORDS.has(token.v) && token.v !== 'date' && token.v !== 'time' && token.v !== 'duration') unsupportedConstruct(reader);
    const segments = [token.v];
    reader.next();
    while (reader.isSym('.') && reader.peek(1)?.t === 'name') {
      reader.next();
      segments.push((reader.next() as Token).v);
      reader.count();
    }
    if (reader.isSym('(')) functionCall(token, text);
    // Multi-word FEEL function names ("string join", "day of week") read as a name run before '('.
    for (let ahead = 0; reader.peek(ahead)?.t === 'name'; ahead++) if (reader.isSym('(', ahead + 1)) functionCall(token, text);
    return { kind: 'path', segments };
  }
  return unsupportedConstruct(reader);
}

function positive(reader: Reader, text: string): FeelPositive {
  reader.count();
  const token = reader.peek();
  if (token?.t === 'sym' && ['<', '<=', '>', '>='].includes(token.v)) {
    reader.next();
    const op = token.v === '<' ? 'lt' : token.v === '<=' ? 'le' : token.v === '>' ? 'gt' : 'ge';
    return { op, endpoint: literalOrPath(reader, text) };
  }
  if (token?.t === 'sym' && ['[', '(', ']'].includes(token.v)) {
    // An interval: opening bracket, endpoint, '..', endpoint, closing bracket. A '[' or '(' that does
    // not open a range is a list literal or a parenthesized expression, both outside the profile.
    const open = token.v;
    reader.next();
    const low = literalOrPath(reader, text);
    if (!reader.isSym('..')) {
      if (open === '[') throw new FeelSubsetError('feel.unsupported-construct', 'List literals and filters are outside the profile', token.at);
      if (open === '(') throw new FeelSubsetError('feel.unsupported-construct', 'Parenthesized expressions are outside the profile', token.at);
      throw new FeelSubsetError('feel.syntax', 'Expected .. in a range', reader.at());
    }
    const save = open;
    reader.next();
    const high = literalOrPath(reader, text);
    const close = reader.next();
    if (close?.t !== 'sym' || ![']', ')', '['].includes(close.v)) throw new FeelSubsetError('feel.syntax', 'Expected a closing range bracket', reader.at());
    return { op: 'range', low, high, lowClosed: save === '[', highClosed: close.v === ']' };
  }
  return { op: 'eq', endpoint: literalOrPath(reader, text) };
}

function guard(text: string): string {
  if (text.length > BOUNDS.maxExpressionChars) throw new FeelSubsetError('feel.too-long', `Expression exceeds ${BOUNDS.maxExpressionChars} characters`, BOUNDS.maxExpressionChars);
  return text;
}

/** Parses a decision-table input entry. */
export function parseUnaryTests(source: string, names: ReadonlyArray<string>): FeelUnaryTests {
  const text = guard(source);
  const tokens = tokenize(text, names);
  if (tokens.length === 0) throw new FeelSubsetError('feel.empty-entry', 'Empty input entry; use - for any value', 0);
  if (tokens.length === 1 && tokens[0]?.t === 'sym' && tokens[0].v === '-') return { kind: 'any' };
  const reader = new Reader(tokens, text);
  let negated = false;
  if (reader.isWord('not') && reader.isSym('(', 1)) {
    negated = true;
    reader.next();
    reader.next();
  }
  const tests: FeelPositive[] = [positive(reader, text)];
  while (reader.isSym(',')) {
    reader.next();
    tests.push(positive(reader, text));
    if (tests.length > BOUNDS.maxListItems) throw new FeelSubsetError('feel.list-too-long', `Unary test list exceeds ${BOUNDS.maxListItems} items`, reader.at());
  }
  if (negated) reader.expectSym(')');
  if (!reader.done()) unsupportedConstruct(reader);
  return { kind: 'tests', negated, tests };
}

/** Parses an input expression: a declared fact path only. */
export function parseInputExpression(source: string, names: ReadonlyArray<string>): FeelPath {
  const text = guard(source);
  const reader = new Reader(tokenize(text, names), text);
  if (reader.done()) throw new FeelSubsetError('feel.empty-entry', 'Empty input expression', 0);
  const endpoint = literalOrPath(reader, text);
  if (!reader.done()) unsupportedConstruct(reader);
  if (endpoint.kind !== 'path') throw new FeelSubsetError('feel.unsupported-construct', 'Input expressions select a declared fact path', 0);
  return endpoint;
}

/** Parses an output or default output entry: a typed constant or a declared fact path. */
export function parseOutputEntry(source: string, names: ReadonlyArray<string>): FeelEndpoint {
  const text = guard(source);
  const reader = new Reader(tokenize(text, names), text);
  if (reader.done()) throw new FeelSubsetError('feel.empty-entry', 'Empty output entry', 0);
  const endpoint = literalOrPath(reader, text);
  if (!reader.done()) unsupportedConstruct(reader);
  return endpoint;
}
