// java.util.regex for the JUEL method table without the host's unbounded backtracking. A pattern is parsed as Java regex
// syntax (syntax.ts); when every construct has an exact RE2 form, it is emitted as RE2 syntax and runs on re2js in linear
// time; otherwise (backreferences, lookaround, atomic groups, possessive quantifiers, `\b`, `\Z`, `$` outside a whole
// match, multiline anchors, Unicode properties) it runs on the step-bounded backtracker, which charges the evaluation's
// step budget. `String.matches`, `replaceAll`, `replaceFirst` and `split` keep Java's semantics on both paths.

import { RE2JS } from 're2js';
import { Backtracker, type Charge, type Spans } from './backtrack.js';
import { caseVariants } from './fold.js';
import { type CharSet, type Node, type Pattern, parseJavaRegex } from './syntax.js';

export type { Charge } from './backtrack.js';
export { JavaRegexSyntaxError } from './syntax.js';

export class JavaRegexRuntimeError extends Error {}

/** A regex result outgrew the evaluation's string bound. */
export class JavaRegexLimitError extends Error {}

interface Engine {
  readonly groups: number;
  readonly names: ReadonlyMap<string, number>;
  /** Which matcher runs the pattern: `re2` (linear) or `backtrack` (step-bounded). */
  readonly kind: 're2' | 'backtrack';
  find(input: string, from: number, charge: Charge): Spans | undefined;
}

// ---- RE2 emission ------------------------------------------------------------------------------------

const MAX_CODE_POINT = 0x10ffff;
type Ranges = [number, number][];

function normalize(ranges: Ranges): Ranges {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const out: Ranges = [];
  for (const [from, to] of sorted) {
    const last = out[out.length - 1];
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

function complement(ranges: Ranges): Ranges {
  const out: Ranges = [];
  let next = 0;
  for (const [from, to] of normalize(ranges)) {
    if (from > next) out.push([next, from - 1]);
    next = to + 1;
  }
  if (next <= MAX_CODE_POINT) out.push([next, MAX_CODE_POINT]);
  return out;
}

function intersect(a: Ranges, b: Ranges): Ranges {
  const out: Ranges = [];
  for (const [af, at] of normalize(a)) for (const [bf, bt] of normalize(b)) if (Math.max(af, bf) <= Math.min(at, bt)) out.push([Math.max(af, bf), Math.min(at, bt)]);
  return normalize(out);
}

const ASCII_PREDICATES: Readonly<Record<string, Ranges>> = {
  digit: [[48, 57]],
  word: [
    [48, 57],
    [65, 90],
    [95, 95],
    [97, 122],
  ],
  space: [
    [9, 13],
    [32, 32],
  ],
  vspace: [
    [10, 13],
    [0x85, 0x85],
    [0x2028, 0x2029],
  ],
  hspace: [
    [9, 9],
    [32, 32],
    [0xa0, 0xa0],
    [0x1680, 0x1680],
    [0x180e, 0x180e],
    [0x2000, 0x200a],
    [0x202f, 0x202f],
    [0x205f, 0x205f],
    [0x3000, 0x3000],
  ],
  'p:Lower': [[97, 122]],
  'p:Upper': [[65, 90]],
  'p:ASCII': [[0, 127]],
  'p:Alpha': [
    [65, 90],
    [97, 122],
  ],
  'p:Digit': [[48, 57]],
  'p:Alnum': [
    [48, 57],
    [65, 90],
    [97, 122],
  ],
  'p:Punct': [
    [33, 47],
    [58, 64],
    [91, 96],
    [123, 126],
  ],
  'p:Graph': [[33, 126]],
  'p:Print': [[32, 126]],
  'p:Blank': [
    [9, 9],
    [32, 32],
  ],
  'p:Cntrl': [
    [0, 31],
    [127, 127],
  ],
  'p:XDigit': [
    [48, 57],
    [65, 70],
    [97, 102],
  ],
  'p:Space': [
    [9, 13],
    [32, 32],
  ],
};

/** The set as explicit code point ranges, or undefined when it needs Unicode property tables. */
function setRanges(set: CharSet): Ranges | undefined {
  switch (set.t) {
    case 'range':
      return [[set.from, set.to]];
    case 'pred':
      return ASCII_PREDICATES[set.name]?.map(([a, b]) => [a, b]);
    case 'union': {
      const parts: Ranges = [];
      for (const item of set.items) {
        const r = setRanges(item);
        if (!r) return undefined;
        parts.push(...r);
      }
      return set.negated ? complement(parts) : normalize(parts);
    }
    case 'and': {
      const left = setRanges(set.left);
      const right = setRanges(set.right);
      return left && right ? intersect(left, right) : undefined;
    }
  }
}

/** Folding a large range code point by code point under Unicode case is left to the backtracker. */
const MAX_UNICODE_FOLD = 4096;

/** Ranges with every case variant added; undefined when a Unicode fold would be too large. */
function withCase(ranges: Ranges, unicode: boolean): Ranges | undefined {
  if (!unicode) return withAsciiCase(ranges);
  const out: Ranges = [];
  for (const [from, to] of ranges) {
    if (to - from > MAX_UNICODE_FOLD) return undefined;
    for (let c = from; c <= to; c++) for (const v of caseVariants(c, true)) out.push([v, v]);
  }
  return normalize(out);
}

/** The set with case folding applied at the leaves, before any negation (`(?i)[^Q]` excludes both cases). */
function foldedRanges(set: CharSet, unicode: boolean): Ranges | undefined {
  switch (set.t) {
    case 'range':
    case 'pred': {
      const r = setRanges(set);
      return r && withCase(r, unicode);
    }
    case 'union': {
      const parts: Ranges = [];
      for (const item of set.items) {
        const r = foldedRanges(item, unicode);
        if (!r) return undefined;
        parts.push(...r);
      }
      return set.negated ? complement(parts) : normalize(parts);
    }
    case 'and': {
      const left = foldedRanges(set.left, unicode);
      const right = foldedRanges(set.right, unicode);
      return left && right ? intersect(left, right) : undefined;
    }
  }
}

function withAsciiCase(ranges: Ranges): Ranges {
  const extra: Ranges = [];
  for (const [from, to] of ranges) {
    const upper = intersect([[from, to]], [[65, 90]]);
    const lower = intersect([[from, to]], [[97, 122]]);
    for (const [a, b] of upper) extra.push([a + 32, b + 32]);
    for (const [a, b] of lower) extra.push([a - 32, b - 32]);
  }
  return normalize([...ranges, ...extra]);
}

const hex = (c: number): string => `\\x{${c.toString(16)}}`;

function emitRanges(ranges: Ranges): string {
  if (ranges.length === 0) return `[^\\x{0}-\\x{10ffff}]`;
  return `[${ranges.map(([a, b]) => (a === b ? hex(a) : `${hex(a)}-${hex(b)}`)).join('')}]`;
}

/** RE2 syntax with exactly the Java meaning, or undefined when the node needs the backtracker. */
function emit(node: Node): string | undefined {
  switch (node.t) {
    case 'empty':
      return '(?:)';
    case 'char': {
      const variants = node.i ? caseVariants(node.code, node.u === true) : [node.code];
      return variants.length > 1 ? emitRanges(normalize(variants.map((v) => [v, v]))) : hex(node.code);
    }
    case 'set': {
      const ranges = node.i ? foldedRanges(node.set, node.u === true) : setRanges(node.set);
      if (!ranges) return undefined;
      return emitRanges(ranges);
    }
    case 'any':
      return node.s ? '(?s:.)' : '[^\\n\\r\\x{85}\\x{2028}\\x{2029}]';
    case 'seq':
    case 'alt': {
      const parts: string[] = [];
      for (const item of node.items) {
        const part = emit(item);
        if (part === undefined) return undefined;
        parts.push(part);
      }
      return node.t === 'seq' ? parts.join('') : `(?:${parts.join('|')})`;
    }
    case 'group': {
      const body = emit(node.body);
      if (body === undefined) return undefined;
      return node.index === undefined ? `(?:${body})` : `(${body})`;
    }
    case 'repeat': {
      if (node.mode === 'possessive' || node.min > 1000 || (Number.isFinite(node.max) && node.max > 1000)) return undefined;
      const body = emit(node.body);
      if (body === undefined) return undefined;
      const count = node.max === Infinity ? (node.min === 0 ? '*' : node.min === 1 ? '+' : `{${node.min},}`) : node.min === 0 && node.max === 1 ? '?' : `{${node.min},${node.max}}`;
      return `(?:${body})${count}${node.mode === 'lazy' ? '?' : ''}`;
    }
    case 'assert':
      if (node.kind === 'start' || (node.kind === 'bol' && !node.m)) return '\\A';
      if (node.kind === 'end') return '\\z';
      return undefined;
    default:
      return undefined;
  }
}

/**
 * For a whole-input match, a trailing `$` (outside multiline mode) or `\Z` is redundant: the match must end at the end of
 * the input, where both hold. Dropping them lets such patterns (for example `^[0-9]+$`) take the linear path.
 */
function stripTrailingEnd(node: Node): Node {
  const isEnd = (n: Node): boolean => n.t === 'assert' && ((n.kind === 'eol' && !n.m) || n.kind === 'endz');
  switch (node.t) {
    case 'assert':
      return isEnd(node) ? { t: 'empty' } : node;
    case 'seq': {
      const items = [...node.items];
      while (items.length > 0 && isEnd(items[items.length - 1])) items.pop();
      if (items.length > 0) items[items.length - 1] = stripTrailingEnd(items[items.length - 1]);
      return { t: 'seq', items };
    }
    case 'alt':
      return { t: 'alt', items: node.items.map(stripTrailingEnd) };
    case 'group':
      return { ...node, body: stripTrailingEnd(node.body) };
    default:
      return node;
  }
}

class Re2Engine implements Engine {
  readonly kind = 're2' as const;
  private readonly re: RE2JS;
  private last: { readonly input: string; readonly matcher: ReturnType<RE2JS['matcher']> } | undefined;
  constructor(
    source: string,
    readonly groups: number,
    readonly names: ReadonlyMap<string, number>,
  ) {
    this.re = RE2JS.compile(source);
  }
  find(input: string, from: number, charge: Charge): Spans | undefined {
    if (this.last?.input !== input) this.last = { input, matcher: this.re.matcher(input) };
    const { matcher } = this.last;
    // Linear time: charge the characters this search can have examined.
    if (!matcher.find(from)) {
      charge(input.length - from + 1);
      return undefined;
    }
    charge(Math.max(1, matcher.end(0) - from + 1));
    const spans: Spans = [];
    for (let g = 0; g <= this.groups; g++) spans.push(matcher.start(g), matcher.end(g));
    return spans.map((v) => (v === undefined || v === null || v < 0 ? -1 : v));
  }
}

class BacktrackEngine implements Engine {
  readonly kind = 'backtrack' as const;
  private readonly matcher: Backtracker;
  constructor(readonly pattern: Pattern) {
    this.matcher = new Backtracker(pattern);
  }
  get groups(): number {
    return this.pattern.groups;
  }
  get names(): ReadonlyMap<string, number> {
    return this.pattern.names;
  }
  find(input: string, from: number, charge: Charge): Spans | undefined {
    return this.matcher.find(input, from, charge);
  }
}

function build(pattern: Pattern, root: Node): Engine {
  const source = emit(root);
  if (source !== undefined) {
    try {
      return new Re2Engine(source, pattern.groups, pattern.names);
    } catch {
      // An emitted pattern RE2 still refuses (an internal size limit) runs on the backtracker.
    }
  }
  return new BacktrackEngine({ ...pattern, root });
}

const CACHE = new Map<string, { readonly find: Engine; readonly whole: Engine }>();
const CACHE_LIMIT = 256;

/** Compiles a Java regex for searching and for whole-input matching. Throws JavaRegexSyntaxError. */
export function compileJavaRegex(source: string): { readonly find: Engine; readonly whole: Engine } {
  const cached = CACHE.get(source);
  if (cached) return cached;
  const pattern = parseJavaRegex(source);
  const wholeRoot: Node = {
    t: 'seq',
    items: [
      { t: 'assert', kind: 'start', m: false },
      { t: 'group', index: undefined, body: stripTrailingEnd(pattern.root) },
      { t: 'assert', kind: 'end', m: false },
    ],
  };
  const compiled = { find: build(pattern, pattern.root), whole: build(pattern, wholeRoot) };
  if (CACHE.size >= CACHE_LIMIT) CACHE.clear();
  CACHE.set(source, compiled);
  return compiled;
}

/** Which matcher a pattern runs on, for tests and diagnostics. */
export function regexEngineKind(source: string): { readonly find: 're2' | 'backtrack'; readonly whole: 're2' | 'backtrack' } {
  const compiled = compileJavaRegex(source);
  return { find: compiled.find.kind, whole: compiled.whole.kind };
}

// ---- java.lang.String operations -----------------------------------------------------------------------

/** Every successive match, advancing past an empty match as java.util.regex.Matcher.find does. */
function* matchesOf(engine: Engine, input: string, charge: Charge): Generator<Spans> {
  let from = 0;
  while (from <= input.length) {
    const spans = engine.find(input, from, charge);
    if (!spans) return;
    yield spans;
    from = spans[1] === spans[0] ? spans[1] + 1 : spans[1];
  }
}

/** `String.matches(regex)`. */
export function javaMatches(regex: string, input: string, charge: Charge): boolean {
  const { whole } = compileJavaRegex(regex);
  return whole.find(input, 0, charge) !== undefined;
}

/** Expands a java.util.regex replacement: `$n`, `${name}`, and `\x` for a literal character. */
function expand(replacement: string, input: string, spans: Spans, engine: Engine): string {
  let out = '';
  for (let i = 0; i < replacement.length; i++) {
    const c = replacement[i];
    if (c === '\\') {
      i++;
      if (i >= replacement.length) throw new JavaRegexRuntimeError('character to be escaped is missing');
      out += replacement[i];
    } else if (c === '$') {
      i++;
      if (i >= replacement.length) throw new JavaRegexRuntimeError('Illegal group reference: group index is missing');
      let group: number;
      if (replacement[i] === '{') {
        const close = replacement.indexOf('}', i);
        if (close < 0) throw new JavaRegexRuntimeError("named capturing group is missing trailing '}'");
        const name = replacement.slice(i + 1, close);
        const index = engine.names.get(name);
        if (index === undefined) throw new JavaRegexRuntimeError(`No group with name {${name}}`);
        group = index;
        i = close;
      } else {
        const d = replacement.charCodeAt(i) - 48;
        if (d < 0 || d > 9) throw new JavaRegexRuntimeError('Illegal group reference');
        group = d;
        while (i + 1 < replacement.length) {
          const next = replacement.charCodeAt(i + 1) - 48;
          if (next < 0 || next > 9 || group * 10 + next > engine.groups) break;
          group = group * 10 + next;
          i++;
        }
        if (group > engine.groups) throw new JavaRegexRuntimeError(`No group ${group}`);
      }
      const [s, e] = [spans[2 * group], spans[2 * group + 1]];
      if (s >= 0 && e >= 0) out += input.slice(s, e);
    } else out += c;
  }
  return out;
}

/** `String.replaceAll` (all) and `String.replaceFirst`. */
export function javaReplace(regex: string, input: string, replacement: string, all: boolean, charge: Charge, maxLength: number): string {
  const { find } = compileJavaRegex(regex);
  let out = '';
  let last = 0;
  for (const spans of matchesOf(find, input, charge)) {
    out += input.slice(last, spans[0]) + expand(replacement, input, spans, find);
    if (out.length > maxLength) throw new JavaRegexLimitError(`a replacement result exceeds maxStringLength ${maxLength}`);
    last = spans[1];
    if (!all) break;
  }
  return out + input.slice(last);
}

/** `String.split(regex, limit)` with java.util.regex.Pattern.split semantics. */
export function javaSplit(regex: string, input: string, limit: number, charge: Charge): string[] {
  const { find } = compileJavaRegex(regex);
  const limited = limit > 0;
  const parts: string[] = [];
  let index = 0;
  for (const spans of matchesOf(find, input, charge)) {
    const [start, end] = spans;
    if (!limited || parts.length < limit - 1) {
      if (index === 0 && start === 0 && start === end) continue;
      parts.push(input.slice(index, start));
      index = end;
    } else {
      parts.push(input.slice(index));
      index = end;
      break;
    }
  }
  if (index === 0) return [input];
  if (!limited || parts.length < limit) parts.push(input.slice(index));
  if (limit === 0) while (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  return parts;
}
