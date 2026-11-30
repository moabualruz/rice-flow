// U14 acceptance on the vendored real-world Camunda 7 corpus (PROVENANCE.json): every model ingests with only its listed
// diagnostics, converts through the IR compiler seam with `validateIr` (when it has no error), round trips through
// Camunda 7 export to the same fragments, and converts to Camunda 8 that re-ingests without errors. The two `.part.bpmn`
// files are single extension elements, not documents: the test wraps each in a service task inside a test-only
// definitions envelope. The `processes.xml` files are parsed as archive descriptors.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { validateIr } from '@moabualruz/rice-flow-bpmn';
import { compileIngest, convertCamunda7ToCamunda8, exportCamunda7, ingestCamunda7, ingestCamunda8, parseProcessesXml } from '../dist/index.js';
import { fakeCompile } from './fake-compiler.mjs';
import { feel, strip } from './feel-compiler.mjs';

const root = new URL('./fixtures/', import.meta.url);
const all = JSON.parse(readFileSync(new URL('PROVENANCE.json', root), 'utf8')).filter((p) => p.dialect === 'camunda7');
const models = all.filter((p) => /\.bpmn(20\.xml)?$/.test(p.file));

// Diagnostics a file is expected to produce (warnings and errors), with the reason. The ADR defaults make delegates,
// expressions with side effects, connectors, listeners and scripts jobs for external workers (warnings).
const JOBS = ['camunda7.delegate-job', 'camunda7.expression-job', 'camunda7.listener-job', 'camunda7.script-job', 'camunda7.connector-job'];
const EXPECTED = {};

const envelope = (inner) => `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:camunda="http://camunda.org/schema/1.0/bpmn" id="d" targetNamespace="urn:t">
<bpmn:process id="part" isExecutable="true"><bpmn:serviceTask id="t"${inner.startsWith('<camunda:field') ? ' camunda:class="org.example.Part"' : ''}><bpmn:extensionElements>${inner.replace(/^<\?xml[^>]*>/, '').replace(/ xmlns:camunda="[^"]*"/, '')}</bpmn:extensionElements></bpmn:serviceTask></bpmn:process></bpmn:definitions>`;

test('the corpus holds at least 20 Camunda 7 models', () => assert.ok(models.length >= 20, String(models.length)));

for (const entry of models) {
  test(`${entry.file} (${entry.repo}, ${entry.license}) converts, round trips and converts to Camunda 8`, async () => {
    const raw = readFileSync(new URL(entry.file, root), 'utf8');
    const xml = entry.file.endsWith('.part.bpmn') ? envelope(raw.trim()) : raw;
    const ingest = await ingestCamunda7(xml, { feel });
    const [codes, reason] = Object.entries(EXPECTED).find(([suffix]) => entry.file.endsWith(suffix))?.[1] ?? [[], ''];
    const seen = [...new Set(ingest.diagnostics.filter((d) => d.severity !== 'info' && !JOBS.includes(d.code)).map((d) => d.code))].sort();
    assert.deepEqual(seen, [...codes].sort(), reason);

    const converted = compileIngest(xml, ingest, feel, fakeCompile);
    if (ingest.diagnostics.some((d) => d.severity === 'error')) assert.deepEqual(converted.irs, []);
    else for (const ir of converted.irs) assert.deepEqual(validateIr(ir), [], ir.bpmnProcessId);

    const exported = await exportCamunda7(ingest.definitions, 'camunda7', ingest.fragments);
    const again = await ingestCamunda7(exported.xml, { feel });
    assert.deepEqual(strip(again.fragments), strip(ingest.fragments));

    const c8 = await convertCamunda7ToCamunda8(ingest);
    const c8ingest = await ingestCamunda8(c8.xml, { feel });
    assert.deepEqual(
      c8ingest.diagnostics.filter((d) => d.severity === 'error'),
      [],
    );
  });
}

test('the corpus processes.xml files parse as archive descriptors', () => {
  for (const entry of all.filter((p) => p.file.endsWith('processes.xml'))) {
    const archives = parseProcessesXml(readFileSync(new URL(entry.file, root), 'utf8'));
    assert.ok(archives.length >= 1, entry.file);
  }
  const platform = parseProcessesXml(readFileSync(new URL('camunda7/camunda__camunda-bpm-platform__processes.xml', root), 'utf8'));
  assert.deepEqual(platform[0].resources, ['invoice.v2.bpmn', 'invoiceBusinessDecisions.dmn']);
  assert.equal(platform[0].properties.isScanForProcessDefinitions, 'false');
});
