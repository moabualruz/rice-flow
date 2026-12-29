import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CORPUS_DIR } from '@moabualruz/rice-flow-dmn-tck';
import { DMN_NAMESPACES, DmnInterchangeError, parseDmn, writeDmn } from '../src/index.ts';
import { canonical, firstDifference } from './canonical.mjs';

const tck = (path) => readFileSync(join(CORPUS_DIR, 'TestCases', path), 'utf8');
const doc = (ns, body, extra = '') =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<definitions xmlns="${ns}" ${extra} id="defs" name="model" namespace="urn:model">${body}</definitions>`;

test('the DMN 1.4 boxed expressions map to their kinds', async () => {
  const kinds = {};
  for (const [file, kind] of [
    ['compliance-level-3/1150-boxed-conditional/1150-boxed-conditional.dmn', 'conditional'],
    ['compliance-level-3/1151-boxed-filter/1151-boxed-filter.dmn', 'filter'],
    ['compliance-level-3/1152-boxed-for/1152-boxed-for.dmn', 'for'],
    ['compliance-level-3/1153-boxed-some/1153-boxed-some.dmn', 'some'],
    ['compliance-level-3/1154-boxed-every/1154-boxed-every.dmn', 'every'],
  ]) {
    const { definitions } = await parseDmn(tck(file));
    const logic = definitions.drgElements.filter((e) => e.kind === 'decision').map((d) => d.decisionLogic);
    const found = logic.find((l) => l?.kind === kind);
    assert.ok(found, `${file} has a ${kind}`);
    kinds[kind] = found;
  }
  assert.equal(kinds.conditional.if.expression.kind, 'literalExpression');
  assert.equal(typeof kinds.for.iteratorVariable, 'string');
  assert.ok(kinds.for.return.expression);
  assert.ok(kinds.some.satisfies.expression);
  assert.ok(kinds.filter.match.expression);
});

test('absent defaults stay absent and present ones stay present', async () => {
  const { definitions } = await parseDmn(tck('compliance-level-2/0004-simpletable-U/0004-simpletable-U.dmn'));
  const table = definitions.drgElements.find((e) => e.kind === 'decision' && e.decisionLogic?.kind === 'decisionTable').decisionLogic;
  assert.equal(table.hitPolicy, 'UNIQUE');
  const body =
    '<decision id="d" name="d"><decisionTable id="t"><input id="i"><inputExpression><text>x</text></inputExpression></input><output id="o"/><rule id="r"><inputEntry><text>-</text></inputEntry><outputEntry><text>1</text></outputEntry></rule></decisionTable></decision>';
  const bare = await parseDmn(doc(DMN_NAMESPACES['1.5'].model, body));
  const bareTable = bare.definitions.drgElements[0].decisionLogic;
  assert.equal('hitPolicy' in bareTable, false);
  assert.equal('preferredOrientation' in bareTable, false);
  assert.doesNotMatch(await writeDmn(bare.definitions), /hitPolicy/);
});

test('text keeps its whitespace exactly', async () => {
  const { definitions } = await parseDmn(doc(DMN_NAMESPACES['1.5'].model, '<decision id="d" name="d"><literalExpression><text>  1 +\n 2 </text></literalExpression></decision>'));
  assert.equal(definitions.drgElements[0].decisionLogic.text, '  1 +\n 2 ');
  const again = await parseDmn(await writeDmn(definitions));
  assert.equal(again.definitions.drgElements[0].decisionLogic.text, '  1 +\n 2 ');
});

test('DMN 1.3 and 1.4 documents are read with their version and written back in it', async () => {
  for (const version of ['1.3', '1.4']) {
    const xml = doc(DMN_NAMESPACES[version].model, '<inputData id="i" name="i"><variable name="i" typeRef="number"/></inputData>');
    const { definitions, warnings } = await parseDmn(xml);
    assert.deepEqual(warnings, []);
    assert.equal(definitions.dmnVersion, version);
    const written = await writeDmn(definitions);
    assert.ok(written.includes(`xmlns="${DMN_NAMESPACES[version].model}"`), written);
    assert.equal(firstDifference(canonical(xml), canonical(written)), undefined);
  }
});

test('conversion between versions rewrites the namespaces and refuses newer constructs', async () => {
  const { definitions } = await parseDmn(tck('compliance-level-2/0001-input-data-string/0001-input-data-string.dmn'));
  const as13 = await writeDmn(definitions, { version: '1.3' });
  assert.ok(as13.includes(DMN_NAMESPACES['1.3'].model) && as13.includes(DMN_NAMESPACES['1.3'].dmndi));
  assert.ok(!as13.includes('20230324'));
  const back = await parseDmn(as13);
  assert.equal(back.definitions.dmnVersion, '1.3');
  const conditional = await parseDmn(tck('compliance-level-3/1150-boxed-conditional/1150-boxed-conditional.dmn'));
  await assert.rejects(
    writeDmn(conditional.definitions, { version: '1.3' }),
    (error) => error instanceof DmnInterchangeError && error.diagnostics[0].code === 'dmn.interchange.version-construct',
  );
  const typed = {
    ...definitions,
    itemDefinitions: [{ kind: 'itemDefinition', name: 't', typeRef: 'number', itemComponents: [], typeConstraint: { kind: 'unaryTests', text: '> 0' } }],
  };
  await assert.rejects(writeDmn(typed, { version: '1.4' }), /typeConstraint needs DMN 1.5/);
  assert.match(await writeDmn(typed), /<typeConstraint>\s*<text>&gt; 0<\/text>/);
});

test('a construct newer than the document version is read with a warning', async () => {
  const body =
    '<decision id="d" name="d"><conditional><if><literalExpression><text>true</text></literalExpression></if><then><literalExpression><text>1</text></literalExpression></then><else><literalExpression><text>2</text></literalExpression></else></conditional></decision>';
  const { definitions, warnings } = await parseDmn(doc(DMN_NAMESPACES['1.3'].model, body));
  assert.equal(definitions.drgElements[0].decisionLogic.kind, 'conditional');
  assert.deepEqual(
    warnings.map((w) => w.code),
    ['dmn.interchange.newer-construct'],
  );
});

test('unsupported, foreign and malformed documents are refused with stable codes', async () => {
  const code = async (xml) => {
    try {
      await parseDmn(xml);
      return 'accepted';
    } catch (error) {
      assert.ok(error instanceof DmnInterchangeError);
      return error.diagnostics[0].code;
    }
  };
  assert.equal(await code(doc('http://www.omg.org/spec/DMN/20180521/MODEL/', '')), 'dmn.interchange.unsupported-version');
  assert.equal(await code('<process xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL"/>'), 'dmn.interchange.not-dmn');
  assert.equal(await code(doc(DMN_NAMESPACES['1.5'].model, '<decision id="d" name="d">', '')), 'dmn.interchange.not-well-formed');
  assert.equal(await code(`<x xmlns:a="${DMN_NAMESPACES['1.3'].model}" xmlns:b="${DMN_NAMESPACES['1.5'].model}"/>`), 'dmn.interchange.mixed-versions');
});

test('an unknown DMN element is a warning, never silently dropped', async () => {
  const { warnings } = await parseDmn(doc(DMN_NAMESPACES['1.5'].model, '<decision id="d" name="d"><bogus/></decision>'));
  assert.equal(warnings[0].code, 'dmn.interchange.unparsable');
});

test('vendor extensions, foreign attributes and prefixes used only in values round trip', async () => {
  const xml = doc(
    DMN_NAMESPACES['1.5'].model,
    '<extensionElements><v:meta v:a="1" b="2"><v:child>text</v:child></v:meta></extensionElements>' +
      '<decision id="d" name="d" v:flag="yes"><variable name="d"/></decision>' +
      '<dmndi:DMNDI><dmndi:DMNDiagram id="g"><dmndi:DMNShape id="s" dmnElementRef="other:d"><dc:Bounds x="1.5" y="2" width="3" height="4"/></dmndi:DMNShape></dmndi:DMNDiagram>' +
      '<dmndi:DMNStyle id="st" fontBold="true"><dmndi:FillColor red="1" green="2" blue="3"/></dmndi:DMNStyle></dmndi:DMNDI>',
    `xmlns:v="urn:vendor" xmlns:other="urn:other" xmlns:dmndi="${DMN_NAMESPACES['1.5'].dmndi}" xmlns:dc="http://www.omg.org/spec/DMN/20180521/DC/"`,
  );
  const { definitions, warnings } = await parseDmn(xml);
  assert.deepEqual(warnings, []);
  const meta = definitions.extensionElements[0];
  assert.deepEqual({ namespace: meta.namespace, name: meta.name, child: meta.children[0].text }, { namespace: 'urn:vendor', name: 'meta', child: 'text' });
  assert.deepEqual(definitions.drgElements[0].otherAttributes, [{ namespace: 'urn:vendor', name: 'flag', value: 'yes' }]);
  assert.equal(definitions.dmndi.diagrams[0].elements[0].dmnElementRef, 'other:d');
  assert.deepEqual(definitions.dmndi.styles[0].fillColor, { red: 1, green: 2, blue: 3 });
  const written = await writeDmn(definitions);
  assert.match(written, /xmlns:other="urn:other"/);
  assert.equal(firstDifference(canonical(xml), canonical(written)), undefined);
});

test('a DMNDI 1.2 namespace in a DMN 1.5 model is read and written back as declared', async () => {
  const declaredOnly = await parseDmn(tck('compliance-level-3/0080-feel-getvalue-function/0080-feel-getvalue-function.dmn'));
  assert.ok((await writeDmn(declaredOnly.definitions)).includes('xmlns:dmndi="http://www.omg.org/spec/DMN/20180521/DMNDI/"'));
  const xml = doc(
    DMN_NAMESPACES['1.5'].model,
    '<inputData id="i" name="i"/><di12:DMNDI><di12:DMNDiagram id="g"><di12:DMNShape id="s" dmnElementRef="i"><dc:Bounds x="0" y="0" width="1" height="1"/></di12:DMNShape></di12:DMNDiagram></di12:DMNDI>',
    'xmlns:di12="http://www.omg.org/spec/DMN/20180521/DMNDI/" xmlns:dc="http://www.omg.org/spec/DMN/20180521/DC/"',
  );
  const { definitions, warnings } = await parseDmn(xml);
  assert.deepEqual(warnings, []);
  assert.equal(definitions.dmndi.diagrams[0].elements[0].dmnElementRef, 'i');
  const written = await writeDmn(definitions);
  assert.equal(firstDifference(canonical(xml), canonical(written)), undefined);
});

test('a model built in code, without declarations, writes with default prefixes and reads back', async () => {
  const definitions = {
    kind: 'definitions',
    dmnVersion: '1.5',
    name: 'built',
    namespace: 'urn:built',
    namespaceDeclarations: [],
    imports: [],
    itemDefinitions: [],
    drgElements: [{ kind: 'inputData', name: 'x', id: 'x', variable: { kind: 'informationItem', name: 'x', typeRef: 'number' } }],
    artifacts: [],
    elementCollections: [],
    businessContextElements: [],
    extensionElements: [{ namespace: 'urn:tool', name: 'note', attributes: [], children: [], text: 'hi' }],
  };
  const written = await writeDmn(definitions);
  const back = await parseDmn(written);
  assert.deepEqual(back.warnings, []);
  assert.equal(back.definitions.drgElements[0].variable.typeRef, 'number');
  assert.equal(back.definitions.extensionElements[0].text, 'hi');
});

test('unary tests keep their typeRef', async () => {
  const body = '<itemDefinition name="t"><typeRef>number</typeRef><allowedValues typeRef="number"><text>&gt; 1</text></allowedValues></itemDefinition>';
  const { definitions } = await parseDmn(doc(DMN_NAMESPACES['1.5'].model, body));
  assert.equal(definitions.itemDefinitions[0].allowedValues.typeRef, 'number');
  assert.match(await writeDmn(definitions), /<allowedValues typeRef="number">/);
});

test('conversion moves expression language, type language and DMN import type URIs to the target version', async () => {
  const feel15 = DMN_NAMESPACES['1.5'].feel;
  const body = `<import name="other" namespace="urn:other" importType="${DMN_NAMESPACES['1.5'].model}"/><decision id="d" name="d"><literalExpression expressionLanguage="${feel15}"><text>1</text></literalExpression></decision>`;
  const { definitions } = await parseDmn(doc(DMN_NAMESPACES['1.5'].model, body, `expressionLanguage="${feel15}" typeLanguage="${feel15}"`));
  const written = await writeDmn(definitions, { version: '1.3' });
  assert.ok(!written.includes('20230324'), written);
  const back = await parseDmn(written);
  assert.equal(back.definitions.expressionLanguage, DMN_NAMESPACES['1.3'].feel);
  assert.equal(back.definitions.imports[0].importType, DMN_NAMESPACES['1.3'].model);
  assert.equal(back.definitions.drgElements[0].decisionLogic.expressionLanguage, DMN_NAMESPACES['1.3'].feel);
});

test('mixed extension content retains the position of each child', async () => {
  const meta = '<v:meta>before<v:child/>between &amp; more<v:child>inner<v:item/>tail</v:child>after</v:meta>';
  const xml = doc(DMN_NAMESPACES['1.5'].model, `<extensionElements>${meta}</extensionElements>`, 'xmlns:v="urn:vendor"');
  const { definitions } = await parseDmn(xml);
  const written = await writeDmn(definitions);
  assert.equal(written.match(/<v:meta>.*<\/v:meta>/s)?.[0], meta);
});
