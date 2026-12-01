// Upstream fork maintenance for the feelin and lezer-feel forks (upstream.json pins each upstream commit).
//
//   node tools/upstream.mjs import <name> <clone>             copy the pinned upstream files into the fork (baseline)
//   node tools/upstream.mjs sync <name> <old-clone> <new-clone> three-way merge upstream changes into the fork
//
// <clone> is a git checkout of the upstream repository. `import` requires it at the pinned commit. `sync` requires
// <old-clone> at the pinned commit and <new-clone> at the target commit; for each fork file it runs
// `git merge-file <fork file> <old upstream> <new upstream>`, leaving conflict markers where both sides changed, then
// records the new commit in upstream.json. Both commands apply the same import transform to upstream text: em and en
// dashes become ASCII hyphens (this repository's dash rule), so the three-way base matches the committed baseline.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pinsPath = join(root, 'upstream.json');
const pins = JSON.parse(readFileSync(pinsPath, 'utf8'));

// The two dash code points are built from numbers so this file passes the dash rule itself.
const DASHES = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`, 'g');
export const transform = (text) => text.replace(DASHES, '-');

const head = (clone) => execFileSync('git', ['-C', clone, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const upstreamText = (clone, pin, file) => transform(readFileSync(join(clone, pin.from, file), 'utf8'));

function pinFor(name) {
  const pin = pins[name];
  if (!pin) throw new Error(`unknown upstream ${name}; known: ${Object.keys(pins).join(', ')}`);
  return pin;
}

function importBaseline(name, clone) {
  const pin = pinFor(name);
  if (head(clone) !== pin.commit) throw new Error(`${clone} is at ${head(clone)}, expected the pinned ${pin.commit}`);
  mkdirSync(join(root, pin.into), { recursive: true });
  for (const file of pin.files) writeFileSync(join(root, pin.into, file), upstreamText(clone, pin, file));
  writeFileSync(join(root, pin.into, 'LICENSE'), readFileSync(join(clone, 'LICENSE'), 'utf8'));
  console.log(`imported ${pin.files.length} files of ${name} at ${pin.commit}`);
}

function sync(name, oldClone, newClone) {
  const pin = pinFor(name);
  if (head(oldClone) !== pin.commit) throw new Error(`${oldClone} is at ${head(oldClone)}, expected the pinned ${pin.commit}`);
  const target = head(newClone);
  const scratch = mkdtempSync(join(tmpdir(), 'feel-sync-'));
  const conflicts = [];
  try {
    for (const file of pin.files) {
      const base = join(scratch, `${file}.base`);
      const theirs = join(scratch, `${file}.theirs`);
      writeFileSync(base, upstreamText(oldClone, pin, file));
      writeFileSync(theirs, upstreamText(newClone, pin, file));
      try {
        execFileSync('git', ['merge-file', '-L', 'fork', '-L', pin.commit.slice(0, 12), '-L', target.slice(0, 12), join(root, pin.into, file), base, theirs]);
      } catch (error) {
        if (typeof error.status === 'number' && error.status > 0) conflicts.push(file);
        else throw error;
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  writeFileSync(join(root, pin.into, 'LICENSE'), readFileSync(join(newClone, 'LICENSE'), 'utf8'));
  pins[name] = { ...pin, commit: target, tag: execFileSync('git', ['-C', newClone, 'describe', '--tags', '--always'], { encoding: 'utf8' }).trim() };
  writeFileSync(pinsPath, `${JSON.stringify(pins, null, 2)}\n`);
  console.log(conflicts.length ? `merged with conflicts in: ${conflicts.join(', ')}` : 'merged cleanly');
  console.log('New upstream files are not added automatically: compare the upstream file list and extend upstream.json.');
  process.exitCode = conflicts.length ? 1 : 0;
}

const [command, name, a, b] = process.argv.slice(2);
if (command === 'import' && name && a) importBaseline(name, a);
else if (command === 'sync' && name && a && b) sync(name, a, b);
else {
  console.error('usage: upstream.mjs import <name> <clone> | sync <name> <old-clone> <new-clone>');
  process.exitCode = 2;
}
