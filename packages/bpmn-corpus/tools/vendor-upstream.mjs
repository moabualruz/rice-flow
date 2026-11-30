// Vendors upstream fixture files byte for byte and records them in corpus/PROVENANCE.json.
//
//   node packages/bpmn-corpus/tools/vendor-upstream.mjs --source <key> --from <checkout> <path>...
//
// The checkout must be a git working tree at the source's pinned commit (PROVENANCE.json `commit`), fetched into an empty
// temporary directory. Each path is copied to corpus/upstream/<key>/<path> and its sha256 recorded. The corpus test
// refuses any drift. Screen files for em and en dashes first: vendored bytes are never edited.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { CORPUS_DIR } from '../src/index.ts';

const { values, positionals } = parseArgs({ options: { source: { type: 'string' }, from: { type: 'string' } }, allowPositionals: true });
if (!values.source || !values.from || positionals.length === 0) throw new Error('usage: vendor-upstream.mjs --source <key> --from <checkout> <path>...');
// Em dash and en dash, built from code points so this file never contains the glyphs.
const DASHES = new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`);
const provenancePath = join(CORPUS_DIR, 'PROVENANCE.json');
const provenance = JSON.parse(readFileSync(provenancePath, 'utf8'));
const source = provenance.sources[values.source];
if (!source) throw new Error(`source ${values.source} is not in PROVENANCE.json; add its repository, commit, license and licenseFile first`);
const head = execFileSync('git', ['-C', values.from, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (head !== source.commit) throw new Error(`checkout is at ${head}, expected pinned ${source.commit}`);
for (const path of positionals) {
  const bytes = readFileSync(join(values.from, path));
  if (DASHES.test(bytes.toString('utf8'))) throw new Error(`${path} contains an em or en dash; pick another file`);
  const target = join(CORPUS_DIR, 'upstream', values.source, path);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(join(values.from, path), target);
  source.files[path] = { sha256: createHash('sha256').update(bytes).digest('hex') };
}
source.files = Object.fromEntries(Object.entries(source.files).sort(([a], [b]) => a.localeCompare(b)));
writeFileSync(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`);
console.log(`vendored ${positionals.length} file(s) from ${values.source} at ${head}`);
