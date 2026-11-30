// Scenario contract: each scenario names its gate (G5 Camunda API, G6 Temporal API), the plan units it needs to go green,
// and whether it runs once per search backend. A scenario throws to fail; returning means pass.
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SearchBackend } from './config.js';
import type { Docker } from './docker.js';
import type { Environment } from './environment.js';
import type { HarnessKeys } from './server.js';

export type Gate = 'G5' | 'G6';
export type Unit = 'U10' | 'U11' | 'U12' | 'U13' | 'U14' | 'U15' | 'U16';

export interface ScenarioContext {
  readonly httpUrl: string;
  readonly grpcAddress: string;
  readonly keys: HarnessKeys;
  readonly backend: SearchBackend;
  readonly env?: Environment;
  readonly docker?: Docker;
  readonly goldenDir: string;
  readonly log: (line: string) => void;
}

export interface Scenario {
  readonly id: string;
  readonly gate: Gate;
  readonly title: string;
  readonly needs: readonly Unit[];
  /** Runs once per search backend (search and byte-level scenarios); otherwise once, on the first backend. */
  readonly perBackend?: boolean;
  readonly timeoutMs?: number;
  run(ctx: ScenarioContext): Promise<void>;
}

export const fixturesDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
export const fixture = (relativePath: string) => join(fixturesDir, relativePath);

/** A short unique token for business keys, correlation keys and task queues, so scenarios never see each other's data. */
export const unique = (prefix: string) => `${prefix}-${randomBytes(4).toString('hex')}`;

export class ScenarioFailure extends Error {}

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ScenarioFailure(message);
}

/** Reads a dotted path from an unknown JSON value. */
export function field(value: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((node, part) => (node !== null && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined), value);
}

export const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until `probe` returns a value other than undefined, or fails with the last observation. */
export async function eventually<T>(what: string, probe: () => Promise<T | undefined>, timeoutMs = 20_000, intervalMs = 300): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      last = error;
    }
    await delay(intervalMs);
  }
  const detail = last instanceof Error ? `: ${last.message}` : '';
  throw new ScenarioFailure(`${what} did not happen within ${timeoutMs} ms${detail}`);
}

/** fetch against the unified server with a bearer credential (admin unless another key is given). */
export async function call(ctx: ScenarioContext, path: string, init: RequestInit & { key?: string | null } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const key = init.key === undefined ? ctx.keys.admin : init.key;
  if (key !== null) headers.set('authorization', `Bearer ${key}`);
  if (init.body !== undefined && typeof init.body === 'string' && !headers.has('content-type')) headers.set('content-type', 'application/json');
  return fetch(`${ctx.httpUrl}${path}`, { ...init, headers, signal: init.signal ?? AbortSignal.timeout(30_000) });
}

export async function json(response: Response): Promise<unknown> {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new ScenarioFailure(`expected JSON from ${response.url} (${response.status}), got ${JSON.stringify(text.slice(0, 200))}`);
  }
}
