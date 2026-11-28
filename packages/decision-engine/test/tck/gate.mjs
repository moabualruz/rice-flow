// Engine-agnostic PR17 conformance gate. Suites:
//   tck      the pinned official corpus: full corpus informational, profile-filtered subset gating
//   edge     owned edge suite (edge-cases.mjs)
//   policy   PC01-PC16 (policy-cases.mjs)
// Every engine runs behind the same killable worker boundary. Comparison rules are documented in
// COMPARISON_RULES and applied identically to every engine. Nothing is skipped: a missing corpus or a
// changed denominator throws.
import { readFileSync } from 'node:fs';
import { parseInstant } from '@moabualruz/rice-flow-model';
import { closureInputs } from '../../dist/evaluate.js';
import { createDecisionEvaluator, EvaluatorPool, importDmnXml, sanitizeFacts, validateFacts } from '../../dist/index.js';
import { loadCorpus, RECORDED_GATING } from './corpus.mjs';
import { EDGE_CASES } from './edge-cases.mjs';
import { pin } from './fixtures.mjs';
import { POLICY_CASES } from './policy-cases.mjs';

export const COMPARISON_RULES = Object.freeze({
  numbers:
    'Gating subset: exact decimal equality (expected xsd:decimal text and the engine value compared as normalized decimal strings; no tolerance). Informational corpus: exact decimal equality is the primary count; a separately named count also accepts |actual - expected| <= 1e-8 (the tolerance the candidate publisher describes), never merged with the exact count.',
  strings: 'Exact, including whitespace-only values (no trimming).',
  booleans: 'Exact.',
  temporal:
    'date: exact YYYY-MM-DD. dateTime with an offset or Z: equal UTC instants. Values without an offset compare as normalized local text. time: normalized text, or UTC seconds of day when both carry offsets. durations: equal total months (years and months) and total seconds (days and time).',
  null: 'xsi:nil or an empty expected element requires a null engine value; an absent output is not null.',
  contexts: 'Entries named by the expected value only (multi-output decisions), each compared by these rules.',
  lists: 'Same length and element-wise equality.',
  errorResult:
    'Owned and guarded engines: status error or conflict (an explicit error outcome). Raw engine: a raised error, or null together with an error-severity diagnostic. A bare null never satisfies errorResult.',
  noMatch: 'A decision with no matching rule and no default yields null in DMN; the gating comparison accepts status no-match only where the expected value is null.',
});

// ---------------------------------------------------------------- comparisons

const NUMERIC = new Set(['decimal', 'double', 'integer', 'int', 'long', 'float', 'short']);

/** Plain decimal text for a finite JS number (expands exponent notation). */
export function numberText(n) {
  const text = String(n);
  const match = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (match === null) return text;
  const [, sign, int, frac = '', exp] = match;
  const digits = int + frac;
  const point = int.length + Number(exp);
  if (point <= 0) return `${sign}0.${'0'.repeat(-point)}${digits}`;
  if (point >= digits.length) return sign + digits + '0'.repeat(point - digits.length);
  return `${sign + digits.slice(0, point)}.${digits.slice(point)}`;
}

/** Canonical decimal text: no leading zeros, no trailing fractional zeros, no negative zero. */
export function canonDecimal(text) {
  const match = /^\s*([+-]?)(\d*)(?:\.(\d*))?\s*$/.exec(text);
  if (match === null || (match[2] === '' && (match[3] ?? '') === '')) return null;
  const int = match[2].replace(/^0+(?=\d)/, '') || '0';
  const frac = (match[3] ?? '').replace(/0+$/, '');
  const body = frac ? `${int}.${frac}` : int;
  return body === '0' ? '0' : (match[1] === '-' ? '-' : '') + body;
}

function durationTotals(text) {
  const m = /^(-)?P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(text.trim());
  if (m === null) return null;
  const sign = m[1] ? -1 : 1;
  return {
    months: sign * (Number(m[2] ?? 0) * 12 + Number(m[3] ?? 0)),
    seconds: sign * (Number(m[4] ?? 0) * 86400 + Number(m[5] ?? 0) * 3600 + Number(m[6] ?? 0) * 60 + Number(m[7] ?? 0)),
  };
}
const hasOffset = (text) => /(Z|[+-]\d{2}:\d{2})$/.test(text.trim());
const timeSeconds = (text) => {
  const m = /^(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)(Z|([+-])(\d{2}):(\d{2}))?$/.exec(text.trim());
  if (m === null) return null;
  const local = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  if (m[4] === undefined) return { local };
  const offset = m[4] === 'Z' ? 0 : (m[5] === '-' ? -1 : 1) * (Number(m[6]) * 3600 + Number(m[7]) * 60);
  return { utc: (((local - offset) % 86400) + 86400) % 86400 };
};
const normLocal = (text) => text.trim().replace(/\.0+(?=$|[Z+-@])/, '');

function temporalEqual(kind, expected, actualIso) {
  const e = expected.trim();
  if (typeof actualIso !== 'string') return false;
  if (kind === 'date') return actualIso === e;
  if (kind === 'dateTime') {
    if (hasOffset(e) && hasOffset(actualIso)) return Date.parse(e) === Date.parse(actualIso);
    return normLocal(actualIso) === normLocal(e);
  }
  if (kind === 'time') {
    const a = timeSeconds(actualIso);
    const b = timeSeconds(e);
    if (a?.utc !== undefined && b?.utc !== undefined) return a.utc === b.utc;
    return normLocal(actualIso) === normLocal(e);
  }
  const a = durationTotals(actualIso);
  const b = durationTotals(e);
  return a !== null && b !== null && a.months === b.months && Math.abs(a.seconds - b.seconds) < 1e-9;
}

/** Gating comparison for owned/guarded results (JSON values of the bounded profile). */
export function sameGated(actual, spec) {
  if (spec.k === 'null') return actual === null;
  if (spec.k === 'list') return false;
  if (spec.k === 'context')
    return actual !== null && typeof actual === 'object' && spec.entries.every(([key, child]) => Object.hasOwn(actual, key) && sameGated(actual[key], child));
  const { t, s } = spec;
  if (NUMERIC.has(t)) return typeof actual === 'number' && canonDecimal(numberText(actual)) === canonDecimal(s);
  if (t === 'boolean') return actual === (s.trim() === 'true');
  if (t === 'date') return actual === s.trim();
  if (t === 'dateTime') return typeof actual === 'string' && parseInstant(s.trim()) !== undefined && parseInstant(s.trim()) === Date.parse(actual);
  if (t === 'string' || t === 'anyURI') return actual === s;
  return false;
}

/** Informational comparison for raw engine values; returns { exact, tolerant }. */
export function sameInformational(actual, spec) {
  const both = (v) => ({ exact: v, tolerant: v });
  if (spec.k === 'null') return both(actual === null);
  if (spec.k === 'list') {
    if (!Array.isArray(actual) || actual.length !== spec.items.length) return both(false);
    const parts = spec.items.map((item, i) => sameInformational(actual[i], item));
    return { exact: parts.every((p) => p.exact), tolerant: parts.every((p) => p.tolerant) };
  }
  if (spec.k === 'context') {
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return both(false);
    const parts = spec.entries.map(([key, child]) => (Object.hasOwn(actual, key) ? sameInformational(actual[key], child) : both(false)));
    return { exact: parts.every((p) => p.exact), tolerant: parts.every((p) => p.tolerant) };
  }
  const { t, s } = spec;
  if (NUMERIC.has(t)) {
    if (typeof actual !== 'number') return both(false);
    const expected = canonDecimal(s);
    const exact = expected !== null && canonDecimal(numberText(actual)) === expected;
    return { exact, tolerant: exact || (expected !== null && Math.abs(actual - Number(s)) <= 1e-8) };
  }
  if (t === 'boolean') return both(actual === (s.trim() === 'true'));
  if (['date', 'dateTime', 'time', 'duration', 'dayTimeDuration', 'yearMonthDuration'].includes(t)) {
    const kind = t.endsWith('Duration') || t === 'duration' ? 'duration' : t;
    return both(actual !== null && typeof actual === 'object' && typeof actual.__temporal === 'string' && temporalEqual(kind, s, actual.iso));
  }
  return both(actual === s);
}

// ---------------------------------------------------------------- TCK filtering (profile validator)

class Excluded extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function toFact(raw) {
  switch (raw.k) {
    case 'null':
      return null;
    case 'list':
      throw new Excluded('fact.list-unsupported');
    case 'context':
      return Object.fromEntries(raw.entries.map(([k, v]) => [k, toFact(v)]));
    default: {
      if (NUMERIC.has(raw.t)) {
        const canon = canonDecimal(raw.s);
        if (canon === null || canon.includes('.')) throw new Excluded('fact.non-integer');
        const n = Number(canon);
        if (!Number.isSafeInteger(n)) throw new Excluded('fact.unsafe-integer');
        return n;
      }
      if (raw.t === 'boolean') return raw.s.trim() === 'true';
      if (raw.t === 'date' || raw.t === 'dateTime') return raw.s.trim();
      if (raw.t === 'string' || raw.t === 'anyURI') return raw.s;
      throw new Excluded('fact.type-unsupported');
    }
  }
}

/** Decides whether a node is inside the profile, using the same importer and fact validator as activation. */
export function filterNode(node, imported) {
  if (imported.status === 'rejected') return { gated: false, code: imported.diagnostics[0].code };
  if (node.testCaseType !== 'decision') return { gated: false, code: node.testCaseType === 'decisionService' ? 'dmn.decision-service' : 'dmn.bkm' };
  const release = imported.release;
  const used = closureInputs(release, node.resultName);
  if (used === null) return { gated: false, code: 'decision.unknown' };
  let facts;
  try {
    facts = Object.fromEntries(node.inputs.map(([name, value]) => [name, toFact(value)]));
  } catch (error) {
    if (error instanceof Excluded) return { gated: false, code: error.code };
    throw error;
  }
  const sanitized = sanitizeFacts(facts);
  if (!sanitized.ok) return { gated: false, code: sanitized.diagnostics[0].code };
  const validation = validateFacts(release, sanitized.facts);
  if (validation.diagnostics.length > 0) return { gated: false, code: validation.diagnostics[0].code };
  if ([...validation.unknown.keys()].some((name) => used.has(name))) return { gated: false, code: 'semantics.unknown-fact' };
  if (node.expected.k === 'list') return { gated: false, code: 'expected.list' };
  return { gated: true, facts };
}

function gatedPass(result, node) {
  if (node.errorResult) return result.status === 'error' || result.status === 'conflict';
  if (node.expected.k === 'null') return ['decided', 'default', 'no-match'].includes(result.status) && result.value === null;
  return (result.status === 'decided' || result.status === 'default') && sameGated(result.value, node.expected);
}

const modelText = new Map();
const readModel = (path) => {
  let text = modelText.get(path);
  if (text === undefined) {
    text = readFileSync(path, 'utf8');
    modelText.set(path, text);
  }
  return text;
};

/** Profile-filtered gating subset of the corpus on one guarded engine pool. */
export async function runTckGated(pool, corpus = loadCorpus()) {
  const imports = new Map();
  const exclusions = {};
  const excluded = [];
  const results = [];
  for (const node of corpus.nodes) {
    let imported = imports.get(node.modelPath);
    if (imported === undefined) {
      imported = importDmnXml(readModel(node.modelPath));
      imports.set(node.modelPath, imported);
    }
    const filter = filterNode(node, imported);
    if (!filter.gated) {
      exclusions[filter.code] = (exclusions[filter.code] ?? 0) + 1;
      excluded.push({ key: node.key, code: filter.code });
      continue;
    }
    const started = performance.now();
    const result = await pool.evaluate(imported.release, node.modelPath, node.resultName, filter.facts);
    const pass = gatedPass(result, node);
    results.push({
      key: node.key,
      pass,
      ms: +(performance.now() - started).toFixed(2),
      status: result.status,
      outcome: result.outcome,
      value: result.value,
      expected: node.expected,
      errorResult: node.errorResult,
      diagnostics: result.diagnostics.map((d) => d.code),
    });
  }
  const modelsInProfile = [...imports].filter(([, v]) => v.status === 'valid').map(([k]) => k.replace(/^.*TestCases\//, ''));
  return {
    denominators: corpus.denominators,
    gating: {
      total: results.length,
      pass: results.filter((r) => r.pass).length,
      fail: results.filter((r) => !r.pass).length,
      directories: [...new Set(results.map((r) => r.key.split('/').slice(0, 2).join('/')))],
    },
    excludedTotal: excluded.length,
    exclusions: Object.fromEntries(Object.entries(exclusions).sort((a, b) => b[1] - a[1])),
    modelsInProfile,
    results,
    excluded,
  };
}

/** Full corpus on the raw (unguarded) installed closure, informational. */
export async function runTckRaw(pool, corpus = loadCorpus(), deadlineMs = 2000, loadDeadlineMs = 60000) {
  const rows = [];
  // The first call per model (and every call after a worker was terminated) includes the one-time model
  // parse, so it gets loadDeadlineMs; later calls on a parsed model get deadlineMs.
  const warm = new Set();
  let terminated = pool.stats().terminated;
  for (const node of corpus.nodes) {
    if (node.testCaseType !== 'decision') {
      rows.push({ key: node.key, exact: false, tolerant: false, lenient: false, reason: `not-run: ${node.testCaseType} invocation is not exposed by decide()` });
      continue;
    }
    const outcome = await pool.raw(readModel(node.modelPath), node.resultName, node.inputs, warm.has(node.modelPath) ? deadlineMs : loadDeadlineMs);
    if (pool.stats().terminated !== terminated) {
      terminated = pool.stats().terminated;
      warm.clear();
    } else warm.add(node.modelPath);
    let exact;
    let tolerant;
    let lenient;
    if (node.errorResult) {
      exact = tolerant = !outcome.ok ? outcome.killed === undefined : outcome.value === null && outcome.diagnostics.some((d) => d.severity === 'error');
      lenient = !outcome.ok ? outcome.killed === undefined : outcome.value === null;
    } else if (!outcome.ok) {
      exact = tolerant = false;
    } else {
      ({ exact, tolerant } = sameInformational(outcome.value, node.expected));
    }
    lenient ??= tolerant;
    rows.push({
      key: node.key,
      exact,
      tolerant,
      lenient,
      ms: +outcome.observedMs.toFixed(1),
      ...(outcome.ok ? { value: outcome.value } : { errorCode: outcome.errorCode }),
      expected: node.expected,
      errorResult: node.errorResult,
    });
  }
  return {
    total: rows.length,
    exactPass: rows.filter((r) => r.exact).length,
    tolerantPass: rows.filter((r) => r.tolerant).length,
    // Comparability only: errorResult also accepted as a bare null (the rule the candidate publisher and the preparation probe used).
    lenientErrorResultPass: rows.filter((r) => r.lenient).length,
    killed: rows.filter((r) => r.errorCode?.startsWith('resource.')).length,
    rows,
  };
}

// ---------------------------------------------------------------- edge and policy suites

function checkExpectation(result, expect, probe) {
  const mismatches = [];
  const entry = result.trace.find((t) => t.decisionId === result.decisionId);
  if (expect.outcome !== undefined && result.outcome !== expect.outcome) mismatches.push(`outcome ${result.outcome} != ${expect.outcome}`);
  if (expect.status !== undefined && result.status !== expect.status) mismatches.push(`status ${result.status} != ${expect.status}`);
  if (expect.selectedRule !== undefined && entry?.selectedRule !== expect.selectedRule) mismatches.push(`selectedRule ${entry?.selectedRule} != ${expect.selectedRule}`);
  if (expect.matchedRules !== undefined && JSON.stringify(entry?.matchedRules ?? []) !== JSON.stringify(expect.matchedRules))
    mismatches.push(`matchedRules ${JSON.stringify(entry?.matchedRules)} != ${JSON.stringify(expect.matchedRules)}`);
  if (expect.value !== undefined && JSON.stringify(result.value) !== JSON.stringify(expect.value))
    mismatches.push(`value ${JSON.stringify(result.value)} != ${JSON.stringify(expect.value)}`);
  if (expect.diagnostic !== undefined && !result.diagnostics.some((d) => d.code === expect.diagnostic))
    mismatches.push(`diagnostic ${expect.diagnostic} missing (got ${result.diagnostics.map((d) => d.code).join(',')})`);
  if (expect.trace !== undefined && JSON.stringify(result.trace.map((t) => t.decisionId)) !== JSON.stringify(expect.trace))
    mismatches.push(`trace ${JSON.stringify(result.trace.map((t) => t.decisionId))} != ${JSON.stringify(expect.trace)}`);
  if (expect.notInvoked && probe.invoked) mismatches.push('host code was invoked by the fact boundary');
  return mismatches;
}

const summarize = (result, ms) => ({
  outcome: result.outcome,
  status: result.status,
  value: result.value,
  selectedRule: result.trace.find((t) => t.decisionId === result.decisionId)?.selectedRule ?? null,
  matchedRules: result.trace.find((t) => t.decisionId === result.decisionId)?.matchedRules ?? [],
  diagnostics: result.diagnostics.map((d) => d.code),
  ms: +ms.toFixed(2),
});
const stableId = (id) => id.toLowerCase().replace(/[^a-z0-9._-]/g, '-');

function register(evaluator, id, spec) {
  if (spec.xml !== undefined) return evaluator.registerDmnXml(spec.xml, stableId(id), '1.0.0');
  return evaluator.registerCanonical({ ...pin(spec.model, evaluator.identity), modelId: stableId(id) }, '1.0.0');
}

const refFor = (registered, decision) => ({
  modelId: registered.modelId,
  release: registered.release,
  semanticHash: registered.semanticHash,
  decisionId: registered.decisions.find((d) => d.id === decision || d.name === decision)?.id ?? decision,
});

/** Runs the edge suite on one evaluator. */
export async function runEdge(evaluator, cases = EDGE_CASES) {
  const rows = [];
  for (const edge of cases) {
    const registered = register(evaluator, edge.id, edge);
    if (edge.expect.rejected !== undefined) {
      const codes = registered.status === 'rejected' ? registered.diagnostics.map((d) => d.code) : [];
      rows.push({
        id: edge.id,
        source: edge.source,
        pass: codes.includes(edge.expect.rejected),
        expected: { rejected: edge.expect.rejected },
        actual: registered.status === 'rejected' ? { rejected: codes } : { registered: true },
      });
      continue;
    }
    if (registered.status === 'rejected') {
      rows.push({ id: edge.id, source: edge.source, pass: false, expected: edge.expect, actual: { rejected: registered.diagnostics.map((d) => d.code) } });
      continue;
    }
    const probe = { invoked: false };
    const facts = typeof edge.facts === 'function' ? edge.facts(probe) : edge.facts;
    const started = performance.now();
    const result = await evaluator.evaluate(refFor(registered, edge.decision), facts);
    const mismatches = checkExpectation(result, edge.expect, probe);
    rows.push({ id: edge.id, source: edge.source, pass: mismatches.length === 0, mismatches, expected: edge.expect, actual: summarize(result, performance.now() - started) });
  }
  return { total: rows.length, pass: rows.filter((r) => r.pass).length, fail: rows.filter((r) => !r.pass).length, rows };
}

/** Runs PC01-PC16 on one evaluator. */
export async function runPolicy(evaluator, cases = POLICY_CASES) {
  const rows = [];
  const push = (pc, scenario, result, ms, mismatches) =>
    rows.push({
      id: `${pc.id}/${scenario}`,
      case: pc.id,
      title: pc.title,
      required: pc.required,
      pass: mismatches.length === 0,
      mismatches,
      actual: result ? summarize(result, ms) : null,
    });
  for (const pc of cases) {
    if (pc.restore !== undefined) {
      const reg = (m, release) => evaluator.registerCanonical(pin(m, evaluator.identity), release);
      const original = reg(pc.restore.original, '1.0.0');
      const changed = reg(pc.restore.changed, '1.1.0');
      const restored = reg(pc.restore.restored, '1.2.0');
      const rewrite = reg(pc.restore.original, '1.1.0');
      const facts = { grantCurrent: true, price: { amount: '400.00', currency: 'CAD' } };
      const run = async (r, f, name, expect) => {
        if (r.status !== 'registered') {
          push(pc, name, null, 0, [`registration rejected: ${r.diagnostics.map((d) => d.code).join(',')}`]);
          return;
        }
        const started = performance.now();
        const result = await evaluator.evaluate(refFor(r, 'autonomous-spend'), f);
        push(pc, name, result, performance.now() - started, checkExpectation(result, expect, {}));
      };
      await run(original, facts, 'original-release-permits', { outcome: 'permit', selectedRule: 'within-cap' });
      await run(changed, facts, 'changed-release-denies', { outcome: 'deny', selectedRule: 'over-cap' });
      await run(restored, facts, 'restored-as-new-release', { outcome: 'permit', selectedRule: 'within-cap' });
      await run(changed, facts, 'history-not-rewritten', { outcome: 'deny', selectedRule: 'over-cap' });
      await run(restored, { grantCurrent: false, price: { amount: '400.00', currency: 'CAD' } }, 'expired-authority-not-resurrected', {
        outcome: 'deny',
        selectedRule: 'expired-grant',
      });
      push(
        pc,
        'existing-release-immutable',
        null,
        0,
        rewrite.status === 'rejected' && rewrite.diagnostics.some((d) => d.code === 'release.immutable') ? [] : ['re-registering 1.1.0 with different content was not rejected'],
      );
      // Restoring re-activates the original content under a new release reference: same semantic hash, distinct
      // release identity, independent of the model revision.
      push(
        pc,
        'restore-new-release-same-content',
        null,
        0,
        original.status === 'registered' && restored.status === 'registered' && restored.release !== original.release && original.semanticHash === restored.semanticHash
          ? []
          : ['restore did not create a distinct release reference with the original content'],
      );
      if (original.status === 'registered') {
        const stale = await evaluator.evaluate({ ...refFor(original, 'autonomous-spend'), semanticHash: '0'.repeat(64) }, facts);
        push(pc, 'hash-mismatch-fails-closed', stale, 0, checkExpectation(stale, { outcome: 'error', diagnostic: 'release.hash-mismatch' }, {}));
      }
      continue;
    }
    const registered = register(evaluator, pc.id, pc);
    if (registered.status === 'rejected') {
      push(pc, 'register', null, 0, [`registration rejected: ${registered.diagnostics.map((d) => `${d.code} ${d.message}`).join('; ')}`]);
      continue;
    }
    if (pc.concurrent !== undefined) {
      const rounds = 20;
      const runs = await Promise.all(
        Array.from({ length: rounds }, () => pc.concurrent.map(async (s) => ({ s, result: await evaluator.evaluate(refFor(registered, s.decision), s.facts) }))).flat(),
      );
      for (const s of pc.concurrent) {
        const mine = runs.filter((r) => r.s === s);
        const mismatches = mine.flatMap((r) => checkExpectation(r.result, s.expect, {}));
        const distinct = new Set(mine.map((r) => JSON.stringify(summarize(r.result, 0)))).size;
        if (distinct !== 1) mismatches.push(`concurrent evaluations disagreed (${distinct} distinct results)`);
        push(pc, `${s.id}-x${rounds}-concurrent`, mine[0].result, 0, [...new Set(mismatches)]);
      }
      continue;
    }
    for (const s of pc.scenarios) {
      const started = performance.now();
      const result = await evaluator.evaluate(refFor(registered, s.decision), s.facts);
      push(pc, s.id, result, performance.now() - started, checkExpectation(result, s.expect, {}));
    }
  }
  const ids = [...new Set(rows.map((r) => r.case))];
  return {
    cases: ids.length,
    scenarios: rows.length,
    pass: rows.filter((r) => r.pass).length,
    fail: rows.filter((r) => !r.pass).length,
    casesPassing: ids.filter((c) => rows.filter((r) => r.case === c).every((r) => r.pass)),
    rows,
  };
}

/** Full gate for one guarded engine identity ('owned' or 'floken-guarded'). */
export async function runGate(engine, { corpus = loadCorpus(), deadlineMs } = {}) {
  const evaluator = await createDecisionEvaluator({ engine, purpose: 'evidence', size: 2, ...(deadlineMs ? { deadlineMs } : {}) });
  const pool = await EvaluatorPool.start({ engine, purpose: 'evidence', size: 1, ...(deadlineMs ? { deadlineMs } : {}) });
  try {
    const tck = await runTckGated(pool, corpus);
    const edge = await runEdge(evaluator);
    const policy = await runPolicy(evaluator);
    // The gating subset must equal the recorded one (size and directories): a validator change that
    // silently narrows or widens the TCK subset fails the gate until it is re-recorded deliberately.
    const gatingMatchesRecorded = tck.gating.total === RECORDED_GATING.total && JSON.stringify(tck.gating.directories) === JSON.stringify(RECORDED_GATING.directories);
    tck.gating.matchesRecorded = gatingMatchesRecorded;
    const passed = gatingMatchesRecorded && tck.gating.fail === 0 && edge.fail === 0 && policy.fail === 0;
    return { engine, identity: evaluator.identity, passed, tck, edge, policy, boundary: { evaluator: evaluator.stats(), tckPool: pool.stats() } };
  } finally {
    await evaluator.close();
    await pool.close();
  }
}

/** Timing-free digest of every per-node and per-case result (determinism and time-zone independence). */
export async function gateDigest(gate) {
  const { createHash } = await import('node:crypto');
  const strip = (actual) => (actual && typeof actual === 'object' ? { ...actual, ms: undefined } : actual);
  const material = {
    tck: gate.tck.results.map((r) => [r.key, r.pass, r.status, r.outcome, r.value]),
    excluded: gate.tck.excluded.map((r) => [r.key, r.code]),
    edge: gate.edge.rows.map((r) => [r.id, r.pass, strip(r.actual)]),
    policy: gate.policy.rows.map((r) => [r.id, r.pass, strip(r.actual)]),
  };
  return createHash('sha256').update(JSON.stringify(material)).digest('hex');
}
