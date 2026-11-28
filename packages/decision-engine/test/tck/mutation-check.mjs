// Mutation check for the owned evaluator (PR17 review M2). Each mutant flips one semantic decision in a
// scratch copy of the built package; the semantic unit tests, the conformance test, the interchange test and
// the owned gate must detect it. Usage:
//   node packages/decision-engine/test/tck/mutation-check.mjs [--work <empty scratch dir>] [--only a,b]
// Exits 1 when an expected-killed mutant survives or a mutation site no longer exists (drift).
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

/**
 * expect 'killed' (must be detected), 'equivalent' (no observable difference inside the profile) or
 * 'unreachable' (only reachable below validation; must still be killed by a hand-built-release unit test).
 */
export const MUTANTS = [
  {
    id: 'a',
    name: 'absent optional fact matches any test',
    file: 'evaluate.js',
    search: "if (input === 'absent')\n        return false;",
    replace: "if (input === 'absent')\n        return true;",
    expect: 'killed',
  },
  {
    id: 'b',
    name: 'null equals everything',
    file: 'values.js',
    search: "    if (a.t === 'null' || b.t === 'null')\n        return a.t === b.t;",
    replace: "    if (a.t === 'null' || b.t === 'null')\n        return true;",
    expect: 'killed',
  },
  {
    id: 'c',
    name: 'UNIQUE overlap is not a conflict',
    file: 'evaluate.js',
    search: "if (table.hitPolicy === 'UNIQUE' && matched.length > 1)\n                return { status: 'conflict', matchedRules: matched };",
    replace: '',
    expect: 'killed',
  },
  {
    id: 'd',
    name: 'FIRST selects the last matching row',
    file: 'evaluate.js',
    search: "if (table.hitPolicy === 'FIRST')\n                        break;",
    replace: '',
    also: ['rule.id === matched[0]', 'rule.id === matched[matched.length - 1]'],
    expect: 'killed',
  },
  {
    id: 'e',
    name: 'missing required fact treated as absent',
    file: 'facts.js',
    search: "if (input.required)\n                    unknown.set(input.name, 'missing');\n                else\n                    values.set(input.name, 'absent');",
    replace: "values.set(input.name, 'absent');",
    expect: 'killed',
  },
  {
    id: 'f',
    name: 'order test with null is true',
    file: 'values.js',
    search: "    if (a.t === 'null' || b.t === 'null')\n        return null;",
    replace: "    if (a.t === 'null' || b.t === 'null')\n        return true;",
    expect: 'killed',
  },
  { id: 'g', name: 'negated unknown matches', file: 'values.js', search: '(value === null ? null : !value)', replace: '(value === null ? true : !value)', expect: 'killed' },
  {
    id: 'h',
    name: 'currency mismatch compares',
    file: 'values.js',
    search: 'if (a.currency !== b.currency)\n            throw',
    replace: 'if (false)\n            throw',
    expect: 'killed',
  },
  { id: 'i', name: 'unknown route always hold', file: 'evaluate.js', search: '(POLICY_RANK[policy] > POLICY_RANK[worst] ? policy : worst)', replace: '(worst)', expect: 'killed' },
  { id: 'j', name: 'undeclared facts accepted', file: 'facts.js', search: "diagnostics.push(fail('fact.undeclared'", replace: "void (fail('fact.undeclared'", expect: 'killed' },
  {
    id: 'k',
    name: 'input values not enforced',
    file: 'evaluate.js',
    search: "if (value !== 'absent' && value.t !== 'null' && column.type.allowed !== undefined && !conforms(value, column.type)) {",
    replace: 'if (false) {',
    expect: 'killed',
  },
  {
    id: 'l',
    name: 'default overrides a match',
    file: 'evaluate.js',
    search: 'if (matched.length === 0) {',
    replace: 'if (matched.length === 0 || table.defaults !== null) {',
    expect: 'killed',
  },
  {
    id: 'm',
    name: 'instants compared by time of day only',
    file: 'values.js',
    search: 'return a.ms < b.ms ? -1 : a.ms > b.ms ? 1 : 0;',
    replace: 'return a.iso.slice(11) < b.iso.slice(11) ? -1 : a.iso.slice(11) > b.iso.slice(11) ? 1 : 0;',
    expect: 'killed',
  },
  {
    id: 'n',
    name: 'integers compared through binary64',
    file: 'values.js',
    search: "return a.v < b.v ? -1 : a.v > b.v ? 1 : 0;\n    if (a.t === 'money'",
    replace: "return Number(a.v) < Number(b.v) ? -1 : Number(a.v) > Number(b.v) ? 1 : 0;\n    if (a.t === 'money'",
    expect: 'equivalent',
    reason:
      'Integer facts and literals are safe integers (|v| <= 2^53 - 1), where binary64 comparison is exact; unsafe values are rejected at the fact and literal boundary (EDGE-FACT-07, EDGE-NUM-03).',
  },
  {
    id: 'o',
    name: 'money equality broken',
    file: 'values.js',
    search: 'return a.minor < b.minor ? -1 : a.minor > b.minor ? 1 : 0;',
    replace: 'return a.minor <= b.minor ? -1 : 1;',
    expect: 'killed',
  },
  {
    id: 'p',
    name: 'local dates ignore the year',
    file: 'values.js',
    search: "if (a.t === 'local-date' && b.t === 'local-date')\n        return a.v < b.v ? -1 : a.v > b.v ? 1 : 0;",
    replace: "if (a.t === 'local-date' && b.t === 'local-date')\n        return a.v.slice(5) < b.v.slice(5) ? -1 : a.v.slice(5) > b.v.slice(5) ? 1 : 0;",
    expect: 'killed',
  },
  {
    id: 'q',
    name: 'exclusive lower bound treated as closed',
    file: 'evaluate.js',
    search: "order(test.lowClosed ? 'ge' : 'gt', input, low)",
    replace: "order('ge', input, low)",
    expect: 'killed',
  },
  {
    id: 'r',
    name: 'exclusive upper bound treated as closed',
    file: 'evaluate.js',
    search: "order(test.highClosed ? 'le' : 'lt', input, high)",
    replace: "order('le', input, high)",
    expect: 'killed',
  },
  { id: 's', name: 'negation ignored', file: 'evaluate.js', search: '(cell.negated ? triNot(any) : any) === true', replace: 'any === true', expect: 'killed' },
  {
    id: 't',
    name: 'invalid authored outcome maps to permit',
    file: 'evaluate.js',
    search: "    return 'error';\n}",
    replace: "    return 'permit';\n}",
    expect: 'unreachable',
    reason:
      'The earlier unreachable claim was false for imported XML id=outcome/name=result. That raw alias now rejects as outcome.ambiguous-column; named outputs compile to one semantic id/name, and D2 rejects fact, null and non-authored dispositions. The hand-built-release unit test still kills the defensive runtime mutant.',
  },
  { id: 'u', name: 'blocked always holds', file: 'evaluate.js', search: 'outcome: propagated, outputs: null', replace: "outcome: 'hold', outputs: null", expect: 'killed' },
  {
    id: 'v',
    name: 'unknown test result is false',
    file: 'values.js',
    search: 'values.includes(true) ? true : values.includes(null) ? null : false',
    replace: 'values.includes(true) ? true : false',
    expect: 'killed',
  },
  {
    id: 'w',
    name: 'output type unchecked',
    file: 'evaluate.js',
    search: "if (value.t !== 'null' && !conforms(value, column.type)) {",
    replace: 'if (false) {',
    expect: 'unreachable',
    reason:
      'Output literals and fact outputs are typed and enum-checked at validation (type.mismatch, type.enum-member, type.enum-subset); killed by the hand-built-release unit test.',
  },
  {
    id: 'x',
    name: 'instants compared by date only',
    file: 'values.js',
    search: 'return a.ms < b.ms ? -1 : a.ms > b.ms ? 1 : 0;',
    replace: 'return a.iso.slice(0, 10) < b.iso.slice(0, 10) ? -1 : a.iso.slice(0, 10) > b.iso.slice(0, 10) ? 1 : 0;',
    expect: 'killed',
  },
  {
    id: 'y',
    name: 'importer silently narrows the TCK subset',
    file: 'dmn-import.js',
    search: '    const ctx = { diagnostics, prefix, namespaces',
    replace: "    if ((rootAttrs.namespace ?? '').includes('Definitions_1qokm8z')) return early('xml.namespace', 'narrowed');\n    const ctx = { diagnostics, prefix, namespaces",
    expect: 'killed',
  },
  {
    id: 'z',
    name: 'blocked takes the first blocker',
    file: 'evaluate.js',
    search: 'const propagated = strictest(blockers.map((state) => state.outcome));',
    replace: 'const propagated = blockers[0].outcome;',
    expect: 'killed',
  },
];

function arg(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

function setup(work) {
  mkdirSync(join(work, 'packages/decision-engine'), { recursive: true });
  if (!existsSync(join(work, 'node_modules'))) symlinkSync(join(ROOT, 'node_modules'), join(work, 'node_modules'));
  for (const part of ['dist', 'test', 'package.json']) cpSync(join(ROOT, 'packages/decision-engine', part), join(work, 'packages/decision-engine', part), { recursive: true });
  cpSync(join(work, 'packages/decision-engine/dist'), join(work, 'pristine-dist'), { recursive: true });
}

function restore(work) {
  rmSync(join(work, 'packages/decision-engine/dist'), { recursive: true, force: true });
  cpSync(join(work, 'pristine-dist'), join(work, 'packages/decision-engine/dist'), { recursive: true });
}

function apply(work, file, search, replace) {
  const path = join(work, 'packages/decision-engine/dist', file);
  const text = readFileSync(path, 'utf8');
  const count = text.split(search).length - 1;
  if (count !== 1) return `site count ${count}`;
  writeFileSync(path, text.replace(search, replace));
  return null;
}

function evaluate(work) {
  const test = join(work, 'packages/decision-engine/test');
  const unit = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--test', join(test, 'semantics.test.mjs'), join(test, 'conformance.test.mjs'), join(test, 'interchange.test.mjs')],
    { encoding: 'utf8', timeout: 600000 },
  );
  const failing = [
    ...new Set(
      ((unit.stdout ?? '') + (unit.stderr ?? ''))
        .split('\n')
        .filter((line) => line.startsWith('✖ ') && !line.includes('.test.mjs') && !line.includes('failing tests'))
        .map((line) => line.slice(2).replace(/ \([\d.]+ms\)$/, '')),
    ),
  ];
  const gate = spawnSync(process.execPath, ['--import', 'tsx', join(work, 'packages/decision-engine/test/tck/run-gate.mjs'), 'owned'], { encoding: 'utf8', timeout: 600000 });
  let summary = null;
  try {
    summary = JSON.parse(gate.stdout);
  } catch {
    /* crash counts as detection */
  }
  const gateFailures =
    summary === null
      ? ['gate crashed']
      : [
          ...(summary.tck.matchesRecorded === false ? ['tck gating subset changed'] : []),
          ...(summary.tck.fail > 0 ? ['tck nodes failed'] : []),
          ...summary.edge.failing,
          ...summary.policy.failing,
        ];
  return { unitPassed: unit.status === 0, unitFailing: failing, gatePassed: summary?.passed === true, gateFailures };
}

const work = arg('--work') ?? mkdtempSync(join(tmpdir(), 'rice-flow-mutants-'));
const only = arg('--only')?.split(',');
setup(work);
const rows = [];
restore(work);
const baseline = evaluate(work);
if (!baseline.unitPassed || !baseline.gatePassed) {
  console.error(JSON.stringify({ error: 'baseline is not green', baseline }));
  process.exit(1);
}
for (const mutant of MUTANTS.filter((m) => only === undefined || only.includes(m.id))) {
  restore(work);
  const drift = apply(work, mutant.file, mutant.search, mutant.replace) ?? (mutant.also ? apply(work, mutant.file, mutant.also[0], mutant.also[1]) : null);
  if (drift !== null) {
    rows.push({ id: mutant.id, name: mutant.name, expect: mutant.expect, result: 'site-missing', drift });
    continue;
  }
  const outcome = evaluate(work);
  const killed = !outcome.unitPassed || !outcome.gatePassed;
  rows.push({
    id: mutant.id,
    name: mutant.name,
    expect: mutant.expect,
    result: killed ? 'killed' : 'survived',
    ...(mutant.reason ? { reason: mutant.reason } : {}),
    unitFailing: outcome.unitFailing,
    gateFailures: outcome.gateFailures,
  });
}
restore(work);
const problems = rows.filter((r) => r.result === 'site-missing' || (r.expect !== 'equivalent' && r.result !== 'killed') || (r.expect === 'equivalent' && r.result === 'killed'));
const report = {
  work,
  mutants: rows.length,
  killed: rows.filter((r) => r.result === 'killed').length,
  survived: rows.filter((r) => r.result === 'survived').map((r) => r.id),
  problems: problems.map((r) => r.id),
  rows,
};
process.stdout.write(`${JSON.stringify(report, null, 1)}\n`);
process.exitCode = problems.length === 0 ? 0 : 1;
