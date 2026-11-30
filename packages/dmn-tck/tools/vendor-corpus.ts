// Vendors and verifies the pinned DMN TCK corpus.
//
//   npm run vendor -w @moabualruz/rice-flow-dmn-tck -- --from <checkout>   copy the selection, write PROVENANCE.json
//   npm run vendor -w @moabualruz/rice-flow-dmn-tck -- --verify            recompute every digest, fail on drift
//
// The checkout must be a git working tree of https://github.com/dmn-tck/tck.git at PINNED_COMMIT, made with
// `git init; git fetch --depth 1 origin <commit>; git checkout FETCH_HEAD` in an empty temporary directory.
// After vendoring, record the printed fileCount and filesDigest in RECORDED_CORPUS (src/provenance.ts).
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CORPUS_DIR, corpusFiles, PINNED_COMMIT, PROVENANCE_FILE } from '../src/pin.js';
import { buildProvenance, filesDigestOf, verifyCorpus } from '../src/provenance.js';

function vendor(checkout: string): void {
  const head = execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (head !== PINNED_COMMIT) throw new Error(`checkout is at ${head}, expected the pinned ${PINNED_COMMIT}`);
  const committed = execFileSync('git', ['-C', checkout, 'log', '-1', '--format=%cI %s'], { encoding: 'utf8' }).trim();
  rmSync(CORPUS_DIR, { recursive: true, force: true });
  for (const file of corpusFiles(checkout)) {
    mkdirSync(dirname(join(CORPUS_DIR, file)), { recursive: true });
    cpSync(join(checkout, file), join(CORPUS_DIR, file));
  }
  const provenance = buildProvenance(CORPUS_DIR, committed);
  writeFileSync(join(CORPUS_DIR, PROVENANCE_FILE), `${JSON.stringify(provenance, null, 2)}\n`);
  console.log(JSON.stringify({ commit: provenance.commit, fileCount: provenance.fileCount, filesDigest: filesDigestOf(provenance.files) }));
}

const [flag, value] = process.argv.slice(2);
if (flag === '--from' && value) vendor(value);
else if (flag === '--verify') console.log(JSON.stringify(verifyCorpus()));
else {
  console.error('usage: vendor-corpus.ts --from <checkout> | --verify');
  process.exit(2);
}
