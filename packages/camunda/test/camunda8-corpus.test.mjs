// U13 acceptance on the vendored real-world Camunda 8 corpus (PROVENANCE.json): every model converts (ingest, then the IR
// compiler seam, then `validateIr`) and exports with a round trip to the same fragments. Expected diagnostics are listed
// per file with the reason; any other warning or error fails.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { validateIr } from '@moabualruz/rice-flow-bpmn';
import { compileIngest, exportCamunda8, ingestCamunda8, readCamunda8Bundle } from '../dist/index.js';
import { fakeCompile } from './fake-compiler.mjs';
import { feel, strip } from './feel-compiler.mjs';

const root = new URL('./fixtures/', import.meta.url);
const corpus = JSON.parse(readFileSync(new URL('PROVENANCE.json', root), 'utf8')).filter((p) => p.dialect === 'camunda8' && p.file.endsWith('.bpmn'));

// file suffix -> [expected codes, reason]
const EXPECTED = {
  'MultiInstanceProps.bpmn': [['camunda8.multi-instance-input-missing'], 'an editor test model with deliberately incomplete multi-instance activities'],
  'TaskListenerProps.bpmn': [['camunda8.xml-invalid', 'camunda8.extension-misplaced'], 'an editor test model with an unresolved reference and task listeners on a gateway'],
  'send-email.bpmn': [['camunda8.user-task-job-type'], 'an older model that gives its user task a job type'],
  'converted-c8-payment_process.bpmn': [['camunda8.foreign-extension'], 'migration tool conversion:message annotations, reported and dropped'],
  'camunda-7-to-8-migration__process.bpmn': [['camunda8.foreign-extension'], 'migration tool conversion:message annotations, reported and dropped'],
  'ai-agent-chat-with-tools.bpmn': [['camunda8.ad-hoc-output', 'camunda8.agent-definition'], 'agent orchestration is kept as extension data, not executed'],
};

const PARENT = {
  header: 'taskheaders',
  input: 'iomapping',
  output: 'iomapping',
  property: 'properties',
  executionlistener: 'executionlisteners',
  tasklistener: 'tasklisteners',
  linkedresource: 'linkedresources',
};
function zeebeCounts(xml) {
  const counts = new Map();
  for (const [, name] of xml.matchAll(/<zeebe:([A-Za-z]+)/g)) counts.set(name.toLowerCase(), (counts.get(name.toLowerCase()) ?? 0) + 1);
  return counts;
}

test('the corpus holds at least 20 Camunda 8 models', () => assert.ok(corpus.length >= 20, String(corpus.length)));

for (const entry of corpus) {
  test(`${entry.file} (${entry.repo}, ${entry.license}) converts and round trips`, async () => {
    const xml = readFileSync(new URL(entry.file, root), 'utf8');
    const ingest = await ingestCamunda8(xml, { feel });
    const [codes, reason] = Object.entries(EXPECTED).find(([suffix]) => entry.file.endsWith(suffix))?.[1] ?? [[], ''];
    const seen = [...new Set(ingest.diagnostics.filter((d) => d.severity !== 'info').map((d) => d.code))].sort();
    assert.deepEqual(seen, [...codes].sort(), reason);
    const converted = compileIngest(xml, ingest, feel, fakeCompile);
    if (ingest.diagnostics.some((d) => d.severity === 'error')) assert.deepEqual(converted.irs, []);
    else {
      assert.ok(converted.irs.length >= 1);
      for (const ir of converted.irs) assert.deepEqual(validateIr(ir), [], ir.bpmnProcessId);
      // Only the known IR gaps may be dropped: process listeners and extension data, root element extension data.
      const processes = new Set(converted.irs.map((ir) => ir.bpmnProcessId));
      const rootTypes = ['bpmn:Message', 'bpmn:Signal', 'bpmn:Error', 'bpmn:Escalation'];
      for (const d of converted.diagnostics.filter((x) => x.code === 'ir.fragment-dropped')) {
        const type = ingest.fragments.get(d.element)?.bpmnType;
        // An ad hoc subprocess job (the Camunda 8 agent implementation) has no IR binding field yet.
        const allowed =
          processes.has(d.element) || rootTypes.includes(type) ? /^(listeners|extensions\.)/ : type === 'bpmn:AdHocSubProcess' ? /^binding / : /^extensions\.modeler /;
        assert.match(d.message, allowed, `${d.element} (${type}): ${d.message}`);
      }
    }
    const exported = await exportCamunda8(ingest.definitions, 'camunda8', ingest.fragments);
    const again = await ingestCamunda8(exported.xml, { feel });
    assert.deepEqual(strip(again.fragments), strip(ingest.fragments));
    // Independent of the reader: every zeebe element missing from the export is covered by a diagnostic.
    const before = zeebeCounts(xml);
    const after = zeebeCounts(exported.xml);
    const reported = ingest.diagnostics.map((d) => d.message.toLowerCase()).join('\n');
    for (const [type, count] of before) {
      if ((after.get(type) ?? 0) >= count) continue;
      const names = [type, PARENT[type]].filter(Boolean).map((n) => `zeebe:${n}`);
      assert.ok(
        names.some((n) => reported.includes(n)),
        `zeebe:${type} lost without a diagnostic (${count} to ${after.get(type) ?? 0})`,
      );
    }
    for (const [type, count] of after) assert.ok(count <= (before.get(type) ?? 0), `zeebe:${type} appeared in the export`);
  });
}

test('a get-started bundle with its Camunda Forms reads cleanly', async () => {
  const read = (name) => ({ name, content: readFileSync(new URL(`camunda8/${name}`, root), 'utf8') });
  const bundle = await readCamunda8Bundle(
    [
      read('camunda__camunda-platform-get-started__send-email.bpmn'),
      read('camunda__camunda-platform-get-started__enter-email-message.form'),
      read('camunda__camunda-modeler__invoice.form'),
    ],
    { feel },
  );
  assert.deepEqual(
    bundle.diagnostics.filter((d) => d.severity === 'error'),
    [],
  );
  assert.deepEqual(bundle.forms.map((f) => f.formId).sort(), ['default1', 'invoice-form']);
});
