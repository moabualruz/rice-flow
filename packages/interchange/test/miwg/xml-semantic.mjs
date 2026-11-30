// An XML semantic comparison that does not share code with the moddle reader and writer under test: fast-xml-parser
// reads both documents, and each element becomes a namespace-resolved canonical tree.
//
// Equal means: the same elements by namespace URI and local name, the same attributes by namespace URI and local name with
// equal values (QName values resolved through the in-scope namespaces), and the same trimmed text. Ignored: namespace
// prefixes and declarations, attribute order, the order between differently named siblings (BPMN content models give it no
// meaning), whitespace-only text, comments, processing instructions and CDATA versus escaped text. The order of same-named
// siblings is kept.
import { XMLParser } from 'fast-xml-parser';

const XSI = 'http://www.w3.org/2001/XMLSchema-instance';
const BPMN = 'http://www.omg.org/spec/BPMN/20100524/MODEL';

// Attribute defaults of the BPMN 2.0.2 schemas (Semantic.xsd, BPMN20.xsd), written down here rather than read from the
// moddle descriptors under test; bpmn-xsd-defaults.test.mjs checks every entry against the XSD. An attribute equal to its
// default is semantically absent.
const ACTIVITY = { isForCompensation: 'false', startQuantity: '1', completionQuantity: '1' };
const CATCH = { parallelMultiple: 'false' };
const GATEWAY = { gatewayDirection: 'Unspecified' };
const ITEM_AWARE = { isCollection: 'false' };
export const BPMN_DEFAULTS = {
  definitions: { expressionLanguage: 'http://www.w3.org/1999/XPath', typeLanguage: 'http://www.w3.org/2001/XMLSchema' },
  process: { processType: 'None', isClosed: 'false' },
  task: ACTIVITY,
  serviceTask: { ...ACTIVITY, implementation: '##WebService' },
  sendTask: { ...ACTIVITY, implementation: '##WebService' },
  receiveTask: { ...ACTIVITY, implementation: '##WebService', instantiate: 'false' },
  userTask: { ...ACTIVITY, implementation: '##unspecified' },
  manualTask: ACTIVITY,
  scriptTask: ACTIVITY,
  businessRuleTask: { ...ACTIVITY, implementation: '##unspecified' },
  subProcess: { ...ACTIVITY, triggeredByEvent: 'false' },
  adHocSubProcess: { ...ACTIVITY, triggeredByEvent: 'false', cancelRemainingInstances: 'true' },
  transaction: { ...ACTIVITY, triggeredByEvent: 'false', method: '##Compensate' },
  callActivity: ACTIVITY,
  startEvent: { ...CATCH, isInterrupting: 'true' },
  intermediateCatchEvent: CATCH,
  boundaryEvent: { ...CATCH, cancelActivity: 'true' },
  exclusiveGateway: GATEWAY,
  parallelGateway: GATEWAY,
  inclusiveGateway: GATEWAY,
  complexGateway: GATEWAY,
  eventBasedGateway: { ...GATEWAY, instantiate: 'false', eventGatewayType: 'Exclusive' },
  itemDefinition: { itemKind: 'Information', isCollection: 'false' },
  dataObject: ITEM_AWARE,
  dataInput: ITEM_AWARE,
  dataOutput: ITEM_AWARE,
  dataStore: { isUnlimited: 'true' },
  multiInstanceLoopCharacteristics: { isSequential: 'false', behavior: 'All' },
  standardLoopCharacteristics: { testBefore: 'false' },
  participantMultiplicity: { minimum: '0', maximum: '1' },
  association: { associationDirection: 'None' },
  textAnnotation: { textFormat: 'text/plain' },
  documentation: { textFormat: 'text/plain' },
};
const parser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  processEntities: false,
  cdataPropName: '#cdata',
});
const QNAME = /^([A-Za-z_][\w.-]*):([A-Za-z_][\w.-]*)$/;
const DI = 'http://www.omg.org/spec/DD/20100524/DI';
const DC = 'http://www.omg.org/spec/DD/20100524/DC';
const NAMED = { lt: '<', gt: '>', amp: '&', apos: "'", quot: '"' };

/** Character and predefined entity references, decoded after the XML 1.0 normalization the caller applied. */
const decode = (value) =>
  value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|amp|apos|quot);/g, (_match, ref) =>
    ref.startsWith('#x') ? String.fromCodePoint(Number.parseInt(ref.slice(2), 16)) : ref.startsWith('#') ? String.fromCodePoint(Number(ref.slice(1))) : NAMED[ref],
  );
/** XML 1.0 section 3.3.3: literal line breaks and tabs in an attribute value become spaces; references are kept. */
const attributeValue = (raw) => decode(raw.replace(/\r\n|[\r\n\t]/g, ' '));
/** XML 1.0 section 2.11: line ends become a line feed. */
const textValue = (raw) => decode(raw.replace(/\r\n?/g, '\n'));

function split(name) {
  const index = name.indexOf(':');
  return index < 0 ? [undefined, name] : [name.slice(0, index), name.slice(index + 1)];
}

function canonical(entry, scope) {
  const tag = Object.keys(entry).find((key) => key !== ':@');
  const attributes = entry[':@'] ?? {};
  const local = { ...scope };
  for (const [name, value] of Object.entries(attributes)) {
    if (name === 'xmlns') local[''] = value;
    else if (name.startsWith('xmlns:')) local[name.slice(6)] = value;
  }
  const [prefix, rawLocalName] = split(tag);
  const resolve = (p) => (p === undefined ? (local[''] ?? '') : (local[p] ?? `unbound:${p}`));
  const namespace = resolve(prefix);
  // Substitution group: <formalExpression> is <expression xsi:type="tFormalExpression">.
  const substituted = namespace === BPMN && rawLocalName === 'formalExpression';
  const localName = substituted ? 'expression' : rawLocalName;
  const node = { name: `{${namespace}}${localName}`, attributes: {}, text: '', children: [] };
  if (substituted) node.attributes[`{${XSI}}type`] = `{${BPMN}}tFormalExpression`;
  const defaults = namespace === BPMN ? (BPMN_DEFAULTS[localName] ?? {}) : {};
  for (const [name, raw] of Object.entries(attributes)) {
    if (name === 'xmlns' || name.startsWith('xmlns:')) continue;
    const value = attributeValue(raw);
    if (defaults[name] === value) continue;
    const [attributePrefix, attributeLocal] = split(name);
    const key = attributePrefix === undefined ? attributeLocal : `{${resolve(attributePrefix)}}${attributeLocal}`;
    const match = QNAME.exec(value);
    node.attributes[key] =
      match && local[match[1]] !== undefined ? `{${local[match[1]]}}${match[2]}` : key === `{${XSI}}type` && !value.includes(':') ? `{${local['']}}${value}` : value;
  }
  // A waypoint is a dc:Point by declaration; an explicit xsi:type saying so is redundant.
  if (node.name === `{${DI}}waypoint` && node.attributes[`{${XSI}}type`] === `{${DC}}Point`) delete node.attributes[`{${XSI}}type`];
  for (const child of entry[tag] ?? []) {
    if ('#text' in child) node.text += textValue(child['#text']);
    else {
      const childTag = Object.keys(child).find((key) => key !== ':@');
      if (childTag.startsWith('?') || childTag === '#comment') continue;
      if (childTag === '#cdata') {
        node.text += (child[childTag] ?? []).map((part) => (part['#text'] ?? '').replace(/\r\n?/g, '\n')).join('');
        continue;
      }
      node.children.push(canonical(child, local));
    }
  }
  node.text = node.text.trim();
  return node;
}

/** The canonical tree of the document element of `xml`. */
export function canonicalTree(xml) {
  const entries = parser.parse(xml);
  const root = entries.find((entry) => {
    const tag = Object.keys(entry).find((key) => key !== ':@');
    return tag !== undefined && !tag.startsWith('?') && tag !== '#comment' && tag !== '#text';
  });
  return canonical(root, {});
}

/** Every difference between two canonical trees, as `path: description` strings. Empty when semantically equal. */
export function diffTrees(left, right, path = left.name) {
  const out = [];
  if (left.name !== right.name) return [`${path}: element ${left.name} != ${right.name}`];
  for (const key of new Set([...Object.keys(left.attributes), ...Object.keys(right.attributes)])) {
    if (!sameValue(left.attributes[key], right.attributes[key])) out.push(`${path}/@${key}: ${JSON.stringify(left.attributes[key])} != ${JSON.stringify(right.attributes[key])}`);
  }
  if (left.text !== right.text) out.push(`${path}: text ${JSON.stringify(left.text.slice(0, 80))} != ${JSON.stringify(right.text.slice(0, 80))}`);
  const groups = (node) => {
    const map = new Map();
    for (const child of node.children) map.set(child.name, [...(map.get(child.name) ?? []), child]);
    return map;
  };
  const leftGroups = groups(left);
  const rightGroups = groups(right);
  for (const name of new Set([...leftGroups.keys(), ...rightGroups.keys()])) {
    const a = leftGroups.get(name) ?? [];
    const b = rightGroups.get(name) ?? [];
    if (a.length !== b.length) out.push(`${path}/${name}: ${a.length} != ${b.length} elements`);
    for (let index = 0; index < Math.min(a.length, b.length); index++) {
      const id = a[index].attributes.id ?? index;
      out.push(...diffTrees(a[index], b[index], `${path}/${name}[${id}]`));
    }
  }
  return out;
}

/** Semantic differences between two XML documents. */
export function xmlDiff(leftXml, rightXml) {
  return diffTrees(canonicalTree(leftXml), canonicalTree(rightXml));
}

/** Equal strings, or two decimal numerals of the same value (`72.0` and `72`: XSD double and integer lexical forms). */
function sameValue(left, right) {
  if (left === right) return true;
  const numeral = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
  return typeof left === 'string' && typeof right === 'string' && numeral.test(left) && numeral.test(right) && Number(left) === Number(right);
}
