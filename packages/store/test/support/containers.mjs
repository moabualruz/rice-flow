// Disposable containers for the backend contract runs. Each run starts uniquely named containers and removes them when
// the process ends. The harness fails closed: without a reachable Docker engine the tests fail, they never skip.
//
// - `RICE_FLOW_DOCKER_CONTEXT` picks the Docker context (default: `desktop-linux` when it exists).
// - `RICE_FLOW_DOCKER_SSH` runs Docker on another host over ssh (for example a build host), and
//   `RICE_FLOW_DOCKER_BIND` is the address published ports bind to there and the tests connect to (default loopback).
//   Addresses come only from the environment, never from the tree.
// - `RICE_FLOW_TEST_PG_URL` and `RICE_FLOW_TEST_OPENSEARCH_URL` point the runs at existing servers instead.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const started = new Set();
const SSH = process.env.RICE_FLOW_DOCKER_SSH;
const BIND = process.env.RICE_FLOW_DOCKER_BIND ?? '127.0.0.1';

/** Single-quote one argument for the remote shell (POSIX and fish agree on single quotes without backslashes). */
function quote(arg) {
  if (/[\\']/.test(arg)) throw new Error(`argument cannot be passed to the remote shell: ${arg}`);
  return `'${arg}'`;
}

function exec(args, options = {}) {
  const opts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, ...options };
  if (SSH) return execFileSync('ssh', ['-o', 'BatchMode=yes', SSH, ['docker', ...args].map(quote).join(' ')], opts).trim();
  return execFileSync('docker', args, opts).trim();
}

function contextArgs() {
  if (process.env.RICE_FLOW_DOCKER_CONTEXT) return ['--context', process.env.RICE_FLOW_DOCKER_CONTEXT];
  try {
    return exec(['context', 'ls', '--format', '{{.Name}}']).split('\n').includes('desktop-linux') ? ['--context', 'desktop-linux'] : [];
  } catch {
    return [];
  }
}

const CONTEXT = contextArgs();

export function docker(args, options = {}) {
  return exec([...CONTEXT, ...args], options);
}

function removeAll() {
  for (const name of started) {
    try {
      docker(['rm', '-f', '-v', name]);
    } catch {
      // already gone
    }
  }
  started.clear();
}
process.on('exit', removeAll);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(130));

export function uniqueName(prefix) {
  return `${prefix}-${process.pid}-${randomBytes(4).toString('hex')}`;
}

/** Build an image from a directory once per content hash; returns its tag. */
export function buildImage(name, dir) {
  const hash = createHash('sha256');
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else hash.update(entry.name).update(readFileSync(p));
    }
  };
  walk(dir);
  const tag = `${name}:${hash.digest('hex').slice(0, 12)}`;
  try {
    docker(['image', 'inspect', tag]);
  } catch {
    if (!SSH) {
      docker(['build', '-q', '-t', tag, dir], { stdio: ['ignore', 'pipe', 'inherit'] });
    } else {
      // A remote engine gets the context as a tar stream: plain ustar, so no pax headers or macOS metadata (extended
      // attributes such as com.apple.provenance) can reach the Dockerfile parser.
      docker(['build', '-q', '-t', tag, '-'], { input: buildContext(dir), stdio: ['pipe', 'pipe', 'inherit'] });
    }
  }
  return tag;
}

/** Run a container publishing `port` on a random loopback port; returns the host port and a stop function. */
export function run(image, port, { env = {}, prefix = 'rice-flow-store-test', args = [] } = {}) {
  const name = uniqueName(prefix);
  const envArgs = Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
  docker(['run', '-d', '--rm', '--name', name, '-p', `${BIND}::${port}`, ...envArgs, image, ...args]);
  started.add(name);
  const mapping = docker(['port', name, `${port}/tcp`]).split('\n')[0];
  const hostPort = Number(mapping.slice(mapping.lastIndexOf(':') + 1));
  return {
    name,
    hostPort,
    stop() {
      started.delete(name);
      try {
        docker(['rm', '-f', '-v', name]);
      } catch {
        // already gone
      }
    },
  };
}

export async function waitFor(check, { timeoutMs = 120_000, intervalMs = 500, what = 'service' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (error) {
      last = error;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`${what} did not become ready in ${timeoutMs} ms${last ? `: ${last.message}` : ''}`);
}

const POSTGRES_DIR = fileURLToPath(new URL('../../postgres', import.meta.url));

/** A PostgreSQL server with the store's extensions: the store image by default, or `image` (for example ParadeDB). */
export async function startPostgres({ image } = {}) {
  if (process.env.RICE_FLOW_TEST_PG_URL && !image) return { url: process.env.RICE_FLOW_TEST_PG_URL, stop() {} };
  const password = randomBytes(12).toString('hex');
  const tag = image ?? buildImage('rice-flow-store-postgres', POSTGRES_DIR);
  const container = run(tag, 5432, { env: { POSTGRES_PASSWORD: password }, prefix: 'rice-flow-store-pg' });
  const url = `postgres://postgres:${password}@${BIND}:${container.hostPort}/postgres`;
  await waitFor(
    async () => {
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        await client.query('SELECT 1');
        return true;
      } finally {
        await client.end();
      }
    },
    { what: `PostgreSQL ${tag}` },
  );
  return { url, stop: () => container.stop() };
}

export const OPENSEARCH_IMAGE = 'opensearchproject/opensearch:2.19.8';

/** A single-node OpenSearch with the security plugin off (loopback only, disposable). */
export async function startOpenSearch() {
  if (process.env.RICE_FLOW_TEST_OPENSEARCH_URL) return { url: process.env.RICE_FLOW_TEST_OPENSEARCH_URL, stop() {} };
  const container = run(OPENSEARCH_IMAGE, 9200, {
    prefix: 'rice-flow-store-os',
    env: {
      'discovery.type': 'single-node',
      DISABLE_SECURITY_PLUGIN: 'true',
      DISABLE_INSTALL_DEMO_CONFIG: 'true',
      OPENSEARCH_JAVA_OPTS: '-Xms512m -Xmx512m',
    },
  });
  const url = `http://${BIND}:${container.hostPort}`;
  await waitFor(
    async () => {
      const r = await fetch(`${url}/_cluster/health?wait_for_status=yellow&timeout=1s`);
      return r.ok;
    },
    { what: `OpenSearch ${OPENSEARCH_IMAGE}`, timeoutMs: 180_000, intervalMs: 1000 },
  );
  return { url, stop: () => container.stop() };
}

/** A plain ustar archive of a directory (bsdtar flags first, GNU tar otherwise). */
function buildContext(dir) {
  const opts = { env: { ...process.env, COPYFILE_DISABLE: '1' }, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] };
  try {
    return execFileSync('tar', ['--format', 'ustar', '--no-xattrs', '--no-mac-metadata', '-C', dir, '-cf', '-', '.'], opts);
  } catch {
    return execFileSync('tar', ['--format', 'ustar', '-C', dir, '-cf', '-', '.'], opts);
  }
}
