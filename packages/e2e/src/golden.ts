// Byte-level Camunda 8 conformance (ADR 0001 owner ruling 2026-11-30): responses must be identical to a real Camunda 8.10
// run down to field order, error texts, key formats and status codes. The U15 and U16 recorder writes one fixture file
// per scenario in the format below (default directory packages/api/test/golden/camunda; RICE_FLOW_E2E_GOLDEN_DIR
// overrides it); the harness replays each exchange against /v2 and compares bytes.
//
// Values that differ between runs by nature (keys, timestamps) appear in the recorded bytes as `{{name}}` placeholders.
// A capture names where the value sits in the response, and the pattern it must match; the harness reads the value from
// our response, checks the pattern, then substitutes it into the expected bytes and into later requests. Everything
// outside a placeholder is compared byte for byte.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const GOLDEN_FORMAT = 'rice-flow-golden-exchange/1';

/** Patterns a capture may use. Camunda keys are 64-bit decimal strings. */
export const CAPTURE_PATTERNS = {
  key: /^-?[0-9]+$/,
  dateTime: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/,
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  any: /^[\s\S]*$/,
} as const;
export type CapturePattern = keyof typeof CAPTURE_PATTERNS;

export interface GoldenCapture {
  readonly name: string;
  /** RFC 6901 pointer into the JSON response body. */
  readonly pointer: string;
  readonly pattern: CapturePattern;
}

export interface GoldenRequest {
  readonly method: string;
  /** Path and query under the server base URL, for example /v2/process-instances; may hold {{name}}. */
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** A JSON request body as text (may hold {{name}}), or a multipart deployment of fixture files. */
  readonly body?: string;
  readonly multipart?: readonly { readonly field: string; readonly file: string; readonly contentType: string }[];
}

export interface GoldenExchange {
  readonly name: string;
  readonly request: GoldenRequest;
  readonly response: {
    readonly status: number;
    /** Headers compared exactly (lowercase names); others are ignored. */
    readonly headers?: Readonly<Record<string, string>>;
    /** The exact recorded body text with {{name}} placeholders. */
    readonly body: string;
  };
  readonly captures?: readonly GoldenCapture[];
  /** Milliseconds to retry the exchange until it matches, for eventually consistent search endpoints. */
  readonly settleMs?: number;
}

export interface GoldenFixture {
  readonly format: typeof GOLDEN_FORMAT;
  readonly scenario: string;
  readonly source: { readonly product: string; readonly version: string; readonly recordedOn: string };
  /** Replayed in order; multipart files are relative to the fixture directory. */
  readonly exchanges: readonly GoldenExchange[];
}

export function validateFixture(value: unknown, label: string): GoldenFixture {
  const fixture = value as GoldenFixture;
  const problems: string[] = [];
  if (fixture?.format !== GOLDEN_FORMAT) problems.push(`format must be ${GOLDEN_FORMAT}`);
  if (typeof fixture?.scenario !== 'string' || !/^[a-z0-9][a-z0-9.-]*$/.test(fixture.scenario)) problems.push('scenario must be a lowercase id');
  if (!Array.isArray(fixture?.exchanges) || fixture.exchanges.length === 0) problems.push('exchanges must be a non-empty array');
  for (const [index, exchange] of (fixture?.exchanges ?? []).entries()) {
    if (!exchange?.request?.method || !exchange.request.path?.startsWith('/')) problems.push(`exchange ${index} needs a method and an absolute path`);
    if (!Number.isInteger(exchange?.response?.status)) problems.push(`exchange ${index} needs a response status`);
    if (typeof exchange?.response?.body !== 'string') problems.push(`exchange ${index} needs the recorded body text`);
    for (const capture of exchange?.captures ?? []) if (!(capture.pattern in CAPTURE_PATTERNS)) problems.push(`exchange ${index} capture ${capture.name} has unknown pattern`);
  }
  if (problems.length > 0) throw new Error(`${label}: ${problems.join('; ')}`);
  return fixture;
}

export function loadFixtures(dir: string): { readonly fixtures: readonly (GoldenFixture & { readonly file: string })[]; readonly missing: boolean } {
  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((file) => file.endsWith('.json'))
      .sort();
  } catch {
    return { fixtures: [], missing: true };
  }
  return { fixtures: files.map((file) => ({ ...validateFixture(JSON.parse(readFileSync(join(dir, file), 'utf8')), file), file })), missing: false };
}

export const substitute = (text: string, values: ReadonlyMap<string, string>): string =>
  text.replace(/\{\{([A-Za-z][A-Za-z0-9_]*)\}\}/g, (whole, name: string) => values.get(name) ?? whole);

export function pointerGet(value: unknown, pointer: string): unknown {
  if (pointer === '') return value;
  return pointer
    .slice(1)
    .split('/')
    .map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'))
    .reduce<unknown>((node, part) => (node !== null && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined), value);
}

export interface ExchangeOutcome {
  readonly ok: boolean;
  readonly problems: readonly string[];
}

/** First differing byte offset with a short window on both sides, for readable failures. */
export function firstDifference(expected: string, actual: string): string {
  const limit = Math.min(expected.length, actual.length);
  let at = 0;
  while (at < limit && expected[at] === actual[at]) at += 1;
  const window = (text: string) => JSON.stringify(text.slice(Math.max(0, at - 40), at + 40));
  return `bodies differ at byte ${at}: expected ${window(expected)}, got ${window(actual)}`;
}

/**
 * Compares one response with its recorded exchange. Captures are read from the actual body first (and added to
 * `values`), so placeholders in the expected body take this run's values.
 */
export function compareExchange(exchange: GoldenExchange, actual: { status: number; headers: Headers; body: string }, values: Map<string, string>): ExchangeOutcome {
  const problems: string[] = [];
  if (actual.status !== exchange.response.status) problems.push(`status ${actual.status}, expected ${exchange.response.status}`);
  for (const [name, expected] of Object.entries(exchange.response.headers ?? {})) {
    const got = actual.headers.get(name);
    if (got !== substitute(expected, values)) problems.push(`header ${name} is ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`);
  }
  if (exchange.captures?.length) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(actual.body);
    } catch {
      problems.push('captures need a JSON response body');
    }
    for (const capture of exchange.captures) {
      const raw = pointerGet(parsed, capture.pointer);
      const text = typeof raw === 'string' ? raw : raw === undefined ? undefined : JSON.stringify(raw);
      if (text === undefined) problems.push(`capture ${capture.name}: nothing at ${capture.pointer}`);
      else if (!CAPTURE_PATTERNS[capture.pattern].test(text)) problems.push(`capture ${capture.name}: ${JSON.stringify(text)} does not match ${capture.pattern}`);
      else values.set(capture.name, text);
    }
  }
  const expectedBody = substitute(exchange.response.body, values);
  if (expectedBody !== actual.body) problems.push(firstDifference(expectedBody, actual.body));
  return { ok: problems.length === 0, problems };
}
