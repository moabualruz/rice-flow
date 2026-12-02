// Case-insensitive matching. java.util.regex folds US-ASCII only unless UNICODE_CASE (`(?u)`) is set; XPath's `i` flag
// folds Unicode. A character matches case-insensitively when any member of its case class does; a negated class is
// negated after folding, so `(?i)[^Q]` matches neither `Q` nor `q`.

/** The other ASCII case of a letter, or the character itself. */
export function asciiOther(c: number): number {
  if (c >= 65 && c <= 90) return c + 32;
  if (c >= 97 && c <= 122) return c - 32;
  return c;
}

const MAX_FOLDED = 0x1ffff;
let unicodeClasses: Map<number, readonly number[]> | undefined;

/** Single code point of a string, or undefined when it has more (`ß` uppercases to `SS`). */
function single(text: string): number | undefined {
  const cp = text.codePointAt(0);
  return cp !== undefined && String.fromCodePoint(cp).length === text.length ? cp : undefined;
}

/** Unicode simple case classes, built once from the engine's case mappings (characters whose fold keys agree). */
function classes(): Map<number, readonly number[]> {
  if (unicodeClasses === undefined) {
    const byKey = new Map<number, number[]>();
    for (let c = 0; c <= MAX_FOLDED; c++) {
      if (c >= 0xd800 && c <= 0xdfff) continue;
      const s = String.fromCodePoint(c);
      const upper = single(s.toUpperCase()) ?? c;
      const key = single(String.fromCodePoint(upper).toLowerCase()) ?? upper;
      const members = byKey.get(key);
      if (members) members.push(c);
      else byKey.set(key, [c]);
    }
    unicodeClasses = new Map();
    for (const members of byKey.values()) if (members.length > 1) for (const m of members) unicodeClasses.set(m, members);
  }
  return unicodeClasses;
}

/** Every character that matches `c` case-insensitively, `c` included. */
export function caseVariants(c: number, unicode: boolean): readonly number[] {
  if (!unicode) {
    const other = asciiOther(c);
    return other === c ? [c] : [c, other];
  }
  return classes().get(c) ?? [c];
}
