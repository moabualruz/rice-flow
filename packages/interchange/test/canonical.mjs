// An independent XML canonicalizer for round-trip checks, built on fast-xml-parser rather than moddle: elements become
// `{uri}local` with sorted attributes (namespace declarations removed, prefixes resolved, numbers compared by value),
// whitespace-only text between elements, formatting-only leaf text (a line break) and text outside the root are
// dropped, and other leaf text is kept exactly. `mapUri` may map namespace URIs before comparison.
import { XMLParser } from 'fast-xml-parser';

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  preserveOrder: true,
  removeNSPrefix: false,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  processEntities: true,
  htmlEntities: true,
  ignoreDeclaration: true,
  ignorePiTags: true,
  commentPropName: '#comment',
  cdataPropName: '#cdata',
});

const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

function textOf(node) {
  if ('#text' in node) return String(node['#text']);
  if ('#cdata' in node) return node['#cdata'].map((c) => String(c['#text'] ?? '')).join('');
  return undefined;
}

export function canonical(xml, { mapUri = (uri) => uri } = {}) {
  const walk = (nodes, scope) => {
    const out = [];
    for (const node of nodes) {
      if ('#comment' in node) continue;
      const text = textOf(node);
      if (text !== undefined) {
        out.push({ text });
        continue;
      }
      const tag = Object.keys(node).find((k) => k !== ':@');
      const attrs = node[':@'] ?? {};
      const inner = new Map(scope);
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'xmlns') inner.set('', v);
        else if (k.startsWith('xmlns:')) inner.set(k.slice(6), v);
      }
      const resolve = (name, useDefault) => {
        const i = name.indexOf(':');
        const prefix = i < 0 ? (useDefault ? '' : null) : name.slice(0, i);
        const local = i < 0 ? name : name.slice(i + 1);
        if (prefix === null) return local;
        if (prefix === 'xml') return `{http://www.w3.org/XML/1998/namespace}${local}`;
        const uri = inner.get(prefix);
        if (uri === undefined && prefix !== '') throw new Error(`unbound prefix ${prefix}`);
        return uri === undefined ? local : `{${mapUri(uri)}}${local}`;
      };
      const attributes = Object.entries(attrs)
        .filter(([k]) => k !== 'xmlns' && !k.startsWith('xmlns:'))
        .map(([k, v]) => {
          const value = String(v);
          return [resolve(k, false), NUMBER.test(value.trim()) ? `#${Number(value)}` : value];
        })
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      let children = walk(node[tag], inner);
      const hasElements = children.some((c) => c.name !== undefined);
      if (hasElements) children = children.filter((c) => c.name !== undefined || c.text.trim() !== '');
      else if (children.length > 1) children = [{ text: children.map((c) => c.text).join('') }];
      // An empty element, or one holding only formatting whitespace (a line break), has no content.
      if (children.length === 1 && (children[0].text === '' || /^\s*\n\s*$/.test(children[0].text))) children = [];
      out.push({ name: resolve(tag, true), attributes, children });
    }
    return out;
  };
  // Text outside the root element (the prolog, a byte order mark) is not content.
  return walk(parser.parse(xml), new Map()).filter((node) => node.name !== undefined);
}

/** The first difference between two canonical trees, or undefined. */
export function firstDifference(a, b, path = '') {
  if (a.length !== b.length) return `${path}: ${a.length} children versus ${b.length} (${a.map((n) => n.name ?? 'text').join(',')} | ${b.map((n) => n.name ?? 'text').join(',')})`;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    const here = `${path}/${x.name ?? 'text()'}[${i}]`;
    if (x.text !== undefined || y.text !== undefined) {
      if (x.text !== y.text) return `${here}: text ${JSON.stringify(x.text)} versus ${JSON.stringify(y.text)}`;
      continue;
    }
    if (x.name !== y.name) return `${here}: element ${x.name} versus ${y.name}`;
    if (JSON.stringify(x.attributes) !== JSON.stringify(y.attributes)) return `${here}: attributes ${JSON.stringify(x.attributes)} versus ${JSON.stringify(y.attributes)}`;
    const deeper = firstDifference(x.children, y.children, here);
    if (deeper) return deeper;
  }
  return undefined;
}
