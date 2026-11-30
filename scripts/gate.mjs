// The merge gate: dash check, build (model generation, then each package), typecheck, Biome, the private-endpoint guard,
// every package test suite and the Temporal dev server suite. Each step runs in order and the first failure stops the gate with its exit status.
//
//   npm run gate
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const steps = [
  ['bash', ['scripts/check-no-dashes.sh', '--tree']],
  ['npm', ['run', 'build']],
  ['npm', ['run', 'typecheck']],
  ['npm', ['exec', '--', 'biome', 'check']],
  ['npm', ['run', 'check:private-endpoints']],
  ['npm', ['run', 'test']],
  ['npm', ['run', 'test:temporal']],
];

export function runGate(list, { cwd = root, env = process.env, spawn = spawnSync } = {}) {
  for (const [command, args] of list) {
    console.log(`gate: ${command} ${args.join(' ')}`);
    const npmEntry = command === 'npm' && /\.[cm]?js$/i.test(env.npm_execpath ?? '') ? env.npm_execpath : null;
    const executable = command === 'node' || npmEntry ? process.execPath : command;
    const result = spawn(executable, npmEntry ? [npmEntry, ...args] : args, { cwd, env, stdio: 'inherit' });
    if (result.error) {
      console.error(`gate: could not start ${command}: ${result.error.code ?? 'spawn-error'}`);
      return 1;
    }
    if (result.status !== 0) {
      console.error(`gate: ${command} failed (${result.signal ?? result.status ?? 'unknown'})`);
      return result.status ?? 1;
    }
  }
  console.log('gate: passed');
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = runGate(steps);
