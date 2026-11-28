// CLI: node --import tsx packages/decision-engine/test/tck/run-gate.mjs <owned|floken-guarded> [--json]
// Prints a summary (and the timing-free result digest) for one engine identity.
import { gateDigest, runGate } from './gate.mjs';

const engine = process.argv[2];
if (engine !== 'owned' && engine !== 'floken-guarded') {
  console.error('usage: run-gate.mjs <owned|floken-guarded> [--json]');
  process.exit(2);
}
// --deadline-ms=N widens the per-evaluation hard deadline for a loaded host; the result digest is deadline-independent.
const deadlineArg = process.argv.find((a) => a.startsWith('--deadline-ms='));
const gate = await runGate(engine, deadlineArg ? { deadlineMs: Number(deadlineArg.slice('--deadline-ms='.length)) } : {});
const summary = {
  engine,
  passed: gate.passed,
  digest: await gateDigest(gate),
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  tzEnv: process.env.TZ ?? null,
  tck: gate.tck.gating,
  edge: { total: gate.edge.total, pass: gate.edge.pass, fail: gate.edge.fail, failing: gate.edge.rows.filter((r) => !r.pass).map((r) => r.id) },
  policy: { scenarios: gate.policy.scenarios, pass: gate.policy.pass, fail: gate.policy.fail, failing: gate.policy.rows.filter((r) => !r.pass).map((r) => r.id) },
};
process.stdout.write(`${JSON.stringify(process.argv.includes('--json') ? { summary, gate } : summary)}\n`);
process.exitCode = gate.passed ? 0 : 1;
