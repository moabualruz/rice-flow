// check-private-endpoints.mjs: fail when a private endpoint (a tailnet or overlay address, a homelab hostname, a vault path, an owner home
// path) is tracked or would ship. The rules are scripts/forbidden-private-patterns.txt. It scans (1) every tracked text file, (2) the
// members of every tracked archive, recursively, and (3) the members of the tarball `npm pack` makes for each publishable package, because
// a pattern search of the tree never sees inside a binary archive and a packed manifest can differ from the tracked one.
//
//   node scripts/check-private-endpoints.mjs [--root <git work tree>] [--rules <file>] [--no-pack]
//
// Exit 0 clean, 1 a private endpoint was found, 2 the scan could not run (a failed pack or an unreadable archive is never read as clean).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractJson, globToRegExp, packEntries } from './pack-lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ARCHIVE = /\.(?:tgz|tar\.gz|tar|zip)$/i;
const CIDR = /(?<![0-9.])([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\/([0-9]|[12][0-9]|3[0-2])(?![0-9/])/g;

// A network prefix is not an endpoint, a host is: only an address with no host bits under a prefix of /30 or shorter is blanked, so a /31, a /32 or
// an address with host bits under any prefix (an ACL or firewall entry for one machine) still reaches the rules.
function networkPrefixOnly(match, a, b, c, d, bits) {
  const octets = [a, b, c, d].map(Number);
  const length = Number(bits);
  if (octets.some((octet) => octet > 255) || length > 30) return match;
  const address = octets.reduce((total, octet) => total * 256 + octet, 0);
  return address % 2 ** (32 - length) === 0 ? ' ' : match;
}
const MAX_DEPTH = 3;

export function loadRules(text) {
  const rules = [];
  const exempt = [];
  for (const raw of text.split('\n')) {
    if (!raw || raw.startsWith('#')) continue;
    const [label, value, reason] = raw.split('\t');
    if (!value) throw new Error(`check-private-endpoints: malformed rule line: ${raw}`);
    if (label === 'exempt') {
      if (!reason) throw new Error(`check-private-endpoints: exempt ${value} needs a reason`);
      exempt.push(globToRegExp(value));
    } else rules.push({ label, re: new RegExp(value, 'i') });
  }
  if (rules.length === 0) throw new Error('check-private-endpoints: the rule file holds no rules');
  return { rules, exempt };
}

export function scanText(text, rules) {
  const found = [];
  text.split('\n').forEach((line, index) => {
    const bare = line.replace(CIDR, networkPrefixOnly);
    for (const { label, re } of rules) if (re.test(bare)) found.push({ label, line: index + 1, text: bare.trim().slice(0, 140) });
  });
  return found;
}

const isBinary = (buffer) => buffer.subarray(0, 8000).includes(0);

function sh(command, args, options = {}) {
  const r = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...options });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function listFiles(directory) {
  return readdirSync(directory, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath ?? entry.path, entry.name));
}

// scanFile reports into `hits`; an archive is extracted into a scratch directory and its members are scanned the same way.
function scanFile(path, shown, rules, hits, problems, scratch, depth = 0) {
  const buffer = readFileSync(path);
  if (ARCHIVE.test(path)) {
    if (depth >= MAX_DEPTH) {
      problems.push(`${shown}: archives nest deeper than ${MAX_DEPTH} levels`);
      return;
    }
    const target = mkdtempSync(join(scratch, 'member-'));
    const r = /\.zip$/i.test(path) ? sh('unzip', ['-q', path, '-d', target]) : sh('tar', ['-xf', path, '-C', target]);
    if (r.status !== 0) {
      problems.push(`${shown}: could not read the archive: ${r.stderr.trim().slice(0, 200)}`);
      return;
    }
    for (const member of listFiles(target)) scanFile(member, `${shown}!${relative(target, member)}`, rules, hits, problems, scratch, depth + 1);
    return;
  }
  if (isBinary(buffer)) return;
  for (const f of scanText(buffer.toString('utf8'), rules)) hits.push({ ...f, file: shown });
}

export function scanTracked(root, { rules, exempt }, scratch) {
  const listed = sh('git', ['-C', root, 'ls-files', '-z']);
  if (listed.status !== 0) throw new Error(`check-private-endpoints: git ls-files failed in ${root}: ${listed.stderr.trim()}`);
  const hits = [];
  const problems = [];
  for (const file of listed.stdout.split('\0').filter(Boolean)) {
    if (exempt.some((re) => re.test(file))) continue;
    const path = join(root, file);
    if (!existsSync(path) || !statSync(path).isFile()) continue;
    scanFile(path, file, rules, hits, problems, scratch);
  }
  return { hits, problems };
}

// Every publishable workspace under packages/ (not "private") is packed exactly as a publish would, then its tarball is scanned.
export function scanPacked(root, { rules }, scratch) {
  const hits = [];
  const problems = [];
  const dirs = existsSync(join(root, 'packages'))
    ? readdirSync(join(root, 'packages'))
        .filter((name) => existsSync(join(root, 'packages', name, 'package.json')) && !JSON.parse(readFileSync(join(root, 'packages', name, 'package.json'), 'utf8')).private)
        .map((name) => `packages/${name}`)
    : [];
  if (dirs.length === 0) {
    problems.push('no publishable package found to pack');
    return { hits, problems };
  }
  const destination = join(scratch, 'packed');
  mkdirSync(destination);
  const packed = sh('npm', ['pack', '--json', '--pack-destination', destination, ...dirs.flatMap((d) => ['-w', d])], { cwd: root });
  const entries = packed.status === 0 ? packEntries(extractJson(packed.stdout)) : new Map();
  if (entries.size !== dirs.length) {
    problems.push(`npm pack did not return ${dirs.length} tarballs (exit ${packed.status}): ${packed.stderr.trim().slice(-300)}`);
    return { hits, problems };
  }
  for (const entry of entries.values()) scanFile(join(destination, entry.filename), `tarball ${entry.filename}`, rules, hits, problems, scratch);
  return { hits, problems };
}

export function main(argv) {
  const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const root = resolve(option('--root') ?? join(here, '..'));
  const rules = loadRules(readFileSync(resolve(option('--rules') ?? join(here, 'forbidden-private-patterns.txt')), 'utf8'));
  const scratch = mkdtempSync(join(tmpdir(), 'rice-private-endpoints-'));
  try {
    const tracked = scanTracked(root, rules, scratch);
    const packed = argv.includes('--no-pack') ? { hits: [], problems: [] } : scanPacked(root, rules, scratch);
    const hits = [...tracked.hits, ...packed.hits];
    const problems = [...tracked.problems, ...packed.problems];
    for (const h of hits) console.error(`private-endpoint (${h.label}): ${h.file}:${h.line}: ${h.text}`);
    for (const p of problems) console.error(`private-endpoint (unscannable): ${p}`);
    if (problems.length > 0) return 2;
    if (hits.length > 0) {
      console.error('private-endpoint: a literal private endpoint is tracked or would ship; read it from a repository variable or secret by name');
      return 1;
    }
    console.log(`private-endpoints: ok (${argv.includes('--no-pack') ? 'tracked files and archives' : 'tracked files, archives and packed tarballs'})`);
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
