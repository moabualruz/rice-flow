// The pinned DMN TCK revision and the selection vendored from it. The corpus is a test fixture: it is never part of a
// published package or a runtime closure. ADR 0001 section 12 and the owner default (vendor under the repository's
// Apache-2.0 file with attribution) govern it.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PINNED_COMMIT = '22f109c37cb55d5ac9bc84feaa1bb51b156f76ba';
export const SOURCE_URL = 'https://github.com/dmn-tck/tck.git';
/** The directory holding the vendored corpus; `src/` and `dist/` are both one level below the package root. */
export const CORPUS_DIR = fileURLToPath(new URL('../corpus/', import.meta.url));
export const PROVENANCE_FILE = 'PROVENANCE.json';

/** Gated levels (G1) and the reported, ungated folder. */
export const GATED_LEVELS = Object.freeze(['compliance-level-2', 'compliance-level-3'] as const);
export const REPORTED_LEVELS = Object.freeze(['non-compliant'] as const);
export const ALL_LEVELS = Object.freeze([...GATED_LEVELS, ...REPORTED_LEVELS]);
export type TckLevel = (typeof ALL_LEVELS)[number];

/** Root files kept for attribution, the published scoreboard and the schemas the corpus is written against. */
export const ROOT_FILES = Object.freeze([
  'LICENSE-ASL-2.0.txt',
  'README.md',
  'docs/index.html',
  'TestCases/testCases.xsd',
  'TestCases/DMN15.xsd',
  'TestCases/DMNDI15.xsd',
  'TestCases/DC.xsd',
  'TestCases/DI.xsd',
]);

export const sha256File = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');
export const sha256Text = (text: string): string => createHash('sha256').update(text).digest('hex');

export function walk(root: string, base: string = root): string[] {
  const out: string[] = [];
  if (!existsSync(root)) return out;
  for (const entry of readdirSync(root).sort()) {
    const path = join(root, entry);
    if (statSync(path).isDirectory()) out.push(...walk(path, base));
    else out.push(relative(base, path).split('\\').join('/'));
  }
  return out;
}

/** Which files of a TCK checkout (or of the vendored copy) belong to the corpus. */
export function isCorpusFile(path: string): boolean {
  if (ROOT_FILES.includes(path)) return true;
  const level = ALL_LEVELS.find((l) => path.startsWith(`TestCases/${l}/`));
  if (level !== undefined) {
    const name = path.slice(path.lastIndexOf('/') + 1);
    return name.endsWith('.dmn') || /-test-\d+\.xml$/.test(name);
  }
  // Every published vendor result: the TCK CSV format and its product properties.
  return /^TestResults\/[^/]+\/[^/]+\/tck_results\.(csv|properties)$/.test(path);
}

export function corpusFiles(root: string): string[] {
  return walk(root)
    .filter((file) => file !== PROVENANCE_FILE && isCorpusFile(file))
    .sort();
}
