// The IR seam: ingest, compile through BpmnCompile, read the IR back into fragments and export. The compiler here is the
// test stand-in for packages/bpmn; running the IR on the token engine waits for packages/bpmn-runtime (plan unit U07).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { validateIr } from '@moabualruz/rice-flow-bpmn';
import { compileIngest, exportCamunda8, fragmentsFromIr, ingestCamunda8, resourceSha256 } from '../dist/index.js';
import { fakeCompile } from './fake-compiler.mjs';
import { feel, strip } from './feel-compiler.mjs';

const owned = readFileSync(new URL('./fixtures/owned/camunda8-all-extensions.bpmn', import.meta.url), 'utf8');

test('a Camunda 8 model converts to an IR whose task bindings come from the zeebe extensions', async () => {
  const ingest = await ingestCamunda8(owned, { feel });
  const { irs, diagnostics } = compileIngest(owned, ingest, feel, fakeCompile);
  assert.deepEqual(
    diagnostics.filter((d) => d.severity === 'error'),
    [],
  );
  // The known IR gaps, reported rather than dropped: process listeners and extension data, root element extension data.
  assert.deepEqual(
    diagnostics
      .filter((d) => d.code === 'ir.fragment-dropped')
      .map((d) => `${d.element} ${d.message.split(' ')[0]}`)
      .sort(),
    ['all-extensions extensions.properties', 'all-extensions extensions.userTaskForms', 'all-extensions listeners', 'msg extensions.modeler'],
  );
  assert.equal(irs.length, 1);
  const [ir] = irs;
  assert.deepEqual(validateIr(ir), []);
  assert.equal(ir.source.format, 'camunda8');
  assert.equal(ir.source.resourceSha256, resourceSha256(owned));
  const charge = strip(ir.elements.find((e) => e.id === 'charge'));
  assert.deepEqual(charge.binding.type, { feel: '"charge-" + region' });
  assert.equal(charge.taskType, 'service');
  assert.deepEqual(strip(ir.flows.find((f) => f.id === 'toApprove').condition), { feel: 'amount > 1000' });
});

test('ingest errors stop the conversion before the compiler runs', async () => {
  const bad = owned.replace('type="item-worker"', 'type="=item +"');
  const ingest = await ingestCamunda8(bad, { feel });
  const result = compileIngest(bad, ingest, feel, () => assert.fail('compiler must not run'));
  assert.deepEqual(result.irs, []);
  assert.ok(result.diagnostics.some((d) => d.code === 'camunda8.feel-invalid'));
});

test('an IR exports to Camunda 8 and re-ingests to the same task, call and flow fragments', async () => {
  const ingest = await ingestCamunda8(owned, { feel });
  const [ir] = compileIngest(owned, ingest, feel, fakeCompile).irs;
  const fromIr = fragmentsFromIr(ir);
  const exported = await exportCamunda8(ingest.definitions, 'camunda8', fromIr);
  assert.deepEqual(exported.diagnostics, []);
  const again = await ingestCamunda8(exported.xml, { feel });
  // Every fragment comes back except the reported gap fields.
  const gaps = { 'all-extensions': ['listeners', 'properties', 'userTaskForms'], msg: ['modeler'] };
  for (const [id, fragment] of ingest.fragments) {
    const { bpmnType: _a, ...expected } = strip(fragment);
    for (const field of gaps[id] ?? []) {
      if (field === 'listeners') delete expected.listeners;
      else delete expected.extensions?.[field];
    }
    if (expected.extensions && !Object.keys(expected.extensions).length) delete expected.extensions;
    const { bpmnType: _b, ...actual } = strip(again.fragments.get(id) ?? { element: id });
    assert.deepEqual(actual, expected, id);
  }
});
