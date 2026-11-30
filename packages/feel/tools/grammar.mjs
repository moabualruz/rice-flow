// Generates the forked lezer-feel parser (src/lezer-feel/parser.js and parser.terms.js) from feel.grammar with the
// pinned @lezer/generator, as the upstream build does (`lezer-generator src/feel.grammar -o src/parser`).
//
//   node tools/grammar.mjs           regenerate
//   node tools/grammar.mjs --check   fail when the committed parser differs from the grammar
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'lezer-feel');
const grammar = readFileSync(join(dir, 'feel.grammar'), 'utf8');

let buildParserFile;
try {
  ({ buildParserFile } = await import('@lezer/generator'));
} catch {
  // The generator is a development dependency; a published install only needs the committed parser.
  if (process.argv.includes('--check')) {
    console.log('grammar: @lezer/generator is not installed; skipping the drift check');
    process.exit(0);
  }
  throw new Error('grammar: install the development dependencies to regenerate the parser');
}

const { parser, terms } = buildParserFile(grammar, { fileName: 'feel.grammar', moduleStyle: 'es' });
const files = { 'parser.js': parser, 'parser.terms.js': terms };

if (process.argv.includes('--check')) {
  const stale = Object.entries(files).filter(([name, text]) => {
    try {
      return readFileSync(join(dir, name), 'utf8') !== text;
    } catch {
      return true;
    }
  });
  if (stale.length > 0) {
    console.error(`grammar: ${stale.map(([name]) => name).join(', ')} differ from feel.grammar; run npm run grammar -w @moabualruz/rice-flow-feel`);
    process.exit(1);
  }
} else for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
