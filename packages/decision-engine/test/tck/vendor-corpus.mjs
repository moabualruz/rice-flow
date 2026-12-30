// Vendors and verifies the pinned official DMN TCK corpus used by the PR17 conformance harness.
//
//   node packages/decision-engine/test/tck/vendor-corpus.mjs --from <checkout>   copy + write PROVENANCE.json
//   node packages/decision-engine/test/tck/vendor-corpus.mjs --verify            recompute digests, fail on drift
//
// The checkout must be a git working tree of https://github.com/dmn-tck/tck.git at PINNED_COMMIT,
// obtained with `git fetch --depth 1 origin <commit>` into an empty temporary directory. Only the
// compliance-level-2 and compliance-level-3 models (*.dmn) and test files (*-test-*.xml) are kept,
// plus the repository LICENSE-ASL-2.0.txt and README.md (attribution and the stated
// Creative Commons share-alike intent for test cases). Pictures, PDFs and spreadsheets are omitted.
// The corpus is a test fixture: it is never shipped in a runtime or product artifact.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../../../../scripts/is-main.mjs';

export const PINNED_COMMIT = '0456e1a2fa5b9c2382cc7380cc6b95f0031e4793';
export const SOURCE_URL = 'https://github.com/dmn-tck/tck.git';
const here = dirname(fileURLToPath(import.meta.url));
export const CORPUS_DIR = join(here, 'corpus');
export const PROVENANCE_PATH = join(CORPUS_DIR, 'PROVENANCE.json');
const LEVELS = ['compliance-level-2', 'compliance-level-3'];
const ATTRIBUTION_FILES = ['LICENSE-ASL-2.0.txt', 'README.md'];

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const keep = (name) => name.endsWith('.dmn') || /-test-\d+\.xml$/.test(name);

function walk(root, base = root) {
  const out = [];
  for (const entry of readdirSync(root).sort()) {
    const path = join(root, entry);
    if (statSync(path).isDirectory()) out.push(...walk(path, base));
    else out.push(relative(base, path));
  }
  return out;
}

function corpusFiles(root) {
  const files = [];
  for (const level of LEVELS) {
    for (const file of walk(join(root, 'TestCases', level), root)) if (keep(file.split('/').pop())) files.push(file);
  }
  return files.sort();
}

function vendor(checkout) {
  const head = execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (head !== PINNED_COMMIT) throw new Error(`Checkout is at ${head}, expected pinned ${PINNED_COMMIT}`);
  const committed = execFileSync('git', ['-C', checkout, 'log', '-1', '--format=%cI %s'], { encoding: 'utf8' }).trim();
  const files = corpusFiles(checkout);
  mkdirSync(CORPUS_DIR, { recursive: true });
  for (const file of [...files, ...ATTRIBUTION_FILES]) {
    mkdirSync(dirname(join(CORPUS_DIR, file)), { recursive: true });
    cpSync(join(checkout, file), join(CORPUS_DIR, file));
  }
  const omitted = {};
  for (const level of LEVELS) {
    for (const file of walk(join(checkout, 'TestCases', level), checkout)) {
      if (keep(file.split('/').pop())) continue;
      const ext = file.includes('.') ? file.slice(file.lastIndexOf('.')) : '(none)';
      omitted[ext] = (omitted[ext] ?? 0) + 1;
    }
  }
  const provenance = {
    format: 'rice-flow-tck-provenance',
    formatVersion: 1,
    source: SOURCE_URL,
    commit: PINNED_COMMIT,
    commitDateAndSubject: committed,
    retrieval: `git init; git fetch --depth 1 origin ${PINNED_COMMIT}; git checkout FETCH_HEAD (empty temporary directory)`,
    selection: 'TestCases/compliance-level-2 and TestCases/compliance-level-3: *.dmn models and *-test-NN.xml test files only, plus root LICENSE-ASL-2.0.txt and README.md',
    omittedFileKinds: omitted,
    license: {
      repositoryFile: 'LICENSE-ASL-2.0.txt (Apache License 2.0)',
      testCaseStatement: 'README.md "Availability": test cases are accessible under a Creative Commons Share-Alike-With-Attribution license (no version stated).',
      handling:
        'Test fixture only, kept with attribution and this provenance record; never part of a runtime, package tarball or product artifact. The CC version ambiguity is an owner/legal review item.',
    },
    attributionFiles: Object.fromEntries(ATTRIBUTION_FILES.map((file) => [file, sha256(join(CORPUS_DIR, file))])),
    fileCount: files.length,
    files: Object.fromEntries(files.map((file) => [file, sha256(join(CORPUS_DIR, file))])),
  };
  writeFileSync(PROVENANCE_PATH, `${JSON.stringify(provenance, null, 2)}\n`);
  return provenance;
}

/** Recomputes every digest; throws when the corpus is missing, incomplete, extended or altered. */
export function verifyCorpus() {
  if (!existsSync(PROVENANCE_PATH)) throw new Error(`TCK corpus provenance missing at ${PROVENANCE_PATH}; the corpus is required, never skipped`);
  const provenance = JSON.parse(readFileSync(PROVENANCE_PATH, 'utf8'));
  if (provenance.commit !== PINNED_COMMIT) throw new Error(`Provenance commit ${provenance.commit} differs from pinned ${PINNED_COMMIT}`);
  const problems = [];
  const present = new Set(corpusFiles(CORPUS_DIR));
  for (const [file, digest] of Object.entries(provenance.files)) {
    if (!present.has(file)) problems.push(`missing ${file}`);
    else if (sha256(join(CORPUS_DIR, file)) !== digest) problems.push(`digest ${file}`);
    present.delete(file);
  }
  for (const file of present) problems.push(`unrecorded ${file}`);
  for (const [file, digest] of Object.entries(provenance.attributionFiles)) {
    if (!existsSync(join(CORPUS_DIR, file)) || sha256(join(CORPUS_DIR, file)) !== digest) problems.push(`attribution ${file}`);
  }
  if (Object.keys(provenance.files).length !== provenance.fileCount) problems.push('fileCount mismatch');
  if (problems.length > 0) throw new Error(`TCK corpus verification failed: ${problems.slice(0, 20).join(', ')}`);
  const aggregate = createHash('sha256').update(JSON.stringify(provenance.files)).digest('hex');
  return { commit: provenance.commit, fileCount: provenance.fileCount, filesDigest: aggregate, provenanceSha256: sha256(PROVENANCE_PATH) };
}

if (isMain(import.meta)) {
  const args = process.argv.slice(2);
  if (args[0] === '--from' && args[1]) {
    const provenance = vendor(args[1]);
    console.log(JSON.stringify({ vendored: provenance.fileCount, commit: provenance.commit, omittedFileKinds: provenance.omittedFileKinds }));
  } else if (args[0] === '--verify') {
    console.log(JSON.stringify(verifyCorpus()));
  } else {
    console.error('usage: vendor-corpus.mjs --from <checkout> | --verify');
    process.exit(2);
  }
}
