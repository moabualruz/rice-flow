// U14 acceptance on the vendored real-world Camunda 7 corpus (PROVENANCE.json): every model ingests with only its listed
// diagnostics, converts through the real compiler (`compileCamunda`: the packages/bpmn compiler plus the fragment overlay)
// to IRs that pass `validateIr`, round trips through Camunda 7 export to the same fragments, and converts to Camunda 8 that
// re-ingests without errors. The two `.part.bpmn` files are single extension elements, not documents: the test wraps each
// in a service task inside a test-only definitions envelope. The `processes.xml` files are parsed as archive descriptors.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { validateIr } from '@moabualruz/rice-flow-bpmn';
import { compileJuel } from '@moabualruz/rice-flow-juel';
import {
  CAMUNDA_NS,
  compileCamunda,
  compileIngest,
  convertCamunda7ToCamunda8,
  exportCamunda7,
  ingestCamunda7,
  ingestCamunda8,
  juelConstant,
  parseProcessesXml,
} from '../dist/index.js';
import { feel, strip } from './feel-compiler.mjs';

const root = new URL('./fixtures/', import.meta.url);
const all = JSON.parse(readFileSync(new URL('PROVENANCE.json', root), 'utf8')).filter((p) => p.dialect === 'camunda7');
const models = all.filter((p) => /\.bpmn(20\.xml)?$/.test(p.file));

// The ADR defaults make delegates, expressions with side effects, connectors, listeners and scripts jobs for external
// workers; those warnings are the conversion working as designed and are not listed per file.
const JOBS = ['camunda7.delegate-job', 'camunda7.expression-job', 'camunda7.listener-job', 'camunda7.script-job', 'camunda7.connector-job'];

// file suffix -> [expected warning and error codes, reason]. Every other warning or error fails.
const SCRIPT =
  'an input parameter computed by a model-embedded script. It is never refused and never run (ADR 0001): it compiles to an unevaluable program that raises an incident when the mapping runs';
const EXPECTED = {
  'loan-granting.bpmn': [['camunda7.script-parameter'], `a JavaScript script, ${SCRIPT}`],
  'invokeRestService.bpmn': [['camunda7.script-parameter'], `a JavaScript script, ${SCRIPT}`],
  'InputOutputTest.testInputScriptValue.bpmn': [['camunda7.script-parameter'], `a Groovy script, ${SCRIPT}`],
  'inputOutput-nestedList.bpmn': [['camunda7.script-parameter'], `a Groovy script inside a nested list, ${SCRIPT}`],
  'TwitterDemoProcess.bpmn': [['camunda7.initiator'], 'camunda:initiator names the variable that receives the starting user id; kept as extension data and not set'],
  'camunda-7-to-8-migration__payment_process.bpmn': [
    ['camunda7.event-definition-variables'],
    'errorCodeVariable and errorMessageVariable on an error boundary event are kept as extension data and not set',
  ],
  'camunda-field-children.part.bpmn': [['camunda7.field-ambiguous'], 'the descriptor test field sets both a camunda:expression and a camunda:string child; the string is kept'],
  'camunda-testing-job-announcement-publication.bpmn': [
    ['camunda7.attribute-misplaced'],
    'camunda:historyTimeToLive on bpmn:definitions, where the descriptor does not define it; dropped (the process keeps its own)',
  ],
};

// file suffix -> [compile error codes the IR compiler reports for an ingest without errors, reason].
const COMPILE_EXPECTED = {
  'order-handling.bpmn': [['bpmn.timer.value'], 'needs IR timer cron support (U05/U06): a Quartz cron timeCycle (0/5 0/1 * 1/1 * ?), which the IR timer does not accept yet'],
  'loan-granting.bpmn': [['bpmn.timer.value'], 'needs IR timer cron support (U05/U06): a Quartz cron timeCycle (0/5 0/1 * 1/1 * ?), which the IR timer does not accept yet'],
};

const envelope = (inner) => `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:camunda="http://camunda.org/schema/1.0/bpmn" id="d" targetNamespace="urn:t">
<bpmn:process id="part" isExecutable="true"><bpmn:serviceTask id="t"${inner.startsWith('<camunda:field') ? ' camunda:class="org.example.Part"' : ''}><bpmn:extensionElements>${inner.replace(/^<\?xml[^>]*>/, '').replace(/ xmlns:camunda="[^"]*"/, '')}</bpmn:extensionElements></bpmn:serviceTask></bpmn:process></bpmn:definitions>`;

// Counts of camunda extension elements and attributes, by lower-cased local name, under every prefix bound to the
// Camunda 7 namespace. Independent of the reader: a regular expression over the text.
function camundaCounts(xml) {
  const prefixes = new Set(['camunda']);
  for (const [, prefix, uri] of xml.matchAll(/xmlns:([A-Za-z_][\w.-]*)="([^"]*)"/g)) if (uri === CAMUNDA_NS) prefixes.add(prefix);
  const counts = new Map();
  const add = (key) => counts.set(key, (counts.get(key) ?? 0) + 1);
  for (const prefix of prefixes) {
    for (const [, name] of xml.matchAll(new RegExp(`<${prefix}:([A-Za-z]+)`, 'g'))) add(`element:${name.toLowerCase()}`);
    for (const [, name] of xml.matchAll(new RegExp(`\\s${prefix}:([A-Za-z]+)=`, 'g'))) add(`attribute:${name.toLowerCase()}`);
    // The unprefixed value attributes of a field, which export writes for the `string` and `expression` children.
    for (const [tag] of xml.matchAll(new RegExp(`<${prefix}:field\\b[^>]*>`, 'g')))
      for (const [, name] of tag.matchAll(/\s(stringValue|string|expression)=/g)) add(`field:${name.toLowerCase()}`);
  }
  return counts;
}

// Export writes a few constructs under another name: the legacy `async` as `asyncBefore`, and the `camunda:string` and
// `camunda:expression` children of a field as attributes of the field.
const RENAMED = { 'attribute:async': 'attribute:asyncbefore', 'element:string': 'field:stringvalue', 'element:expression': 'field:expression' };

test('the corpus holds at least 20 Camunda 7 models', () => assert.ok(models.length >= 20, String(models.length)));

for (const entry of models) {
  test(`${entry.file} (${entry.repo}, ${entry.license}) converts, round trips and converts to Camunda 8`, async () => {
    const raw = readFileSync(new URL(entry.file, root), 'utf8');
    const xml = entry.file.endsWith('.part.bpmn') ? envelope(raw.trim()) : raw;
    const ingest = await ingestCamunda7(xml, { feel });
    const [codes, reason] = Object.entries(EXPECTED).find(([suffix]) => entry.file.endsWith(suffix))?.[1] ?? [[], ''];
    const seen = [...new Set(ingest.diagnostics.filter((d) => d.severity !== 'info' && !JOBS.includes(d.code)).map((d) => d.code))].sort();
    assert.deepEqual(seen, [...codes].sort(), reason);

    const converted = await compileIngest(xml, ingest, feel, compileCamunda);
    if (ingest.diagnostics.some((d) => d.severity === 'error')) assert.deepEqual(converted.irs, []);
    else {
      const [compileCodes, compileReason] = Object.entries(COMPILE_EXPECTED).find(([suffix]) => entry.file.endsWith(suffix))?.[1] ?? [[], ''];
      assert.deepEqual([...new Set(converted.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code))].sort(), [...compileCodes].sort(), compileReason);
      if (!compileCodes.length) assert.ok(converted.irs.length >= 1, 'no process compiled');
      for (const ir of converted.irs) {
        assert.deepEqual(validateIr(ir), [], ir.bpmnProcessId);
        assert.deepEqual(juelText(ir), [], ir.bpmnProcessId);
      }
      // Only the known IR gaps may be dropped: process listeners and extension data, root element extension data.
      const processes = new Set(converted.irs.map((ir) => ir.bpmnProcessId));
      const rootTypes = ['bpmn:Message', 'bpmn:Signal', 'bpmn:Error', 'bpmn:Escalation'];
      for (const d of compileCodes.length ? [] : converted.diagnostics.filter((x) => x.code === 'ir.fragment-dropped')) {
        const type = ingest.fragments.get(d.element)?.bpmnType;
        const allowed = processes.has(d.element) || rootTypes.includes(type) ? /^(listeners|extensions\.)/ : /^extensions\.modeler /;
        assert.match(d.message, allowed, `${d.element} (${type}): ${d.message}`);
      }
    }

    const exported = await exportCamunda7(ingest.definitions, 'camunda7', ingest.fragments);
    const again = await ingestCamunda7(exported.xml, { feel });
    assert.deepEqual(strip(again.fragments), strip(ingest.fragments));
    // Independent of the reader: every camunda element or attribute missing from the export is covered by a diagnostic.
    const before = camundaCounts(xml);
    const after = camundaCounts(exported.xml);
    const reported = [...ingest.diagnostics, ...exported.diagnostics].map((d) => d.message.toLowerCase()).join('\n');
    for (const [key, count] of before) {
      const kept = (after.get(key) ?? 0) + (RENAMED[key] ? (after.get(RENAMED[key]) ?? 0) - (before.get(RENAMED[key]) ?? 0) : 0);
      if (kept >= count) continue;
      const name = key.slice(key.indexOf(':') + 1);
      assert.ok(reported.includes(`camunda:${name}`), `camunda ${key} lost without a diagnostic (${count} to ${after.get(key) ?? 0})`);
    }

    const c8 = await convertCamunda7ToCamunda8(ingest, { feel });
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

// Every JUEL text in every Camunda 7 fixture (attributes, element bodies and CDATA, multi-line included) is accounted
// for by ingest: kept verbatim (carried JUEL, a raw string slot, job or extension data), named as a job type (delegate
// and listener expressions), or named in a diagnostic, and each one parses with rice-flow-juel (EL 2.2).
const ENTITIES = { '&gt;': '>', '&lt;': '<', '&amp;': '&', '&quot;': '"', '&#34;': '"', '&apos;': "'", '&#39;': "'" };
const decode = (text) => text.replace(/&(gt|lt|amp|quot|apos|#34|#39);/g, (m) => ENTITIES[m]);
function juelTexts(xml) {
  const out = [];
  for (const [, value] of xml.matchAll(/\s[\w:.-]+="([^"]*[$#]\{[^"]*)"/g)) out.push(decode(value));
  for (const [, value] of xml.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g)) if (/[$#]\{/.test(value)) out.push(value);
  for (const [, value] of xml.matchAll(/>([^<]*[$#]\{[^<]*)</g)) out.push(decode(value));
  return out.map((t) => t.trim());
}

test('every JUEL text in the Camunda 7 fixtures is accounted for by ingest', async () => {
  let total = 0;
  for (const entry of [...models, { file: '../owned/camunda7-all-extensions.bpmn' }]) {
    const raw = readFileSync(new URL(entry.file.startsWith('../') ? `camunda7/${entry.file}` : entry.file, root), 'utf8');
    const xml = entry.file.endsWith('.part.bpmn') ? envelope(raw.trim()) : raw;
    const ingest = await ingestCamunda7(xml, { feel });
    const kept = JSON.stringify(strip(ingest.fragments));
    const types = new Set([...ingest.fragments.values()].flatMap((fr) => [fr.binding?.type, ...(fr.listeners ?? []).map((l) => l.job.type)]).filter((t) => typeof t === 'string'));
    const messages = ingest.diagnostics.map((d) => d.message).join('\n');
    for (const text of juelTexts(xml)) {
      total++;
      const parsed = compileJuel(text);
      assert.equal(parsed.kind, 'juel', `${entry.file}: ${text}: ${JSON.stringify(parsed.diagnostics ?? null)}`);
      const name = /^[$#]\{([\s\S]*)\}$/.exec(text)?.[1].trim();
      assert.ok(
        kept.includes(JSON.stringify(text).slice(1, -1)) || juelConstant(text) !== undefined || (name !== undefined && types.has(name)) || messages.includes(text),
        `${entry.file}: ${text}`,
      );
    }
  }
  assert.ok(total >= 60, String(total));
});

// Every string in an IR outside job headers and extension data: none may still hold `${` or `#{` JUEL text.
function juelText(value, path = '') {
  if (typeof value === 'string') return /[$#]\{/.test(value) ? [path] : [];
  if (!value || typeof value !== 'object') return [];
  if (value.kind === 'juel' || value.kind === 'unevaluable') return [];
  return Object.entries(value).flatMap(([key, inner]) => (key === 'headers' || key === 'extensions' ? [] : juelText(inner, `${path}.${key}`)));
}
