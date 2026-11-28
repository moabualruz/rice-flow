// Interchange (review M4): canonical -> DMN 1.5 XML -> import keeps exactly the evaluated semantics, or the
// export is refused with a stable code naming what XML cannot carry. Registered XML is accepted for
// activation only as the exact deterministic export of a canonical release (same semantic hash).

import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateRelease, OWNED_CORE } from '../dist/evaluate.js';
import { compileDecisionModel, createDecisionEvaluator, ExportError, exportDmnXml, importDmnXml, OWNED_EVALUATOR, sanitizeFacts } from '../dist/index.js';
import { EDGE_CASES } from './tck/edge-cases.mjs';
import { input, lit, model, pin, table, xmlTable } from './tck/fixtures.mjs';
import { POLICY_CASES } from './tck/policy-cases.mjs';

const identity = { ...OWNED_EVALUATOR, implementationDigest: 'interchange' };
const run = (release, decision, facts) => {
  const sanitized = sanitizeFacts(facts);
  if (!sanitized.ok) return { sanitize: sanitized.diagnostics[0].code };
  const r = evaluateRelease({ release, decision, facts: sanitized.facts }, OWNED_CORE, identity);
  return { outcome: r.outcome, status: r.status, value: r.value, trace: r.trace.map((t) => [t.decisionId, t.status, t.selectedRule]), codes: r.diagnostics.map((d) => d.code) };
};

/** Canonical models with the facts that exercise them (policy scenarios and canonical edge cases). */
function corpus() {
  const out = [];
  for (const pc of POLICY_CASES) {
    if (pc.model !== undefined) out.push({ id: pc.id, model: pc.model, runs: (pc.scenarios ?? pc.concurrent).map((s) => [s.decision, s.facts]) });
    if (pc.restore !== undefined)
      out.push({ id: pc.id, model: pc.restore.original, runs: [['autonomous-spend', { grantCurrent: true, price: { amount: '400.00', currency: 'CAD' } }]] });
  }
  for (const edge of EDGE_CASES) {
    if (edge.model === undefined || edge.expect.rejected !== undefined || typeof edge.facts === 'function') continue;
    out.push({ id: edge.id, model: edge.model, runs: [[edge.decision, edge.facts]] });
  }
  return out;
}

const REFUSALS = new Set(['export.input-declaration', 'export.money-unsupported', 'export.time-zone']);

const outcomeXml = (out = '"deny"', def) =>
  xmlTable({
    hit: 'FIRST',
    inputs: [{ expr: 'x', typeRef: 'string' }],
    outputs: [{ name: 'outcome', typeRef: 'string', ...(def === undefined ? {} : { def }) }],
    rules: [{ id: 'r', in: [def === undefined ? '-' : '"blocked"'], out: [out] }],
    inputData: [
      { name: 'x', typeRef: 'string' },
      { name: 'requested', typeRef: 'string' },
    ],
  }).replace('<output id="out0"', '<output id="outcome"');

test('XML outcome naming rejects all four disposition bypass repros (D1, D2 and invalid outcome)', () => {
  for (const [label, xml] of [
    ['permit default', outcomeXml('"deny"', '"permit"')],
    ['fact reference', outcomeXml('requested')],
    ['null', outcomeXml('null')],
    ['invalid disposition', outcomeXml('"maybe"')],
  ]) {
    const imported = importDmnXml(xml.replace('name="outcome"', 'name="result"'));
    assert.equal(imported.status, 'rejected', label);
    assert.equal(
      imported.diagnostics.some((d) => d.code === 'outcome.ambiguous-column'),
      true,
      `${label} ${JSON.stringify(imported)}`,
    );
  }
});

test('XML output identity compiles to the named outcome key and rejects shadow, implied name and duplicate', () => {
  const valid = outcomeXml();
  assert.equal(importDmnXml(valid).status, 'valid');
  const generated = importDmnXml(valid.replace('id="outcome"', 'id="_decision_0_out0"'));
  assert.equal(generated.status, 'valid');
  assert.deepEqual(
    generated.release.decisions[0].outputs.map(({ id, name }) => [id, name]),
    [['outcome', 'outcome']],
  );
  assert.equal(run(generated.release, 'd', { x: 'a', requested: 'permit' }).outcome, 'deny');
  for (const [label, xml, code] of [
    ['implied decision name', valid.replace(' name="outcome"', ''), 'outcome.ambiguous-column'],
    [
      'shadow',
      valid
        .replace('<output id="outcome" name="outcome"', '<output id="outcome" name="shadow"')
        .replace('<rule id="r">', '<output id="other" name="outcome" typeRef="string"/><rule id="r">'),
      'outcome.ambiguous-column',
    ],
    ['duplicate', valid.replace('<rule id="r">', '<output id="outcome" name="outcome" typeRef="string"/><rule id="r">'), 'outcome.duplicate-column'],
  ]) {
    const imported = importDmnXml(xml);
    assert.equal(imported.status, 'rejected', label);
    assert.equal(
      imported.diagnostics.some((d) => d.code === code),
      true,
      `${label} ${JSON.stringify(imported)}`,
    );
  }
  for (const [xml, code] of [
    [outcomeXml('"deny"', '"permit"'), 'outcome.default-permit'],
    [outcomeXml('requested'), 'outcome.not-literal'],
    [outcomeXml('null'), 'outcome.not-literal'],
    [outcomeXml('"maybe"'), 'outcome.invalid'],
  ]) {
    const imported = importDmnXml(xml);
    assert.equal(imported.status, 'rejected');
    assert.equal(
      imported.diagnostics.some((d) => d.code === code),
      true,
      JSON.stringify(imported),
    );
  }
});

test('multiple named outcomes preserve unique XML identities and canonical evaluation on import', () => {
  const canonical = model('multiple-outcomes', {
    inputs: [input('b', 'boolean')],
    decisions: ['first', 'second'].map((id) =>
      table(id, {
        inputs: ['b'],
        outputs: [['outcome', 'enum']],
        rules: [[`${id}-r`, {}, { outcome: lit.enum('permit') }]],
        ...(id === 'second' ? { requires: ['first'] } : {}),
      }),
    ),
  });
  const compiled = compileDecisionModel(canonical, OWNED_EVALUATOR);
  assert.equal(compiled.status, 'valid');
  const xml = exportDmnXml(compiled.release).xml;
  const xmlOutputIds = [...xml.matchAll(/<output id="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(xmlOutputIds.length, 2);
  assert.equal(new Set(xmlOutputIds).size, 2);
  const imported = importDmnXml(xml);
  assert.equal(imported.status, 'valid', JSON.stringify(imported));
  assert.ok(imported.release.decisions.every((d) => d.outputs[0].id === 'outcome' && d.outputs[0].name === 'outcome'));
  assert.deepEqual(run(imported.release, 'second', { b: true }), run(compiled.release, 'second', { b: true }));
});

test('every canonical model either round-trips with identical evaluation or is refused with a named code', () => {
  const tally = { exported: 0, refused: {} };
  for (const entry of corpus()) {
    const compiled = compileDecisionModel(pin(entry.model, OWNED_EVALUATOR), OWNED_EVALUATOR);
    assert.equal(compiled.status, 'valid', entry.id);
    let xml;
    try {
      xml = exportDmnXml(compiled.release).xml;
    } catch (error) {
      assert.ok(error instanceof ExportError && REFUSALS.has(error.code), `${entry.id} ${error.message}`);
      const semantics =
        compiled.release.inputs.some((i) => !i.required || i.nullable || i.unknown !== 'hold' || i.type.kind === 'money' || i.type.kind === 'time-zone') ||
        compiled.release.decisions.some((d) => d.outputs.some((o) => o.type.kind === 'money' || o.type.kind === 'time-zone'));
      assert.ok(semantics, `${entry.id} was refused without carrying non-interchange semantics`);
      tally.refused[error.code] = (tally.refused[error.code] ?? 0) + 1;
      continue;
    }
    tally.exported++;
    const imported = importDmnXml(xml);
    assert.equal(imported.status, 'valid', `${entry.id} ${JSON.stringify(imported.diagnostics)}`);
    for (const [decision, facts] of entry.runs) assert.deepEqual(run(imported.release, decision, facts), run(compiled.release, decision, facts), `${entry.id} ${decision}`);
    assert.equal(exportDmnXml(imported.release).xml.length > 0, true);
  }
  assert.ok(tally.exported >= 20, JSON.stringify(tally));
  assert.ok(Object.keys(tally.refused).length >= 2, JSON.stringify(tally));
});

test('interchange XML binds to the canonical semantic hash; any other XML is refused for activation', async () => {
  const pc = POLICY_CASES.find((c) => c.id === 'PC03');
  const evaluator = await createDecisionEvaluator({ engine: 'owned', size: 1 });
  try {
    const model = pin(pc.model, evaluator.identity);
    const registered = evaluator.registerCanonical(model, '1.0.0');
    assert.equal(registered.role, 'activatable');
    const ref = { modelId: registered.modelId, release: '1.0.0', semanticHash: registered.semanticHash };
    const xml = exportDmnXml(compileDecisionModel(model, OWNED_EVALUATOR).release).xml;
    assert.deepEqual(evaluator.verifyDmnInterchange(xml, ref), { status: 'verified', ...ref });
    assert.equal(evaluator.verifyDmnInterchange(xml.replace('"federal-set"', '"qc-set"'), ref).diagnostics[0].code, 'release.interchange-mismatch');
    assert.equal(evaluator.verifyDmnInterchange(xml, { ...ref, semanticHash: '0'.repeat(64) }).diagnostics[0].code, 'release.hash-mismatch');
    const moneyModel = pin(POLICY_CASES.find((c) => c.id === 'PC14').model, evaluator.identity);
    const money = evaluator.registerCanonical(moneyModel, '1.0.0');
    assert.equal(
      evaluator.verifyDmnInterchange(xml, { modelId: money.modelId, release: '1.0.0', semanticHash: money.semanticHash }).diagnostics[0].code,
      'export.money-unsupported',
    );
  } finally {
    await evaluator.close();
  }
});
