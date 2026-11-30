// Corpus provenance: the record written at vendoring time and the verification every load runs. A missing, incomplete,
// extended or altered corpus throws; it is never skipped.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CORPUS_DIR, corpusFiles, PINNED_COMMIT, PROVENANCE_FILE, ROOT_FILES, SOURCE_URL, sha256File, sha256Text, walk } from './pin.js';

export interface TckProvenance {
  readonly format: 'rice-flow-dmn-tck-provenance';
  readonly formatVersion: 1;
  readonly source: string;
  readonly commit: string;
  readonly commitDateAndSubject: string;
  readonly retrieval: string;
  readonly selection: string;
  readonly license: { readonly repositoryFile: string; readonly testCaseStatement: string; readonly handling: string };
  readonly fileCount: number;
  readonly files: Readonly<Record<string, string>>;
}

export interface CorpusPin {
  readonly commit: string;
  readonly fileCount: number;
  /** sha256 over the JSON of the per-file digest map. */
  readonly filesDigest: string;
}

/** The content pin of the vendored corpus, recorded in source so the provenance file alone cannot redefine it. */
export const RECORDED_CORPUS: CorpusPin = Object.freeze({
  commit: PINNED_COMMIT,
  fileCount: 420,
  filesDigest: 'a9bb40644a44bd1ae118d1932c126a447236595f4e663ee562d3987dc70e8770',
});

export function buildProvenance(dir: string, commitDateAndSubject: string): TckProvenance {
  const files = corpusFiles(dir);
  return {
    format: 'rice-flow-dmn-tck-provenance',
    formatVersion: 1,
    source: SOURCE_URL,
    commit: PINNED_COMMIT,
    commitDateAndSubject,
    retrieval: `git init; git fetch --depth 1 origin ${PINNED_COMMIT}; git checkout FETCH_HEAD (empty temporary directory)`,
    selection: `TestCases/{compliance-level-2,compliance-level-3,non-compliant}: *.dmn models and *-test-NN.xml test files; TestResults/*/*/tck_results.{csv,properties}; ${ROOT_FILES.join(', ')}. Pictures, PDFs, spreadsheets and runner sources are omitted.`,
    license: {
      repositoryFile: 'LICENSE-ASL-2.0.txt (Apache License 2.0), the only license file in the repository',
      testCaseStatement: 'README.md "Availability": test cases are accessible under a Creative Commons Share-Alike-With-Attribution license (no version stated).',
      handling:
        'Vendored under the repository Apache-2.0 file with attribution (ADR 0001 owner default); the working group is asked to confirm the README statement. Test fixture only, never part of a runtime, package tarball or product artifact.',
    },
    fileCount: files.length,
    files: Object.fromEntries(files.map((file) => [file, sha256File(join(dir, file))])),
  };
}

export const filesDigestOf = (files: Readonly<Record<string, string>>): string => sha256Text(JSON.stringify(files));

/** Recomputes every digest of the corpus in `dir`; throws on any difference from its provenance or the recorded pin. */
export function verifyCorpus(dir: string = CORPUS_DIR, recorded: CorpusPin = RECORDED_CORPUS): CorpusPin {
  const provenancePath = join(dir, PROVENANCE_FILE);
  if (!existsSync(provenancePath)) throw new Error(`DMN TCK corpus provenance missing at ${provenancePath}; the corpus is required, never skipped`);
  const provenance = JSON.parse(readFileSync(provenancePath, 'utf8')) as TckProvenance;
  if (provenance.commit !== PINNED_COMMIT) throw new Error(`DMN TCK provenance commit ${provenance.commit} differs from the pinned ${PINNED_COMMIT}`);
  const problems: string[] = [];
  const present = new Set(walk(dir).filter((file) => file !== PROVENANCE_FILE));
  for (const [file, digest] of Object.entries(provenance.files)) {
    if (!present.has(file)) problems.push(`missing ${file}`);
    else if (sha256File(join(dir, file)) !== digest) problems.push(`altered ${file}`);
    present.delete(file);
  }
  for (const file of present) problems.push(`unrecorded ${file}`);
  if (Object.keys(provenance.files).length !== provenance.fileCount) problems.push('fileCount mismatch');
  const pin: CorpusPin = { commit: provenance.commit, fileCount: provenance.fileCount, filesDigest: filesDigestOf(provenance.files) };
  if (pin.fileCount !== recorded.fileCount) problems.push(`fileCount ${pin.fileCount}, recorded ${recorded.fileCount}`);
  if (pin.filesDigest !== recorded.filesDigest) problems.push(`filesDigest ${pin.filesDigest}, recorded ${recorded.filesDigest}`);
  if (problems.length > 0) throw new Error(`DMN TCK corpus verification failed: ${problems.slice(0, 20).join(', ')}`);
  return pin;
}
