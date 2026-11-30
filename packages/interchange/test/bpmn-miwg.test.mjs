// Gate G2 (plan, ADR 0001 section 12 and its G2 open decision): every BPMN MIWG reference model reads, writes back with no
// semantic difference beyond the reviewed known losses, is a fixed point on a second round trip, and compiles to the IR or
// to a pinned list of expression-class and value-class diagnostics. Any structure-class code, unreviewed loss, drift from
// the manifest or altered corpus fails.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { decodeXml, parseBpmn, writeBpmn } from '../src/bpmn/index.ts';
import { observe } from './miwg/observe.mjs';
import { CORPUS_DIR, referenceModels, verifyCorpus } from './miwg/vendor-corpus.mjs';
import { xmlDiff } from './miwg/xml-semantic.mjs';

const manifest = JSON.parse(readFileSync(new URL('./miwg/manifest.json', import.meta.url), 'utf8'));
const models = referenceModels();
/** Processes whose only refusal is JUEL with no JUEL compiler yet (rice-flow-juel, U14). */
const PENDING_JUEL = new Set(['Reference/C.1.0.bpmn#bpmn-miwg-test-case-c.1.0']);

test('the vendored MIWG corpus matches its provenance at the pinned commit', () => {
  assert.deepEqual(verifyCorpus(), []);
  assert.equal(models.length, 22);
});

test('the manifest covers exactly the reference models, and every known loss has a reviewed reason', () => {
  assert.deepEqual(Object.keys(manifest).sort(), models);
  for (const [file, entry] of Object.entries(manifest)) for (const loss of entry.knownLosses) assert.ok(loss.reason && loss.reason !== 'UNREVIEWED', `${file}: ${loss.diff}`);
});

for (const file of models) {
  test(`G2 ${file}: reads, round trips, is a fixed point and compiles as pinned`, async () => {
    const pinned = manifest[file];
    const observed = await observe(file);
    assert.equal(observed.encoding, pinned.encoding);
    assert.deepEqual(observed.readerWarnings, pinned.readerWarnings);
    assert.deepEqual(
      observed.losses,
      pinned.knownLosses.map((loss) => loss.diff),
    );
    assert.equal(observed.idempotent, true, 'the export is a fixed point of read then write');
    assert.deepEqual(observed.secondReadWarnings, []);
    assert.equal(observed.hashStable, true, 'a separate parse compiles to the same IR hashes');
    assert.deepEqual(observed.processes, pinned.processes);
    // ADR 0001 ruling 2026-12-01: every process compiles. The only exception is a process waiting for the JUEL compiler
    // (rice-flow-juel, owned by U14): its only errors are `bpmn.expression.language` and the manifest names it in
    // PENDING_JUEL, so the exception disappears the day JUEL is injected.
    for (const [id, result] of Object.entries(observed.processes)) {
      if (result.compile === 'ir') continue;
      assert.ok(PENDING_JUEL.has(`${file}#${id}`), `${file} ${id} does not compile: ${result.compile.join(', ')}`);
      for (const entry of result.compile) assert.match(entry, /^bpmn\.expression\.language@/, `${file} ${id}: ${entry}`);
    }
  });
}

test('the semantic comparison is not vacuous: it detects a removed element, a changed attribute and changed text', async () => {
  const original = decodeXml(readFileSync(`${CORPUS_DIR}/Reference/C.9.1.bpmn`)).text;
  const exported = await writeBpmn((await parseBpmn(original)).definitions);
  assert.deepEqual(xmlDiff(original, exported), []);
  const firstTask = /<(\w+:)?userTask\b[^>]*\/>|<(\w+:)?userTask\b[\s\S]*?<\/(\w+:)?userTask>/.exec(exported)?.[0];
  assert.ok(firstTask);
  assert.ok(xmlDiff(original, exported.replace(firstTask, '')).length > 0);
  assert.ok(xmlDiff(original, exported.replace(/name="([^"]+)"/, 'name="$1 changed"')).length > 0);
  assert.ok(xmlDiff('<a xmlns="urn:x"><c>x &gt; 1</c></a>', '<a xmlns="urn:x"><c>x &gt; 2</c></a>').length > 0);
  assert.deepEqual(xmlDiff('<p:a xmlns:p="urn:x" b="72.0"><p:c>x</p:c><p:d/></p:a>', '<a xmlns="urn:x" b="72"><d/><c><![CDATA[x]]></c></a>'), []);
});

test('carriage returns and tabs in values survive the writer', async () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?><definitions xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL" id="d" targetNamespace="urn:t"><process id="p" name="a&#13;&#10;b&#9;c"/></definitions>`;
  const exported = await writeBpmn((await parseBpmn(xml)).definitions);
  assert.deepEqual(xmlDiff(xml, exported), []);
  assert.equal((await parseBpmn(exported)).definitions.rootElements[0].name, 'a\r\nb\tc');
});

test('the reader decodes declared encodings, hashes the given bytes and refuses what it cannot read', async () => {
  const latin1 = Uint8Array.from(
    [...'<?xml version="1.0" encoding="ISO-8859-1"?><definitions xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL" id="d" targetNamespace="urn:t"><process id="p" name="caf']
      .map((c) => c.charCodeAt(0))
      .concat(
        [0xe9],
        [...'"/></definitions>'].map((c) => c.charCodeAt(0)),
      ),
  );
  const parsed = await parseBpmn(latin1);
  assert.equal(parsed.encoding, 'ISO-8859-1');
  assert.equal(parsed.definitions.rootElements[0].name, 'café');
  assert.match(parsed.resourceSha256, /^[0-9a-f]{64}$/);
  await assert.rejects(parseBpmn('<definitions'), (error) => error.name === 'BpmnInterchangeError' && error.diagnostics[0].code === 'bpmn.interchange.parse');
  await assert.rejects(parseBpmn('<?xml version="1.0"?><dmn:definitions xmlns:dmn="https://www.omg.org/spec/DMN/20191111/MODEL/" id="d"/>'), (error) =>
    ['bpmn.interchange.parse', 'bpmn.interchange.not-definitions'].includes(error.diagnostics[0].code),
  );
  await assert.rejects(
    parseBpmn(Uint8Array.from([0x3c, 0x3f, 0x78, 0x6d, 0x6c, 0x20, ...[...'encoding="x-unknown"?><a/>'].map((c) => c.charCodeAt(0))])),
    (error) => error.diagnostics[0].code === 'bpmn.interchange.encoding',
  );
});

test('carriage returns, tabs and markup characters in body text survive the writer exactly', async () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?><definitions xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL" id="d" targetNamespace="urn:t"><process id="p"><scriptTask id="t" scriptFormat="js"><script>a&#9;&lt;b&#13;&#10;&amp;c</script></scriptTask></process></definitions>`;
  const exported = await writeBpmn((await parseBpmn(xml)).definitions);
  assert.equal((await parseBpmn(exported)).definitions.rootElements[0].flowElements[0].script, 'a\t<b\r\n&c');
  assert.deepEqual(xmlDiff(xml, exported), []);
  assert.ok(xmlDiff(xml, exported.replace('&#9;', ' ')).length > 0);
  const cdata = xml.replace('a&#9;&lt;b&#13;&#10;&amp;c', '<![CDATA[x &amp; <y>]]>');
  assert.deepEqual(xmlDiff(cdata, await writeBpmn((await parseBpmn(cdata)).definitions)), []);
});

test('G2 compile count: every MIWG process compiles to the IR except those pending the JUEL compiler', () => {
  const processes = Object.entries(manifest).flatMap(([file, entry]) => Object.entries(entry.processes).map(([id, result]) => ({ key: `${file}#${id}`, result })));
  assert.equal(processes.length, 39);
  const refused = processes.filter((entry) => entry.result.compile !== 'ir').map((entry) => entry.key);
  assert.deepEqual(refused, [...PENDING_JUEL]);
});
