// Camunda 7 process application archives and multipart deployments. The zip is built in the test (stored and deflated
// entries) so the reader is checked against the format, not against a fixture.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { parseProcessesXml, readCamunda7Archive, readCamunda7Deployment, readZip } from '../dist/index.js';
import { feel } from './feel-compiler.mjs';

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (bytes) => {
  let c = 0xffffffff;
  for (const b of bytes) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

function zip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text, deflate] of files) {
    const raw = typeof text === 'string' ? new TextEncoder().encode(text) : text;
    const data = deflate ? new Uint8Array(deflateRawSync(raw)) : raw;
    const nameBytes = new TextEncoder().encode(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(crc32(raw), 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const centralBytes = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, centralBytes, end]));
}

const process = (id, body = '') => `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:camunda="http://camunda.org/schema/1.0/bpmn" id="d" targetNamespace="urn:t">
<bpmn:process id="${id}" isExecutable="true">${body}</bpmn:process></bpmn:definitions>`;
const processesXml = (inner) => `<?xml version="1.0" encoding="UTF-8"?>
<process-application xmlns="http://www.camunda.org/schema/1.0/ProcessApplication">${inner}</process-application>`;

test('the zip reader reads stored and deflated entries and skips directories', () => {
  const entries = readZip(
    zip([
      ['a.txt', 'stored', false],
      ['dir/', '', false],
      ['dir/b.txt', 'deflated deflated deflated', true],
    ]),
  );
  assert.deepEqual(
    entries.map((e) => [e.name, new TextDecoder().decode(e.content)]),
    [
      ['a.txt', 'stored'],
      ['dir/b.txt', 'deflated deflated deflated'],
    ],
  );
  assert.throws(() => readZip(new Uint8Array([1, 2, 3])), /end of central directory/);
});

test('processes.xml: archives, resources and properties; an empty file is the default archive', () => {
  const archives = parseProcessesXml(
    processesXml(`<!-- a comment -->
  <process-archive name="loans" tenantId="t1"><process-engine>default</process-engine>
    <resource>bpmn/loan.bpmn</resource>
    <properties><property name="isDeleteUponUndeploy">false</property><property name="isScanForProcessDefinitions">false</property></properties>
  </process-archive>`),
  );
  assert.deepEqual(archives, [
    { name: 'loans', tenantId: 't1', processEngine: 'default', resources: ['bpmn/loan.bpmn'], properties: { isDeleteUponUndeploy: 'false', isScanForProcessDefinitions: 'false' } },
  ]);
  assert.deepEqual(parseProcessesXml(''), [{ resources: [], properties: {} }]);
  assert.throws(() => parseProcessesXml('<other/>'), /not a process application/);
});

test('a jar with declared resources and a war that scans its classpath both read their processes', async () => {
  const jar = await readCamunda7Archive(
    zip([
      [
        'META-INF/processes.xml',
        processesXml(
          '<process-archive name="a"><resource>loan.bpmn</resource><resource>missing.bpmn</resource><properties><property name="isScanForProcessDefinitions">false</property></properties></process-archive>',
        ),
        true,
      ],
      ['loan.bpmn', process('loan', '<bpmn:serviceTask id="t" camunda:type="external" camunda:topic="score" />'), true],
      ['other.bpmn', process('other'), false],
    ]),
    { feel },
  );
  assert.deepEqual(jar.archives[0].resources, ['loan.bpmn']);
  assert.deepEqual(jar.archives[0].bundle.processes[0].processIds, ['loan']);
  assert.ok(jar.diagnostics.some((d) => d.code === 'camunda7.archive-resource-missing'));

  const war = await readCamunda7Archive(
    zip([
      ['WEB-INF/classes/META-INF/processes.xml', '', false],
      ['WEB-INF/classes/a.bpmn20.xml', process('a'), true],
      ['WEB-INF/classes/b.dmn', '<definitions xmlns="https://www.omg.org/spec/DMN/20191111/MODEL/" id="x"><decision id="risk" /></definitions>', true],
      ['WEB-INF/classes/logo.png', new Uint8Array([1]), false],
      ['index.html', '<html/>', false],
    ]),
    { feel },
  );
  assert.deepEqual(war.archives[0].resources, ['a.bpmn20.xml', 'b.dmn']);
  assert.deepEqual(war.archives[0].bundle.decisions[0].decisionIds, ['risk']);
});

test('an archive without processes.xml or that is not a zip is an error', async () => {
  const none = await readCamunda7Archive(zip([['a.bpmn', process('a'), false]]), { feel });
  assert.ok(none.diagnostics.some((d) => d.code === 'camunda7.processes-xml-missing'));
  const bad = await readCamunda7Archive(new Uint8Array(10), { feel });
  assert.ok(bad.diagnostics.some((d) => d.code === 'camunda7.archive-invalid'));
});

test('a Camunda 7 multipart deployment reads with the shared bundle checks', async () => {
  const fixtures = new URL('./fixtures/camunda7/', import.meta.url);
  const read = (name) => ({ name, content: readFileSync(new URL(name, fixtures), 'utf8') });
  const bundle = await readCamunda7Deployment(
    [read('camunda__camunda-bpm-platform__invoice.v2.bpmn'), read('camunda__camunda-bpm-platform__reviewInvoice.bpmn'), { name: 'dup.bpmn', content: process('invoice') }],
    { feel },
  );
  assert.ok(bundle.diagnostics.some((d) => d.code === 'bundle.duplicate-process-id'));
  assert.ok(bundle.processes.length === 3);
});

test('processes.xml reads CDATA and numeric references once', async () => {
  const xml = processesXml(
    '<process-archive name="&#65;&#x42;"><property name="isScanForProcessDefinitions"><![CDATA[false]]></property>' +
      '<resource>&#x61;&#98;<![CDATA[<!--text-->&amp;&#65;</resource>]]>&amp;#65;</resource></process-archive>',
  );
  const [archive] = parseProcessesXml(xml);
  assert.equal(archive.properties.isScanForProcessDefinitions, 'false');
  assert.equal(archive.name, 'AB');
  assert.deepEqual(archive.resources, ['ab<!--text-->&amp;&#65;</resource>&#65;']);
  const result = await readCamunda7Archive(
    zip([
      ['META-INF/processes.xml', xml],
      ['extra.bpmn', process('extra')],
    ]),
    { feel },
  );
  assert.deepEqual(result.archives[0].resources, []);
});

test('processes.xml rejects invalid character references', () => {
  for (const ref of ['&#0;', '&#xD800;', '&#x110000;', '&#xFFFE;', '&#12x;', '&#x;', '&#65']) {
    assert.throws(() => parseProcessesXml(processesXml(`<process-archive><resource>${ref}</resource></process-archive>`)), /character reference/);
  }
  assert.throws(() => parseProcessesXml('<process-application version="&#0;"/>'), /character reference/);
});

test('the zip reader checks the central CRC for each file', () => {
  for (const deflate of [false, true]) {
    const bytes = zip([['file.txt', 'data', deflate]]);
    const central = Buffer.from(bytes).readUInt32LE(bytes.length - 6);
    bytes[central + 16] ^= 1;
    assert.throws(() => readZip(bytes), /file\.txt.*CRC/);
  }
});

test('the zip reader rejects invalid UTF-8 names with or without the flag', () => {
  for (const flags of [0x800, 0]) {
    const bytes = zip([['x', 'data']]);
    const view = Buffer.from(bytes.buffer);
    const central = view.readUInt32LE(bytes.length - 6);
    view.writeUInt16LE(flags, 6);
    view.writeUInt16LE(flags, central + 8);
    bytes[30] = bytes[central + 46] = 0xff;
    assert.throws(() => readZip(bytes), /utf-8/i);
  }
});

test('the zip reader rejects duplicate names', () => {
  assert.throws(
    () =>
      readZip(
        zip([
          ['a', 'one'],
          ['a', 'two'],
        ]),
      ),
    /duplicate.*a/,
  );
});
