// The byte-level conformance harness for the Camunda-compatible `/v2` surface (owner ruling 2026-11-30, ADR 0001).
//
// A scenario is a list of HTTP steps. The recorder (tools/camunda-golden.ts) runs it against a real Camunda 8.10
// container and stores every response as a golden fixture; the conformance test runs the same scenario against the
// gateway and compares each response with its fixture byte for byte after one normalization: values the two systems
// assign independently (keys captured into variables, timestamps, generated ids) are replaced by stable placeholders in
// both bodies, in place, so field names, field order, every other value, the status code and the content type must match
// exactly.

export type Capability =
  /** Routing, request parsing and validation only. */
  | 'http'
  /** Projection search and get on whatever the scenario created. */
  | 'store'
  /** Deploying and running BPMN (the token engine on Temporal and the deployment service). */
  | 'engine'
  /** DMN evaluation. */
  | 'decisions'
  /** FEEL expression evaluation. */
  | 'feel'
  /** The cluster description (topology, status). */
  | 'cluster';

export interface MultipartPart {
  readonly name: string;
  readonly filename?: string;
  readonly contentType?: string;
  readonly content: string;
}

export interface ScenarioStep {
  readonly name: string;
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** May contain `{{variable}}` references to earlier captures. */
  readonly path: string;
  /** A JSON body; string values may contain `{{variable}}` references. */
  readonly body?: unknown;
  /** A raw body sent as is (malformed JSON cases). */
  readonly rawBody?: string;
  readonly contentType?: string;
  readonly multipart?: readonly MultipartPart[];
  /** Variable name to a JSON pointer into the response body. */
  readonly capture?: Readonly<Record<string, string>>;
  /** Repeats the step until the condition holds (search is eventually consistent in Camunda); the last response counts. */
  readonly until?: { readonly pointer: string; readonly equals?: unknown; readonly minItems?: number; readonly timeoutMs?: number };
}

export interface Scenario {
  readonly id: string;
  readonly description: string;
  readonly requires: readonly Capability[];
  readonly steps: readonly ScenarioStep[];
}

export interface RecordedExchange {
  readonly name: string;
  readonly request: { readonly method: string; readonly path: string; readonly body?: unknown; readonly rawBody?: string };
  readonly response: { readonly status: number; readonly contentType: string | null; readonly body: string };
}

export interface GoldenFixture {
  readonly scenario: string;
  readonly camundaVersion: string;
  readonly recordedAt: string;
  readonly exchanges: readonly RecordedExchange[];
}

export function substitute(template: string, variables: ReadonlyMap<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_whole, name: string) => {
    const value = variables.get(name);
    if (value === undefined) throw new Error(`variable ${name} is not captured yet`);
    return value;
  });
}

/**
 * Substitutes `{{name}}` in JSON string values. A string that is exactly one reference takes the captured value with its
 * JSON type (a captured number stays a number); a reference inside a longer string is spliced in as text.
 */
export function substituteJson(value: unknown, variables: ReadonlyMap<string, string>, typed?: ReadonlyMap<string, unknown>): unknown {
  if (typeof value === 'string') {
    const whole = /^\{\{(\w+)\}\}$/.exec(value);
    if (whole && typed?.has(whole[1] as string)) return typed.get(whole[1] as string);
    return substitute(value, variables);
  }
  if (Array.isArray(value)) return value.map((item) => substituteJson(item, variables, typed));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substituteJson(item, variables, typed)]));
  return value;
}

export function pointer(document: unknown, path: string): unknown {
  if (path === '') return document;
  let node = document;
  for (const raw of path.split('/').slice(1)) {
    const part = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (node === null || typeof node !== 'object') return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return node;
}

const ISO_INSTANT = /"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})(?:\[[^\]]+\])?"/g;
const UUID = /"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"/g;
const KEY = /(?<![0-9])[0-9]{15,19}(?![0-9])/g;
const EPOCH_MS = /(?<![0-9.])1[0-9]{12}(?![0-9])/g;
const CURSOR = /"(startCursor|endCursor)":"([A-Za-z0-9+/=_-]+)"/g;

/**
 * Replaces values the two systems assign independently by placeholders, in place, over one run: every key (15 to 19
 * digits, as a string, a number or inside a path) becomes <key:n> numbered by first appearance in the run, so references
 * between responses must still line up; a cursor becomes <cursor:...> around its decoded, key-normalized content, so
 * its encoding is still compared; ISO instants, epoch milliseconds and UUIDs become fixed placeholders. Field names,
 * field order, whitespace and every other value are kept.
 */
export class Normalizer {
  readonly #keys = new Map<string, number>();

  #key(value: string): string {
    let index = this.#keys.get(value);
    if (index === undefined) {
      index = this.#keys.size + 1;
      this.#keys.set(value, index);
    }
    return `<key:${index}>`;
  }

  #keysIn(text: string): string {
    return text.replace(KEY, (value) => this.#key(value));
  }

  normalize(body: string): string {
    const cursors = body.replace(CURSOR, (_whole, field: string, cursor: string) => {
      const decoded = Buffer.from(cursor, 'base64').toString('utf8');
      const canonical = Buffer.from(decoded, 'utf8').toString('base64');
      const inner = canonical === cursor ? this.#keysIn(decoded).replace(ISO_INSTANT, '"<instant>"') : `undecodable:${cursor}`;
      return `"${field}":"<cursor:${inner.replaceAll('"', "'")}>"`;
    });
    return this.#keysIn(cursors.replace(ISO_INSTANT, '"<instant>"').replace(UUID, '"<uuid>"').replace(EPOCH_MS, '<epoch-ms>'));
  }
}

export interface StepOutcome {
  readonly exchange: RecordedExchange;
  readonly json: unknown;
}

export interface Transport {
  send(step: ScenarioStep, path: string, body: unknown): Promise<{ status: number; contentType: string | null; body: string }>;
}

function captureFrom(step: ScenarioStep, json: unknown, variables: Map<string, string>, typed?: Map<string, unknown>): void {
  for (const [name, path] of Object.entries(step.capture ?? {})) {
    const value = pointer(json, path);
    if (value === undefined || value === null) throw new Error(`step ${step.name}: nothing at ${path} to capture as ${name}`);
    variables.set(name, String(value));
    typed?.set(name, value);
  }
}

function satisfied(step: ScenarioStep, json: unknown): boolean {
  if (!step.until) return true;
  const value = pointer(json, step.until.pointer);
  if (step.until.minItems !== undefined) return Array.isArray(value) && value.length >= step.until.minItems;
  return JSON.stringify(value) === JSON.stringify(step.until.equals);
}

/** Runs a scenario over a transport; returns the exchanges and the captured variables. */
export async function runScenario(scenario: Scenario, transport: Transport): Promise<{ exchanges: RecordedExchange[]; variables: Map<string, string> }> {
  const variables = new Map<string, string>();
  const typed = new Map<string, unknown>();
  const exchanges: RecordedExchange[] = [];
  for (const step of scenario.steps) {
    const path = substitute(step.path, variables);
    const body = step.body === undefined ? undefined : substituteJson(step.body, variables, typed);
    const deadline = Date.now() + (step.until?.timeoutMs ?? 15_000);
    let response = await transport.send(step, path, body);
    let json = parse(response.body);
    while (!satisfied(step, json) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      response = await transport.send(step, path, body);
      json = parse(response.body);
    }
    try {
      captureFrom(step, json, variables, typed);
    } catch (error) {
      throw new Error(`${(error as Error).message}; the response was ${response.status} ${response.body.slice(0, 600)}`);
    }
    exchanges.push({
      name: step.name,
      request: { method: step.method, path, ...(body !== undefined ? { body } : {}), ...(step.rawBody !== undefined ? { rawBody: step.rawBody } : {}) },
      response,
    });
  }
  return { exchanges, variables };
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A fetch transport against a base URL with optional headers (credentials). */
export function fetchTransport(base: string, headers: Readonly<Record<string, string>> = {}): Transport {
  return {
    async send(step, path, body) {
      const init: RequestInit = { method: step.method, headers: { ...headers } };
      const requestHeaders = init.headers as Record<string, string>;
      if (step.multipart) {
        const form = new FormData();
        for (const part of step.multipart) {
          form.append(part.name, new Blob([part.content], { type: part.contentType ?? 'application/octet-stream' }), part.filename ?? part.name);
        }
        init.body = form;
      } else if (step.rawBody !== undefined) {
        init.body = step.rawBody;
        requestHeaders['content-type'] = step.contentType ?? 'application/json';
      } else if (body !== undefined) {
        init.body = JSON.stringify(body);
        requestHeaders['content-type'] = step.contentType ?? 'application/json';
      }
      const response = await fetch(`${base}${path}`, init);
      return { status: response.status, contentType: response.headers.get('content-type'), body: await response.text() };
    },
  };
}

export interface Difference {
  readonly step: string;
  readonly expected: string;
  readonly actual: string;
}

/** Compares a fresh run with its golden fixture; returns one difference per mismatching step. */
export function compare(fixture: GoldenFixture, run: { readonly exchanges: readonly RecordedExchange[] }): Difference[] {
  const differences: Difference[] = [];
  const expectedNormalizer = new Normalizer();
  const actualNormalizer = new Normalizer();
  fixture.exchanges.forEach((expected, index) => {
    const actual = run.exchanges[index];
    const want = `${expected.response.status} ${expected.response.contentType ?? '-'} ${expectedNormalizer.normalize(expected.response.body)}`;
    if (!actual) {
      differences.push({ step: expected.name, expected: want, actual: 'no exchange' });
      return;
    }
    const got = `${actual.response.status} ${actual.response.contentType ?? '-'} ${actualNormalizer.normalize(actual.response.body)}`;
    if (want !== got) differences.push({ step: expected.name, expected: want, actual: got });
  });
  return differences;
}

/** The variables a fixture captured, recomputed from its recorded responses. */
export function fixtureVariables(scenario: Scenario, fixture: GoldenFixture): Map<string, string> {
  const variables = new Map<string, string>();
  scenario.steps.forEach((step, index) => {
    const exchange = fixture.exchanges[index];
    if (exchange) captureFrom(step, parse(exchange.response.body), variables);
  });
  return variables;
}
