import assert from 'node:assert/strict';
import { test } from 'node:test';
import { denormalizeNamespaces, normalizeNamespaces } from '../src/dmn/namespaces.ts';
import { DMN_NAMESPACES, parseBpmn, parseDmn, writeBpmn, writeDmn } from '../src/index.ts';

const model = DMN_NAMESPACES['1.5'].model;
const dmn = (value) => `<definitions xmlns="${model}" name="m" namespace="urn:m">
  <decision id="d" name="${value}"><description>${value}</description><literalExpression><text>${value}</text></literalExpression></decision>
</definitions>`;
const bpmn = (value) => `<definitions xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL" targetNamespace="urn:m">
  <process id="p" name="${value}"><documentation>${value}</documentation>
    <scriptTask id="s"><script>${value}</script></scriptTask>
    <sequenceFlow sourceRef="s" targetRef="s"><conditionExpression>${value}</conditionExpression></sequenceFlow>
  </process>
</definitions>`;

test('numeric references above U+FFFF survive DMN and BPMN import', async () => {
  const refs = '&#x1F600;&#128512;';
  const expected = '😀😀';
  const [decision] = (await parseDmn(dmn(refs))).definitions.drgElements;
  const [process] = (await parseBpmn(bpmn(refs))).definitions.rootElements;
  for (const value of [decision.name, decision.description, decision.decisionLogic.text, process.name, process.documentation[0].text, process.flowElements[0].script]) {
    assert.equal(value, expected);
  }
  const literal = dmn('x').replace('>x</text>', `><!--&#0;--><![CDATA[${refs}]]></text>`);
  assert.equal((await parseDmn(literal)).definitions.drgElements[0].decisionLogic.text, refs);
});

test('namespace conversion changes only declarations on start tags', () => {
  const old = DMN_NAMESPACES['1.3'];
  for (const uri of [old.model, model]) {
    const content = ` xmlns='${uri}'`;
    const xml = (ns) => `<definitions name="a >${content}" xmlns = '${ns}'><!--${content}--><text>${content}<![CDATA[${content}]]></text></definitions>`;
    const normalized = normalizeNamespaces(xml(old.model));
    assert.equal(normalized.xml, xml(model));
    assert.deepEqual(normalized.modelVersions, ['1.3']);
    assert.equal(denormalizeNamespaces(xml(model), '1.3', old.dmndi), xml(old.model));
  }
});

test('DMN whitespace-only descriptions and expression text survive export', async () => {
  const { definitions } = await parseDmn(dmn('x'));
  const [decision] = definitions.drgElements;
  decision.description = '\t';
  decision.decisionLogic.text = '   ';
  const [again] = (await parseDmn(await writeDmn(definitions))).definitions.drgElements;
  assert.deepEqual([again.description, again.decisionLogic.text], ['\t', '   ']);
});

test('BPMN whitespace-only documentation, scripts and conditions survive export', async () => {
  const { definitions } = await parseBpmn(bpmn('x'));
  const [process] = definitions.rootElements;
  process.documentation[0].text = '   ';
  process.flowElements[0].script = '\t';
  process.flowElements[1].conditionExpression.body = ' ';
  const [again] = (await parseBpmn(await writeBpmn(definitions))).definitions.rootElements;
  assert.deepEqual([again.documentation[0].text, again.flowElements[0].script, again.flowElements[1].conditionExpression.body], ['   ', '\t', ' ']);
});

test('invalid numeric references are malformed in both readers', async () => {
  for (const ref of ['&#0;', '&#xD800;', '&#1114112;']) {
    await assert.rejects(parseDmn(dmn(ref)), (error) => error.diagnostics[0].code === 'dmn.interchange.not-well-formed');
    await assert.rejects(parseBpmn(bpmn(ref)), (error) => error.diagnostics[0].code === 'bpmn.interchange.parse');
  }
});
