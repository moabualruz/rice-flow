// clean-tree: refuse a working tree with uncommitted changes. The pre-push hook runs the gate on the working tree, so an
// uncommitted edit could make the gate pass on code that is never pushed. Staged, unstaged, deleted, renamed and
// untracked paths all count; ignored paths (.gitignore) do not.
//
//   node scripts/clean-tree.mjs [--cwd <dir>]
//
// Exit 0 when clean, 1 when dirty (each path listed), 2 when git cannot report the status.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

/** Parses `git status --porcelain=v1 -z` output into `{ status, path }` entries. */
export function parsePorcelain(output) {
  const fields = output.split('\0');
  const entries = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (field.length < 4) continue;
    const status = field.slice(0, 2);
    entries.push({ status, path: field.slice(3) });
    // A rename or copy is followed by its original path as a separate field.
    if (status[0] === 'R' || status[0] === 'C') index += 1;
  }
  return entries;
}

/** Lists the uncommitted paths of the work tree at `cwd`; throws when git fails. */
export function dirtyPaths(cwd, { spawn = spawnSync } = {}) {
  const result = spawn('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd, encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error(`git status failed (${result.error?.code ?? result.status})`);
  return parsePorcelain(result.stdout);
}

export function report(entries) {
  return [
    `pre-push: the working tree has ${entries.length} uncommitted change(s); the gate would test code that is not being pushed.`,
    ...entries.slice(0, 50).map(({ status, path }) => `  ${status} ${path}`),
    ...(entries.length > 50 ? [`  ... and ${entries.length - 50} more`] : []),
    'Commit, stash or remove them, then push again.',
  ].join('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { cwd: { type: 'string' } } });
  let entries;
  try {
    entries = dirtyPaths(values.cwd ?? process.cwd());
  } catch (error) {
    console.error(`pre-push: cannot check the working tree: ${error.message}`);
    process.exit(2);
  }
  if (entries.length) {
    console.error(report(entries));
    process.exitCode = 1;
  }
}
