// The semantic comparison treats an attribute equal to its schema default as absent. This checks every default it uses
// against the OMG BPMN 2.0.2 XSDs (the copies bpmn-moddle ships under resources/bpmn/xsd), so the table cannot mask a
// writer loss with a default the schema does not have.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { XMLParser } from 'fast-xml-parser';
import { BPMN_DEFAULTS } from './miwg/xml-semantic.mjs';

const xsdDir = join(dirname(createRequire(import.meta.url).resolve('bpmn-moddle/package.json')), 'resources/bpmn/xsd');
const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '', isArray: (_name, _path, _leaf, isAttribute) => !isAttribute });
const list = (value) => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

/** Element name to type, and complex type name to { base, defaults, attributes }, over the given schema files. */
function readSchemas(files) {
  const elements = new Map();
  const types = new Map();
  for (const file of files) {
    const schema = parser.parse(readFileSync(join(xsdDir, file), 'utf8'))['xsd:schema'][0];
    for (const element of list(schema['xsd:element'])) elements.set(element.name, element.type);
    for (const type of list(schema['xsd:complexType'])) {
      const extension = list(list(type['xsd:complexContent'])[0]?.['xsd:extension'])[0];
      const attributes = [...list(type['xsd:attribute']), ...list(extension?.['xsd:attribute'])];
      types.set(type.name, {
        base: extension?.base,
        attributes: new Set(attributes.map((attribute) => attribute.name)),
        defaults: Object.fromEntries(attributes.filter((attribute) => attribute.default !== undefined).map((attribute) => [attribute.name, attribute.default])),
      });
    }
  }
  return { elements, types };
}

function effective(types, typeName) {
  const attributes = new Set();
  let defaults = {};
  for (let name = typeName; name !== undefined; name = types.get(name)?.base?.replace(/^\w+:/, '')) {
    const type = types.get(name);
    if (type === undefined) break;
    for (const attribute of type.attributes) attributes.add(attribute);
    defaults = { ...type.defaults, ...defaults };
  }
  return { attributes, defaults };
}

test('every BPMN attribute default the comparison applies is the XSD default of that element', () => {
  const { elements, types } = readSchemas(['Semantic.xsd', 'BPMN20.xsd']);
  for (const [element, defaults] of Object.entries(BPMN_DEFAULTS)) {
    const typeName = elements.get(element)?.replace(/^\w+:/, '');
    assert.ok(typeName, `${element} is an XSD element`);
    const xsd = effective(types, typeName);
    for (const [attribute, value] of Object.entries(defaults)) {
      assert.ok(xsd.attributes.has(attribute), `${element}/@${attribute} exists in the XSD`);
      assert.equal(xsd.defaults[attribute], value, `${element}/@${attribute} default`);
    }
  }
});

test('BPMNDI gives BPMNEdge messageVisibleKind no default (the reader descriptor adaptation rests on this)', () => {
  const { types } = readSchemas(['BPMNDI.xsd']);
  const edge = types.get('BPMNEdge');
  assert.ok(edge.attributes.has('messageVisibleKind'));
  assert.equal(edge.defaults.messageVisibleKind, undefined);
});
