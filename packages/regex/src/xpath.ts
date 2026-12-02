// XPath and XQuery regular expressions (fn:matches, fn:replace, fn:tokenize), as FEEL `matches`, `replace` and `split`
// use them, on the bounded engine of this package: a pattern is translated to the java.util.regex dialect the engine
// parses and then runs in linear time on RE2 or, for what RE2 cannot express (backreferences), on the step-bounded
// backtracker, which charges the evaluation's step budget. Nothing reaches the host's unbounded RegExp.
//
// Translation: flags `s`, `m`, `i` become inline flags; `x` removes whitespace outside classes; `q` quotes the whole
// pattern; `\p{IsBlock}` becomes the block's code point range; character class subtraction `[a-z-[aeiou]]` becomes
// intersection with the complement `[a-z&&[^aeiou]]`; `$` without the m flag becomes `\z`. Constructs XPath does not
// have (`(?...)` groups and `\0`) are syntax errors.

import { type Charge, compileJavaRegex, JavaRegexRuntimeError, JavaRegexSyntaxError, javaReplace, javaSplit } from './engine.js';

export class XPathRegexError extends Error {}

const FLAGS = /^[smixq]*$/;

/** Unicode blocks XPath names with \p{IsBlock}, as code point ranges. */
const BLOCKS: Readonly<Record<string, string>> = {
  BasicLatin: '\\u0000-\\u007F',
  'Latin-1Supplement': '\\u0080-\\u00FF',
  'LatinExtended-A': '\\u0100-\\u017F',
  'LatinExtended-B': '\\u0180-\\u024F',
  Greek: '\\u0370-\\u03FF',
  GreekandCoptic: '\\u0370-\\u03FF',
  Cyrillic: '\\u0400-\\u04FF',
  Hebrew: '\\u0590-\\u05FF',
  Arabic: '\\u0600-\\u06FF',
  CJKUnifiedIdeographs: '\\u4E00-\\u9FFF',
};

/** Rewrites the pattern outside character classes, leaving escapes and class contents as they are. */
function outsideClasses(source: string, rewrite: (c: string) => string): string {
  let out = '';
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '\\') {
      out += c + (source[i + 1] ?? '');
      i++;
      continue;
    }
    if (c === '[') inClass = true;
    if (c === ']') inClass = false;
    out += inClass ? c : rewrite(c);
  }
  return out;
}

/**
 * The x flag removes whitespace outside character classes before the pattern is read, so it also splits an escape
 * (`\\ s` is `\\s`, as XPath and the DMN TCK have it).
 */
function stripWhitespace(source: string): string {
  let out = '';
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (/\s/.test(c) && !inClass) continue;
    if (c === '\\' && i + 1 < source.length && !/\s/.test(source[i + 1])) {
      out += c + source[i + 1];
      i++;
      continue;
    }
    if (c === '[') inClass = true;
    if (c === ']') inClass = false;
    out += c;
  }
  return out;
}

/**
 * XPath rules the engine dialect does not enforce: a back-reference must name a group already closed (and never appear
 * in a character class), and a property escape is \\p{Name} with no spaces. Throws XPathRegexError.
 */
function validate(source: string): void {
  const open: number[] = [];
  const closed = new Set<number>();
  let groups = 0;
  let inClass = 0;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '\\') {
      const next = source[i + 1] ?? '';
      if (next === 'p' || next === 'P') {
        const m = /^\{[A-Za-z0-9-]+\}/.exec(source.slice(i + 2));
        if (!m) throw new XPathRegexError('a property escape must be \\p{Name}');
        i += 1 + m[0].length;
        continue;
      }
      if (/[0-9]/.test(next)) {
        if (inClass > 0) throw new XPathRegexError('a back-reference cannot appear in a character class');
        // The longest digit sequence naming a closed group (XPath 3.1, 5.6.1).
        let digits = next;
        while (/[0-9]/.test(source[i + 1 + digits.length] ?? '') && Number(digits + source[i + 1 + digits.length]) <= groups) digits += source[i + 1 + digits.length];
        if (!closed.has(Number(digits))) throw new XPathRegexError(`back-reference \\${digits} names no closed group`);
        i += digits.length;
        continue;
      }
      i++;
      continue;
    }
    if (c === '[') inClass++;
    else if (c === ']' && inClass > 0) inClass--;
    else if (inClass === 0 && c === '(') open.push(++groups);
    else if (inClass === 0 && c === ')') {
      const g = open.pop();
      if (g !== undefined) closed.add(g);
    }
  }
}

/** Translates an XPath pattern and flags to the engine's java.util.regex dialect. Throws XPathRegexError. */
export function xpathToJava(pattern: string, flags = ''): string {
  if (!FLAGS.test(flags)) throw new XPathRegexError(`invalid regex flags ${JSON.stringify(flags)}`);
  let source = pattern;
  if (flags.includes('q')) {
    source = source.replace(/[\\^$.|?*+()[\]{}]/g, (c) => `\\${c}`);
  } else {
    if (flags.includes('x')) source = stripWhitespace(source);
    if (/\(\?|\\0/.test(source)) throw new XPathRegexError('the pattern uses a construct XPath regular expressions do not have');
    validate(source);
    let unknown: string | undefined;
    source = source.replace(/\\([pP])\{Is([A-Za-z0-9-]+)\}/g, (_m, p: string, name: string) => {
      const range = BLOCKS[name];
      if (range === undefined) unknown = name;
      return p === 'p' ? `[${range}]` : `[^${range}]`;
    });
    if (unknown !== undefined) throw new XPathRegexError(`unknown Unicode block ${unknown}`);
    source = source.replace(/\[([^\][]*)-\[([^\]]*)\]\]/g, (_m, base: string, minus: string) => `[${base}&&[^${minus}]]`);
    // XPath `$` matches only at the end of the input, where Java's also matches before a final line terminator.
    if (!flags.includes('m')) source = outsideClasses(source, (c) => (c === '$' ? '\\z' : c));
  }
  // XPath's i flag folds Unicode case (java.util.regex needs u for that).
  const inline = ['s', 'm', 'i'].filter((f) => flags.includes(f)).join('') + (flags.includes('i') ? 'u' : '');
  return inline ? `(?${inline})${source}` : source;
}

/** Runs an engine operation, reporting the engine's syntax errors (some surface only when matching) as XPath errors. */
function engine<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof JavaRegexSyntaxError) throw new XPathRegexError(`invalid regular expression: ${error.message}`);
    if (error instanceof JavaRegexRuntimeError) throw new XPathRegexError(error.message);
    throw error;
  }
}

function compile(pattern: string, flags: string) {
  const source = xpathToJava(pattern, flags);
  return { source, compiled: engine(() => compileJavaRegex(source)) };
}

/** fn:matches: whether the pattern matches anywhere in the input. */
export function xpathMatches(input: string, pattern: string, flags: string, charge: Charge): boolean {
  const { compiled } = compile(pattern, flags);
  return engine(() => compiled.find.find(input, 0, charge) !== undefined);
}

/** fn:replace and fn:tokenize refuse a pattern that matches the empty string (FORX0003). */
function nonEmpty(pattern: string, flags: string, charge: Charge): string {
  const { source, compiled } = compile(pattern, flags);
  if (engine(() => compiled.find.find('', 0, charge)) !== undefined) throw new XPathRegexError('the pattern matches the empty string');
  return source;
}

/** An XPath replacement in the engine's form: `$n` group references, `\$` and `\\` escapes; anything else is an error. */
function replacementOf(replacement: string, flags: string): string {
  if (flags.includes('q')) return replacement.replace(/[\\$]/g, (c) => `\\${c}`);
  for (let i = 0; i < replacement.length; i++) {
    const c = replacement[i];
    if (c === '\\') {
      if (replacement[i + 1] !== '\\' && replacement[i + 1] !== '$') throw new XPathRegexError('invalid escape in the replacement');
      i++;
    } else if (c === '$' && !/[0-9]/.test(replacement[i + 1] ?? '')) throw new XPathRegexError('a $ in the replacement must precede a group number');
  }
  return replacement;
}

/** fn:replace: every match replaced. `maxLength` bounds the result. */
export function xpathReplace(input: string, pattern: string, replacement: string, flags: string, charge: Charge, maxLength: number): string {
  const source = nonEmpty(pattern, flags, charge);
  const r = replacementOf(replacement, flags);
  return engine(() => javaReplace(source, input, r, true, charge, maxLength));
}

/** fn:tokenize: the parts between matches, keeping empty parts. */
export function xpathTokenize(input: string, pattern: string, flags: string, charge: Charge): string[] {
  const source = nonEmpty(pattern, flags, charge);
  return engine(() => javaSplit(source, input, -1, charge));
}
