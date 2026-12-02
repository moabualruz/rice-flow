// XPath regular expressions (fn:matches, fn:replace, fn:tokenize) on the bounded engine: semantics, the translation to the
// engine dialect, and catastrophic patterns that finish within a bound instead of hanging.
import assert from 'node:assert/strict';
import test from 'node:test';
import { javaMatches, regexEngineKind, XPathRegexError, xpathMatches, xpathReplace, xpathToJava, xpathTokenize } from '../dist/index.js';

const free = () => undefined;
/** A charge that throws once `limit` steps are spent, as an evaluator's step budget does. */
const budget = (limit) => {
  let spent = 0;
  return (steps) => {
    spent += steps;
    if (spent > limit) throw new RangeError('step budget exhausted');
  };
};

test('fn:matches searches, honours flags and XPath constructs', () => {
  assert.equal(xpathMatches('Hello', '^h', 'i', free), true);
  assert.equal(xpathMatches('abc', 'b', '', free), true);
  assert.equal(xpathMatches('abc\n', 'c$', '', free), false, 'XPath $ is the end of the input only');
  assert.equal(xpathMatches('a\nb', '^b$', 'm', free), true);
  assert.equal(xpathMatches('a\nb', 'a.b', '', free), false);
  assert.equal(xpathMatches('a\nb', 'a.b', 's', free), true);
  assert.equal(xpathMatches('hello world', 'hello\\ sworld', 'x', free), true);
  assert.equal(xpathMatches('a.b', '.', 'q', free), true);
  assert.equal(xpathMatches('ab', '.', 'q', free), false);
  assert.equal(xpathMatches('x', '[A-Z-[OI]]', 'i', free), true);
  assert.equal(xpathMatches('O', '[A-Z-[OI]]', '', free), false);
  assert.equal(xpathMatches('hello', '^\\p{IsBasicLatin}+$', '', free), true);
  assert.equal(xpathMatches('aA', '(a)\\1', 'i', free), true, 'backreferences run on the bounded backtracker');
});

test('fn:replace and fn:tokenize follow XPath, refusing empty matches and bad replacements', () => {
  assert.equal(xpathReplace('0123456789', '(\\d{3})(\\d{3})(\\d{4})', '($1) $2-$3', '', free, 1e6), '(012) 345-6789');
  assert.equal(xpathReplace('facetiously', '[iouy]', '[$0]', '', free, 1e6), 'facet[i][o][u]sl[y]');
  assert.equal(xpathReplace('a$b', '$', '\\$', 'q', free, 1e6), 'a\\$b', 'q makes the replacement literal');
  assert.equal(xpathReplace('abc', 'b', '\\\\', '', free, 1e6), 'a\\c');
  assert.deepEqual(xpathTokenize('a1b22c', '\\d+', '', free), ['a', 'b', 'c']);
  assert.deepEqual(xpathTokenize(',a,,b,', ',', '', free), ['', 'a', '', 'b', '']);
  for (const [run, what] of [
    [() => xpathReplace('abc', 'x*', 'y', '', free, 1e6), 'empty match'],
    [() => xpathTokenize('abc', 'x*', '', free), 'empty match'],
    [() => xpathReplace('abc', 'b', '$x', '', free, 1e6), 'bad $'],
    [() => xpathReplace('abc', 'b', '\\n', '', free, 1e6), 'bad escape'],
    [() => xpathMatches('abc', '(?i)a', '', free), 'Perl group'],
    [() => xpathMatches('abc', 'a', 'g', free), 'unknown flag'],
    [() => xpathMatches('abcd', '(asd)[asd\\0]', '', free), 'octal escape'],
    [() => xpathMatches('abc', '\\p{IsNoSuchBlock}', '', free), 'unknown block'],
  ])
    assert.throws(run, XPathRegexError, what);
});

test('the translation keeps end anchors linear: XPath $ becomes \\z', () => {
  assert.equal(xpathToJava('(a+)+$'), '(a+)+\\z');
  assert.equal(xpathToJava('[$]$'), '[$]\\z');
  assert.equal(xpathToJava('a$', 'm'), '(?m)a$');
  assert.deepEqual(regexEngineKind(xpathToJava('(a+)+$')), { find: 're2', whole: 're2' });
});

test('catastrophic patterns finish within a bound instead of hanging', () => {
  const evil = `${'a'.repeat(40)}!`;
  const started = performance.now();
  // Linear on RE2: the classic ReDoS shapes answer at once.
  assert.equal(xpathMatches(evil, '(a+)+$', '', free), false);
  assert.equal(xpathMatches(`${'a'.repeat(5000)}`, '(a|aa)+b', '', free), false);
  assert.equal(xpathReplace(evil, '(a+)+$', 'x', '', free, 1e6), evil);
  assert.deepEqual(xpathTokenize('x'.repeat(2000), '(x+x+)+y', '', free), ['x'.repeat(2000)]);
  // A backreference forces the backtracker, which spends the step budget and stops.
  assert.throws(() => xpathMatches(evil, '(a+)+\\1b', '', budget(50_000)), RangeError);
  assert.ok(performance.now() - started < 2000, `bounded: ${(performance.now() - started).toFixed(0)} ms`);
});

test('XPath errors: back-references must name a closed group, property escapes take no spaces', () => {
  for (const [pattern, what] of [
    ['(.)\\3', 'unknown group'],
    ['\\3', 'no group'],
    ['(asd)[\\1]', 'back-reference in a class'],
    ['(asd)[asd\\1]', 'back-reference in a class'],
    ['(a\\1)', 'group not yet closed'],
    ['\\p{ IsBasicLatin}+', 'space in a property escape'],
  ])
    assert.throws(() => xpathMatches('h', pattern, '', free), XPathRegexError, what);
  assert.equal(xpathMatches('hello world', '\\p{ I s B a s i c L a t i n }+', 'x', free), true);
});

test('the i flag folds Unicode case and negates after folding', () => {
  assert.equal(xpathMatches('K', 'k', 'i', free), true, 'the Kelvin sign folds to k');
  assert.equal(xpathMatches('Q', '[^Q]', 'i', free), false);
  assert.equal(xpathMatches('q', '[^Q]', 'i', free), false);
  assert.equal(xpathMatches('x', '[^Q]', 'i', free), true);
  assert.equal(xpathMatches('Été', '^éTÉ$', 'i', free), true);
});

test('java.util.regex: a case-insensitive negated class excludes both cases; (?u) folds Unicode', () => {
  for (const kind of ['(?i)[^Q]', '(?i)[^Q]+']) {
    assert.equal(javaMatches(kind, 'q', free), false, kind);
    assert.equal(javaMatches(kind, 'Q', free), false, kind);
  }
  assert.equal(javaMatches('(?i)k', 'K', free), false, 'ASCII-only case folding by default');
  assert.equal(javaMatches('(?iu)k', 'K', free), true);
  assert.equal(javaMatches('(?i)(a)\\1', 'aA', free), true);
});
