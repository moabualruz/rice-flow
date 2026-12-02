// java.util.regex syntax as an AST, for the step-bounded backtracking matcher (backtrack.ts). Patterns RE2 accepts run on
// re2js instead (linear time); this path serves what RE2 cannot express: backreferences, lookahead, lookbehind with
// groups, possessive quantifiers, atomic groups and class intersection.

export class JavaRegexSyntaxError extends Error {}

export interface Flags {
  readonly i: boolean;
  readonly s: boolean;
  readonly m: boolean;
  readonly x: boolean;
  /** UNICODE_CASE: case-insensitive matching folds Unicode, not only US-ASCII. */
  readonly u: boolean;
}

/** A set of UTF-16 code units (Java's regex classes work on code points; astral characters match as pairs here). */
export type CharSet =
  | { readonly t: 'range'; readonly from: number; readonly to: number }
  | { readonly t: 'pred'; readonly name: string }
  | { readonly t: 'union'; readonly items: readonly CharSet[]; readonly negated: boolean }
  | { readonly t: 'and'; readonly left: CharSet; readonly right: CharSet };

export type Node =
  | { readonly t: 'empty' }
  | { readonly t: 'char'; readonly code: number; readonly i: boolean; readonly u?: boolean }
  | { readonly t: 'set'; readonly set: CharSet; readonly i: boolean; readonly u?: boolean }
  | { readonly t: 'any'; readonly s: boolean }
  | { readonly t: 'seq'; readonly items: readonly Node[] }
  | { readonly t: 'alt'; readonly items: readonly Node[] }
  | { readonly t: 'group'; readonly index: number | undefined; readonly body: Node }
  | { readonly t: 'atomic'; readonly body: Node }
  | { readonly t: 'look'; readonly ahead: boolean; readonly negated: boolean; readonly body: Node }
  | { readonly t: 'repeat'; readonly body: Node; readonly min: number; readonly max: number; readonly mode: 'greedy' | 'lazy' | 'possessive' }
  | { readonly t: 'backref'; readonly index: number; readonly i: boolean; readonly u?: boolean }
  | { readonly t: 'assert'; readonly kind: 'bol' | 'eol' | 'start' | 'last' | 'end' | 'endz' | 'word' | 'nonword'; readonly m: boolean };

export interface Pattern {
  readonly root: Node;
  readonly groups: number;
  readonly names: ReadonlyMap<string, number>;
}

const PREDEFINED: Readonly<Record<string, string>> = {
  d: 'digit',
  D: '!digit',
  w: 'word',
  W: '!word',
  s: 'space',
  S: '!space',
  h: 'hspace',
  H: '!hspace',
  v: 'vspace',
  V: '!vspace',
};

/** Parses a Java regular expression. Throws JavaRegexSyntaxError. */
export function parseJavaRegex(source: string): Pattern {
  let pos = 0;
  let groups = 0;
  const names = new Map<string, number>();
  let depth = 0;

  const peek = (offset = 0): string | undefined => source[pos + offset];
  const fail = (message: string): never => {
    throw new JavaRegexSyntaxError(`${message} near index ${pos}`);
  };

  function skipExtended(flags: Flags): void {
    if (!flags.x) return;
    for (;;) {
      const c = peek();
      if (c !== undefined && /\s/.test(c)) pos++;
      else if (c === '#') {
        while (pos < source.length && source[pos] !== '\n') pos++;
      } else return;
    }
  }

  function alternation(flags: Flags): Node {
    if (++depth > 200) fail('the pattern nests too deeply');
    const items: Node[] = [];
    let current: Flags = flags;
    for (;;) {
      const { node, flags: after } = sequence(current);
      items.push(node);
      current = after;
      if (peek() !== '|') break;
      pos++;
    }
    depth--;
    return items.length === 1 ? items[0] : { t: 'alt', items };
  }

  function sequence(start: Flags): { node: Node; flags: Flags } {
    let flags = start;
    const items: Node[] = [];
    for (;;) {
      skipExtended(flags);
      const c = peek();
      if (c === undefined || c === '|' || c === ')') break;
      if (c === '(' && peek(1) === '?' && /^[idmsuxU-]*\)/.test(source.slice(pos + 2))) {
        // Inline flags for the rest of the enclosing group: (?i), (?-i), (?im-sx).
        const close = source.indexOf(')', pos);
        flags = applyFlags(flags, source.slice(pos + 2, close));
        pos = close + 1;
        continue;
      }
      let atom = term(flags);
      skipExtended(flags);
      atom = quantified(atom, flags);
      items.push(atom);
    }
    return { node: items.length === 1 ? items[0] : items.length === 0 ? { t: 'empty' } : { t: 'seq', items }, flags };
  }

  function applyFlags(flags: Flags, spec: string): Flags {
    let on = true;
    const next = { ...flags };
    for (const ch of spec) {
      if (ch === '-') on = false;
      else if (ch === 'i' || ch === 's' || ch === 'm' || ch === 'x' || ch === 'u') next[ch] = on;
    }
    return next;
  }

  function quantified(atom: Node, flags: Flags): Node {
    let node = atom;
    for (;;) {
      const c = peek();
      let min: number;
      let max: number;
      if (c === '*') [min, max] = [0, Infinity];
      else if (c === '+') [min, max] = [1, Infinity];
      else if (c === '?') [min, max] = [0, 1];
      else if (c === '{' && /^\{\d+(,\d*)?\}/.test(source.slice(pos))) {
        const m = /^\{(\d+)(,(\d*))?\}/.exec(source.slice(pos)) as RegExpExecArray;
        min = Number(m[1]);
        max = m[2] === undefined ? min : m[3] === '' ? Infinity : Number(m[3]);
        if (max < min) fail('illegal repetition range');
        pos += m[0].length - 1;
      } else return node;
      if (node.t === 'assert' || node.t === 'empty') fail('dangling meta character');
      if (node.t === 'repeat') fail('dangling meta character');
      pos++;
      let mode: 'greedy' | 'lazy' | 'possessive' = 'greedy';
      if (peek() === '?') {
        mode = 'lazy';
        pos++;
      } else if (peek() === '+') {
        mode = 'possessive';
        pos++;
      }
      node = { t: 'repeat', body: node, min, max, mode };
      skipExtended(flags);
      if (peek() === '*' || peek() === '+' || peek() === '?' || (peek() === '{' && /^\{\d/.test(source.slice(pos)))) fail('dangling meta character');
    }
  }

  function group(flags: Flags): Node {
    pos++; // (
    let node: Node;
    if (peek() === '?') {
      const rest = source.slice(pos + 1);
      if (rest.startsWith(':')) {
        pos += 2;
        node = { t: 'group', index: undefined, body: alternation(flags) };
      } else if (rest.startsWith('>')) {
        pos += 2;
        node = { t: 'atomic', body: alternation(flags) };
      } else if (rest.startsWith('=') || rest.startsWith('!')) {
        pos += 2;
        node = { t: 'look', ahead: true, negated: rest[0] === '!', body: alternation(flags) };
      } else if (rest.startsWith('<=') || rest.startsWith('<!')) {
        pos += 3;
        node = { t: 'look', ahead: false, negated: rest[1] === '!', body: alternation(flags) };
      } else if (rest.startsWith('<')) {
        const m = /^<([A-Za-z][A-Za-z0-9]*)>/.exec(rest);
        if (!m) fail('bad named group');
        const name = (m as RegExpExecArray)[1];
        if (names.has(name)) fail(`named group ${name} is already defined`);
        const index = ++groups;
        names.set(name, index);
        pos += 1 + (m as RegExpExecArray)[0].length;
        node = { t: 'group', index, body: alternation(flags) };
      } else {
        const m = /^([idmsuxU-]*):/.exec(rest);
        if (!m) fail('unknown inline modifier');
        pos += 1 + (m as RegExpExecArray)[0].length;
        node = { t: 'group', index: undefined, body: alternation(applyFlags(flags, (m as RegExpExecArray)[1])) };
      }
    } else {
      const index = ++groups;
      node = { t: 'group', index, body: alternation(flags) };
    }
    if (peek() !== ')') fail('unclosed group');
    pos++;
    return node;
  }

  function term(flags: Flags): Node {
    const c = peek() as string;
    switch (c) {
      case '(':
        return group(flags);
      case '[':
        return { t: 'set', set: charClass(flags), i: flags.i, ...(flags.u ? { u: true } : {}) };
      case '.':
        pos++;
        return { t: 'any', s: flags.s };
      case '^':
        pos++;
        return { t: 'assert', kind: 'bol', m: flags.m };
      case '$':
        pos++;
        return { t: 'assert', kind: 'eol', m: flags.m };
      case '\\':
        return backslash(flags);
      case '*':
      case '+':
      case '?':
        return fail('dangling meta character');
      default:
        pos++;
        return { t: 'char', code: c.charCodeAt(0), i: flags.i, ...(flags.u ? { u: true } : {}) };
    }
  }

  /** `\Q...\E`, assertions, backreferences, predefined classes and character escapes. */
  function backslash(flags: Flags): Node {
    pos++;
    const c = peek();
    if (c === undefined) fail('trailing backslash');
    if (c === 'Q') {
      pos++;
      const end = source.indexOf('\\E', pos);
      const text = source.slice(pos, end < 0 ? source.length : end);
      pos = end < 0 ? source.length : end + 2;
      const items: Node[] = [...text].flatMap((ch) => [...ch].map((u) => ({ t: 'char', code: u.charCodeAt(0), i: flags.i, ...(flags.u ? { u: true } : {}) }) as Node));
      return items.length === 1 ? items[0] : { t: 'seq', items };
    }
    const asserts: Readonly<Record<string, Node>> = {
      b: { t: 'assert', kind: 'word', m: false },
      B: { t: 'assert', kind: 'nonword', m: false },
      A: { t: 'assert', kind: 'start', m: false },
      G: { t: 'assert', kind: 'last', m: false },
      z: { t: 'assert', kind: 'end', m: false },
      Z: { t: 'assert', kind: 'endz', m: false },
    };
    if (c !== undefined && asserts[c]) {
      pos++;
      return asserts[c];
    }
    if (c !== undefined && c >= '1' && c <= '9') {
      // Java reads as many digits as form a group number that exists.
      let index = Number(c);
      pos++;
      while (peek() !== undefined && /\d/.test(peek() as string) && index * 10 + Number(peek()) <= groups) {
        index = index * 10 + Number(peek());
        pos++;
      }
      return { t: 'backref', index, i: flags.i, ...(flags.u ? { u: true } : {}) };
    }
    if (c === 'k') {
      const m = /^k<([A-Za-z][A-Za-z0-9]*)>/.exec(source.slice(pos));
      if (!m) fail('\\k is not followed by <name>');
      const index = names.get((m as RegExpExecArray)[1]);
      if (index === undefined) fail(`named group ${(m as RegExpExecArray)[1]} does not exist`);
      pos += (m as RegExpExecArray)[0].length;
      return { t: 'backref', index: index as number, i: flags.i, ...(flags.u ? { u: true } : {}) };
    }
    const set = classEscape();
    if (set) return { t: 'set', set, i: flags.i, ...(flags.u ? { u: true } : {}) };
    return { t: 'char', code: charEscape(), i: flags.i, ...(flags.u ? { u: true } : {}) };
  }

  /** A predefined or property class after a backslash, or undefined. */
  function classEscape(): CharSet | undefined {
    const c = peek() as string;
    if (PREDEFINED[c]) {
      pos++;
      const name = PREDEFINED[c];
      return name.startsWith('!') ? { t: 'union', items: [{ t: 'pred', name: name.slice(1) }], negated: true } : { t: 'pred', name };
    }
    if (c === 'p' || c === 'P') {
      pos++;
      let name: string;
      if (peek() === '{') {
        const close = source.indexOf('}', pos);
        if (close < 0) fail('unclosed character family');
        name = source.slice(pos + 1, close);
        pos = close + 1;
      } else {
        name = peek() ?? fail('illegal character family');
        pos++;
      }
      const pred: CharSet = { t: 'pred', name: `p:${name}` };
      return c === 'P' ? { t: 'union', items: [pred], negated: true } : pred;
    }
    return undefined;
  }

  /** A single character escape after a backslash; returns its UTF-16 code unit. */
  function charEscape(): number {
    const c = peek() as string;
    pos++;
    const simple: Readonly<Record<string, number>> = { t: 9, n: 10, r: 13, f: 12, a: 7, e: 27 };
    if (simple[c] !== undefined) return simple[c];
    if (c === '0') {
      const m = /^[0-7]{1,3}/.exec(source.slice(pos));
      if (!m) fail('illegal octal escape');
      let digits = (m as RegExpExecArray)[0];
      if (digits.length === 3 && Number(digits[0]) > 3) digits = digits.slice(0, 2);
      pos += digits.length;
      return Number.parseInt(digits, 8);
    }
    if (c === 'x') {
      if (peek() === '{') {
        const close = source.indexOf('}', pos);
        const hex = source.slice(pos + 1, close);
        if (close < 0 || !/^[0-9a-fA-F]+$/.test(hex)) fail('illegal hexadecimal escape');
        pos = close + 1;
        const cp = Number.parseInt(hex, 16);
        if (cp > 0xffff) fail('astral code points in \\x{} are not supported by the bounded matcher');
        return cp;
      }
      const hex = source.slice(pos, pos + 2);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) fail('illegal hexadecimal escape');
      pos += 2;
      return Number.parseInt(hex, 16);
    }
    if (c === 'u') {
      const hex = source.slice(pos, pos + 4);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('illegal Unicode escape');
      pos += 4;
      return Number.parseInt(hex, 16);
    }
    if (c === 'c') {
      const ch = peek() ?? fail('illegal control escape');
      pos++;
      return ch.charCodeAt(0) ^ 64;
    }
    if (/[A-Za-z]/.test(c)) fail(`illegal or unsupported escape sequence \\${c}`);
    return c.charCodeAt(0);
  }

  /** `[...]` with ranges, negation, nested classes, predefined classes and `&&` intersection. */
  function charClass(flags: Flags): CharSet {
    pos++; // [
    let negated = false;
    if (peek() === '^') {
      negated = true;
      pos++;
    }
    let items: CharSet[] = [];
    let result: CharSet | undefined;
    let first = true;
    for (;;) {
      const c = peek() ?? fail('unclosed character class');
      if (c === ']' && !first) {
        pos++;
        break;
      }
      first = false;
      if (c === '&' && peek(1) === '&') {
        pos += 2;
        const left: CharSet = result ? { t: 'and', left: result, right: { t: 'union', items, negated: false } } : { t: 'union', items, negated: false };
        result = left;
        items = [];
        continue;
      }
      if (c === '[') {
        items.push(charClass(flags));
        continue;
      }
      let low: number;
      if (c === '\\') {
        pos++;
        const set = classEscape();
        if (set) {
          items.push(set);
          continue;
        }
        if (peek() === 'Q') {
          pos++;
          const end = source.indexOf('\\E', pos);
          const text = source.slice(pos, end < 0 ? source.length : end);
          pos = end < 0 ? source.length : end + 2;
          for (const u of text) items.push({ t: 'range', from: u.charCodeAt(0), to: u.charCodeAt(0) });
          continue;
        }
        low = charEscape();
      } else {
        pos++;
        low = c.charCodeAt(0);
      }
      if (peek() === '-' && peek(1) !== undefined && peek(1) !== ']' && peek(1) !== '[') {
        pos++;
        let high: number;
        if (peek() === '\\') {
          pos++;
          high = charEscape();
        } else {
          high = (peek() as string).charCodeAt(0);
          pos++;
        }
        if (high < low) fail('illegal character range');
        items.push({ t: 'range', from: low, to: high });
      } else items.push({ t: 'range', from: low, to: low });
    }
    const last: CharSet = { t: 'union', items, negated: false };
    const body: CharSet = result ? { t: 'and', left: result, right: last } : last;
    return negated ? { t: 'union', items: [body], negated: true } : body;
  }

  const root = alternation({ i: false, s: false, m: false, x: false, u: false });
  if (pos < source.length) fail(source[pos] === ')' ? 'unmatched closing )' : 'unexpected character');
  return { root, groups, names };
}
