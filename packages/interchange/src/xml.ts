// Walk character data and quoted values once, leaving comments, CDATA and processing instructions alone.
function rewriteXml(xml: string, attribute: (name: string, value: string) => string, text: (value: string, leaf: boolean) => string): string {
  const parts: string[] = [];
  let copied = 0;
  function replace(start: number, end: number, value: string) {
    if (value === xml.slice(start, end)) return;
    parts.push(xml.slice(copied, start), value);
    copied = end;
  }

  let pos = 0;
  let opened = false;
  const tokens = /[^\s="'/>]+|["'>]/g;
  while (pos < xml.length) {
    const start = xml.indexOf('<', pos);
    if (start < 0) break;
    if (start > pos) replace(pos, start, text(xml.slice(pos, start), opened && xml.startsWith('</', start)));
    opened = false;
    const terminator = xml.startsWith('<!--', start) ? '-->' : xml.startsWith('<![CDATA[', start) ? ']]>' : xml.startsWith('<?', start) ? '?>' : undefined;
    if (terminator) {
      const end = xml.indexOf(terminator, start + 2);
      if (end < 0) break;
      pos = end + terminator.length;
      continue;
    }

    const opening = xml[start + 1] !== '/' && xml[start + 1] !== '!';
    tokens.lastIndex = start + 1;
    let name = '';
    pos = xml.length;
    for (let token = tokens.exec(xml); token; token = tokens.exec(xml)) {
      const part = token[0];
      if (part === '>') {
        pos = tokens.lastIndex;
        opened = opening && xml[pos - 2] !== '/';
        break;
      }
      if (part === '"' || part === "'") {
        const from = tokens.lastIndex;
        const end = xml.indexOf(part, from);
        if (end < 0) break;
        if (opening) replace(from, end, attribute(name, xml.slice(from, end)));
        tokens.lastIndex = end + 1;
      } else name = part;
    }
  }
  return parts.length ? parts.join('') + xml.slice(copied) : xml;
}

export function rewriteNamespaces(xml: string, uri: (value: string) => string): string {
  return rewriteXml(
    xml,
    (name, value) => (name === 'xmlns' || name.startsWith('xmlns:') ? uri(value) : value),
    (value) => value,
  );
}

// The reader decodes numeric references as single UTF-16 units. Leave valid BMP references escaped for it.
function decodeReferences(value: string): string {
  return value.replace(/&#(?:x([\da-f]+)|(\d+));/gi, (ref, hex, decimal) => {
    const code = hex ? Number.parseInt(hex, 16) : Number(decimal);
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || (code >= 0xd800 && code <= 0xdfff) || code === 0xfffe || code === 0xffff || code > 0x10ffff) {
      throw new Error('invalid XML character reference');
    }
    return code > 0xffff ? String.fromCodePoint(code) : ref;
  });
}

export function prepareXml(xml: string): string {
  return xml.includes('&#') ? rewriteXml(xml, (_, value) => decodeReferences(value), decodeReferences) : xml;
}

// The reader discards whitespace between tags unless it is in CDATA. Protect only leaf values, leaving indentation alone.
export function preserveWhitespace(xml: string, protect: (value: string) => string = (value) => value): string {
  return rewriteXml(
    xml,
    (_, value) => protect(value),
    (value, leaf) => (leaf && !value.trim() ? `<![CDATA[${value}]]>` : protect(value)),
  );
}
