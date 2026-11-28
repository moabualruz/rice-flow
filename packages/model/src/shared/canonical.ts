// Canonical JSON: recursively sorted object keys, no whitespace, JSON values only. Use it to compare
// encoded contract values independent of key order, and as the input to idempotency payload digests
// (the digest algorithm itself is owned by the gateway, PR05). Portable: no Node, DOM or Intl.

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Canonical JSON rejects non-finite numbers');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const record = value as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of Object.keys(record).sort()) {
      if (record[key] === undefined) throw new TypeError(`Canonical JSON rejects undefined at ${key}`);
      parts.push(`${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new TypeError('Canonical JSON accepts only plain JSON values');
}
