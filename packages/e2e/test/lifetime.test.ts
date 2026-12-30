import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

async function until(done: () => boolean, message: string) {
  const end = Date.now() + 5000;
  while (!done()) {
    assert.ok(Date.now() < end, message);
    await sleep(20);
  }
}

test('SIGKILL reclaims only the interrupted stack and preserves --keep', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'flow-owner-'));
  const stopAll: (() => Promise<void>)[] = [];
  t.after(async () => {
    try {
      await Promise.all(stopAll.map((stop) => stop()));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  writeFileSync(
    join(dir, 'docker'),
    `#!${process.execPath}
const fs = require('node:fs');
process.chdir(process.env.TMPDIR);
const [flag, context, ...args] = process.argv.slice(2);
if (flag !== '--context' || context !== 'fixture') process.exit(1);
const [op, sub] = args;
const label = args[args.indexOf('--label')+1];
const file = (id) => 'resource-' + id;
if (op === 'run' || sub === 'create') {
  fs.writeFileSync('helper-' + process.env.STACK, String(process.ppid));
  const role = op === 'run' ? args[args.indexOf('--name')+1].split('-').pop() : 'net';
  const create = () => fs.writeFileSync(file(process.env.STACK + '-' + role), label);
  if (process.env.STACK === 'starting' && role === 'opensearch') {
    fs.writeFileSync('ready-starting', '');
    setTimeout(create, 300);
  } else create();
} else if (op === 'port') {
  fs.writeFileSync('ready-' + process.env.STACK, '');
  setTimeout(() => process.exit(1), 20000);
} else if (op === 'ps' || sub === 'ls') {
  for (const f of fs.readdirSync('.')) {
    if (f.startsWith('resource-') && f.endsWith('-net') === (op === 'network') && args.includes('label=' + fs.readFileSync(f, 'utf8'))) console.log(f.slice(9));
  }
} else if (op === 'rm' || sub === 'rm') {
  for (const id of args.slice(op === 'rm' ? 3 : 2)) fs.unlinkSync(file(id));
} else process.exit(1);
`,
    { mode: 0o700 },
  );
  const resources = (name: string) => readdirSync(dir).filter((f) => f.startsWith(`resource-${name}-`));
  async function launch(name: string, ...args: string[]) {
    const child = spawn(process.execPath, ['--import', 'tsx', join(import.meta.dirname, '../src/cli.ts'), '--only', 'temporal.cli', '--report', dir, ...args], {
      detached: true,
      stdio: ['ignore', 'ignore', 'inherit'],
      env: { PATH: dir, TMPDIR: dir, STACK: name, RICE_FLOW_E2E_DOCKER_CONTEXT: 'fixture', TSX_DISABLE_CACHE: '1' },
    });
    const exit = once(child, 'exit');
    const stop = async () => {
      if (child.pid && child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGKILL');
      await exit;
      const helper = join(dir, `helper-${name}`);
      if (existsSync(helper)) {
        const pid = Number(readFileSync(helper, 'utf8'));
        await until(() => {
          try {
            process.kill(pid, 0);
            return false;
          } catch (error) {
            return (error as NodeJS.ErrnoException).code === 'ESRCH';
          }
        }, 'stack helper survived owner');
      }
    };
    stopAll.push(stop);
    await until(() => existsSync(join(dir, `ready-${name}`)), `stack ${name} never started`);
    if (name !== 'starting') assert.equal(resources(name).length, 4);
    return stop;
  }
  await launch('live');
  const keep = await launch('kept', '--keep');
  await keep();
  const kill = await launch('interrupted');
  await kill();
  const duringCreate = await launch('starting');
  await duringCreate();
  await launch('next');
  assert.deepEqual(resources('starting'), []);
  await until(() => resources('interrupted').length === 0, 'interrupted containers and network survived owner group SIGKILL');
  for (const name of ['kept', 'live', 'next']) assert.equal(resources(name).length, 4);
});
