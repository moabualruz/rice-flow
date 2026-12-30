// Vendors and verifies the pinned BPMN MIWG reference models used by the G2 round trip gate.
//
//   node packages/interchange/test/miwg/vendor-corpus.mjs --from <checkout>   copy + write PROVENANCE.json
//   node packages/interchange/test/miwg/vendor-corpus.mjs --verify            recompute digests, fail on drift
//
// The checkout must be a git working tree of https://github.com/bpmn-miwg/bpmn-miwg-test-suite.git at PINNED_COMMIT,
// obtained with `git fetch --depth 1 origin <commit>` into an empty temporary directory. Kept: every reference model
// (Reference/*.bpmn), the companion files those models import that exist in Reference (xsdTypes.xsd, C.10.0.sdmn) and the
// repository LICENSE.txt (Creative Commons Attribution 3.0 Unported). Pictures, PDFs and Visio files are omitted. The
// corpus is a test fixture: it is never shipped in a published package. ATTRIBUTION.md (owned) gives the credit CC-BY
// requires.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../../../../scripts/is-main.mjs';

export const PINNED_COMMIT = 'deaaeab5b5003a10da283256ae4a9100529437fb';
export const SOURCE_URL = 'https://github.com/bpmn-miwg/bpmn-miwg-test-suite.git';
const here = dirname(fileURLToPath(import.meta.url));
export const CORPUS_DIR = join(here, 'corpus');
export const PROVENANCE_PATH = join(CORPUS_DIR, 'PROVENANCE.json');
const COMPANIONS = ['Reference/xsdTypes.xsd', 'Reference/C.10.0.sdmn'];
const ATTRIBUTION_FILES = ['LICENSE.txt'];
/** Imports the reference models declare whose targets the suite does not contain (recorded, never resolved). */
const UNRESOLVED_IMPORTS = {
  'Reference/C.8.0.bpmn': ['Vacation Approval.dmn'],
  'Reference/C.8.1.bpmn': ['Vacation Approval.dmn'],
  'Reference/C.10.0.bpmn': ['Travel Planning.sdmn (the suite holds it as C.10.0.sdmn)'],
};

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

/** The reference model paths, relative to the corpus root. */
export function referenceModels(root = CORPUS_DIR) {
  return readdirSync(join(root, 'Reference'))
    .filter((name) => name.endsWith('.bpmn'))
    .sort()
    .map((name) => `Reference/${name}`);
}

function vendor(checkout) {
  const head = execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (head !== PINNED_COMMIT) throw new Error(`Checkout is at ${head}, expected pinned ${PINNED_COMMIT}`);
  const committed = execFileSync('git', ['-C', checkout, 'log', '-1', '--format=%cI'], { encoding: 'utf8' }).trim();
  const files = [...referenceModels(checkout), ...COMPANIONS, ...ATTRIBUTION_FILES];
  for (const file of files) {
    mkdirSync(dirname(join(CORPUS_DIR, file)), { recursive: true });
    cpSync(join(checkout, file), join(CORPUS_DIR, file));
  }
  const provenance = {
    source: SOURCE_URL,
    commit: PINNED_COMMIT,
    committed,
    license: 'CC-BY-3.0 (LICENSE.txt)',
    selection: 'Reference/*.bpmn plus the imported companions present in Reference; pictures, PDFs and Visio files omitted',
    unresolvedImports: UNRESOLVED_IMPORTS,
    files: Object.fromEntries(files.sort().map((file) => [file, sha256(join(CORPUS_DIR, file))])),
  };
  writeFileSync(PROVENANCE_PATH, `${JSON.stringify(provenance, null, 2)}\n`);
  console.log(`vendored ${files.length} files at ${PINNED_COMMIT}`);
}

/** Problems with the vendored corpus: missing, altered, extra or unrecorded files. Empty when intact. */
export function verifyCorpus(root = CORPUS_DIR) {
  if (!existsSync(join(root, 'PROVENANCE.json'))) return ['corpus PROVENANCE.json is missing'];
  const provenance = JSON.parse(readFileSync(join(root, 'PROVENANCE.json'), 'utf8'));
  const problems = [];
  if (provenance.commit !== PINNED_COMMIT) problems.push(`provenance commit ${provenance.commit} is not the pinned ${PINNED_COMMIT}`);
  for (const [file, digest] of Object.entries(provenance.files)) {
    const path = join(root, file);
    if (!existsSync(path)) problems.push(`missing ${file}`);
    else if (sha256(path) !== digest) problems.push(`altered ${file}`);
  }
  const recorded = new Set(Object.keys(provenance.files));
  for (const file of referenceModels(root)) if (!recorded.has(file)) problems.push(`unrecorded ${file}`);
  if (referenceModels(root).length === 0) problems.push('no reference models');
  return problems;
}

if (isMain(import.meta)) {
  const from = process.argv.indexOf('--from');
  if (from > 0) vendor(process.argv[from + 1]);
  else if (process.argv.includes('--verify')) {
    const problems = verifyCorpus();
    for (const problem of problems) console.error(`miwg corpus: ${problem}`);
    process.exitCode = problems.length === 0 ? 0 : 1;
    if (problems.length === 0) console.log('miwg corpus: verified');
  } else {
    console.error('usage: vendor-corpus.mjs --from <checkout> | --verify');
    process.exitCode = 2;
  }
}
