// The U04 differential: runs this evaluator and the development-only oracles (dmn-elements, Floken) over every DMN TCK
// compliance level 2 and 3 test case and classifies each divergence. A divergence is explained when the TCK's expected
// result decides it: this evaluator passes the case (it matches the expected value) and the oracle does not. Any case
// where an oracle passes and this evaluator fails is unexplained and makes the script exit 1.
//
// Each engine runs in a child process (`--engine <name>`) under a watchdog: an oracle that hangs on a test case (an
// unbounded recursion, for example) is killed after HANG_MS without progress, the case is recorded as a hang, and the
// run continues after it.
//
//   node packages/dmn/test/differential.mjs [--json]
import { spawn } from 'node:child_process';
import { writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { keyString, loadCorpus, runTck } from '@moabualruz/rice-flow-dmn-tck';

const HANG_MS = 30_000;

// Synchronous, so a line reaches the parent even when the case that follows blocks the event loop.
const out = (text) => writeSync(1, text);
const self = fileURLToPath(import.meta.url);

async function engineFor(name) {
  if (name === 'rice-flow-dmn') return (await import('./tck-engine.mjs')).createTckEngine();
  const oracles = await import('./oracles.mjs');
  return name === 'dmn-elements' ? oracles.dmnElementsEngine() : oracles.flokenEngine();
}

/** Child: runs one engine, printing `start <key>` before each case and `outcome <json>` after it. */
async function child(name, skip) {
  const engine = await engineFor(name);
  let count = 0;
  const wrapped = {
    ...engine,
    load: (input) => engine.load(input),
    async evaluate(model, testCase) {
      const key = keyString(testCase.key);
      if (skip.has(key)) return { status: 'unsupported', reason: 'hung in an earlier attempt' };
      out(`start ${key}\n`);
      if (++count % 500 === 0) process.stderr.write(`${name}: ${count} test cases\n`);
      return engine.evaluate(model, testCase);
    },
  };
  const report = await runTck(wrapped, loadCorpus(), { errorFlag: 'expected' });
  for (const o of report.score.outcomes) if (o.level !== 'non-compliant') out(`outcome ${JSON.stringify({ key: keyString(o.key), status: o.status, message: o.message })}\n`);
  out('done\n');
}

/** Parent: runs an engine child, restarting it past a hanging case, and returns outcomes by key plus the hangs. */
async function run(name) {
  const hangs = new Set();
  for (;;) {
    const outcomes = new Map();
    const result = await new Promise((resolve) => {
      const proc = spawn(process.execPath, [self, '--engine', name, '--skip', JSON.stringify([...hangs])], { stdio: ['ignore', 'pipe', 'inherit'] });
      let current;
      let buffer = '';
      let timer;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          proc.kill('SIGKILL');
          resolve({ hung: current });
        }, HANG_MS);
      };
      arm();
      proc.stdout.on('data', (chunk) => {
        buffer += chunk;
        let nl = buffer.indexOf('\n');
        while (nl >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (line.startsWith('start ')) {
            current = line.slice(6);
            arm();
          } else if (line.startsWith('outcome ')) {
            const o = JSON.parse(line.slice(8));
            outcomes.set(o.key, o);
          }
          nl = buffer.indexOf('\n');
        }
      });
      proc.on('exit', () => {
        clearTimeout(timer);
        resolve({});
      });
    });
    if (result.hung === undefined) {
      for (const key of hangs) outcomes.set(key, { key, status: 'hang', message: `no result within ${HANG_MS} ms` });
      return outcomes;
    }
    hangs.add(result.hung);
  }
}

/** A short class for an oracle failure message, so the explanation groups by cause. */
function cause(o) {
  const message = o?.message ?? '';
  if (o?.status === 'hang') return 'hangs (no result in time)';
  if (/an error was expected/.test(message)) return 'no error reported where the TCK expects one';
  if (/unexpected error/.test(message)) return 'error reported where the TCK expects none';
  if (/not found|unsupported|not in the test directory|DMN_MODEL_UNSUPPORTED|DMN_EVAL_UNSUPPORTED/.test(message)) return 'unsupported model construct';
  if (/expected (-?\d|number)/.test(message)) return 'number precision or value';
  if (/expected (-?\d{4}-|-?P|\d{2}:)/.test(message)) return 'temporal value';
  if (/expected null/.test(message)) return 'value where the TCK expects null';
  if (/but found null/.test(message)) return 'null where the TCK expects a value';
  return 'other value difference';
}

async function parent() {
  const ours = await run('rice-flow-dmn');
  const summary = { cases: ours.size, ours: [...ours.values()].filter((o) => o.status === 'pass').length, oracles: {} };
  let unexplained = 0;
  for (const name of ['dmn-elements', 'floken']) {
    const theirs = await run(name);
    const causes = {};
    const against = [];
    let agree = 0;
    for (const [key, mine] of ours) {
      const other = theirs.get(key);
      const minePass = mine.status === 'pass';
      const otherPass = other?.status === 'pass';
      if (minePass === otherPass) agree++;
      else if (minePass) {
        const c = cause(other);
        causes[c] = (causes[c] ?? 0) + 1;
      } else against.push(`${key}: ours ${mine.status} (${mine.message ?? ''})`);
    }
    unexplained += against.length;
    const hangs = [...theirs.values()].filter((o) => o.status === 'hang').map((o) => o.key);
    summary.oracles[name] = { passes: [...theirs.values()].filter((o) => o.status === 'pass').length, agree, explainedByTck: causes, hangs, unexplained: against };
  }
  console.log(process.argv.includes('--json') ? JSON.stringify(summary, null, 2) : JSON.stringify(summary));
  process.exitCode = unexplained === 0 ? 0 : 1;
}

const engineArg = process.argv.indexOf('--engine');
if (engineArg >= 0) {
  const skipArg = process.argv.indexOf('--skip');
  await child(process.argv[engineArg + 1], new Set(skipArg >= 0 ? JSON.parse(process.argv[skipArg + 1]) : []));
} else await parent();
