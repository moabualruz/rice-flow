// Trace matching. The expected trace is split into two streams, element transitions and commands, each matched in order
// and in full against the same stream of observations: the relative order of a command and an element transition is
// never compared, because the C4 reducer returns commands and state changes together. `unordered` groups allow free
// interleaving of their branches. `project` commands are dropped before matching.
import type { CommandEntry, ElementEntry, Json, JsonObject, Observation, TraceEntry, UnorderedEntry } from './types.js';

export const isUnordered = (entry: TraceEntry): entry is UnorderedEntry => 'unordered' in entry;
export const isCommand = (entry: TraceEntry | Observation): entry is CommandEntry => 'command' in entry;
export const isElement = (entry: TraceEntry | Observation): entry is ElementEntry => 'transition' in entry;

/** Deep subset: every field of `expected` is present in `actual` with a deep-subset value; arrays match element-wise. */
export function deepSubset(expected: Json | undefined, actual: Json | undefined): boolean {
  if (expected === undefined) return true;
  if (expected === null || typeof expected !== 'object') return expected === actual;
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    return expected.every((item, index) => deepSubset(item, actual[index]));
  }
  if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return false;
  const record = actual as JsonObject;
  return Object.entries(expected as JsonObject).every(([key, value]) => Object.hasOwn(record, key) && deepSubset(value, record[key]));
}

/**
 * Instance labels: an expected `instance` is a label for one element instance, bound one to one (per element) to the
 * subject's instance number on first use. Concurrent branches can therefore name instances without fixing which branch
 * reached the element first, while every later entry with the same label must name the same subject instance.
 */
type Labels = Readonly<Record<string, number>>;

function leafMatches(entry: TraceEntry, observation: Observation, labels: Labels): Labels | undefined {
  if (isElement(entry)) {
    if (!isElement(observation) || observation.element !== entry.element || observation.transition !== entry.transition) return undefined;
    const forward = `e ${entry.element} ${entry.instance}`;
    const backward = `a ${entry.element} ${observation.instance}`;
    const boundForward = labels[forward];
    const boundBackward = labels[backward];
    if (boundForward === undefined && boundBackward === undefined) return { ...labels, [forward]: observation.instance, [backward]: entry.instance };
    return boundForward === observation.instance && boundBackward === entry.instance ? labels : undefined;
  }
  if (isUnordered(entry) || isElement(observation)) return undefined;
  const command = entry as CommandEntry;
  const { command: type, ...fields } = observation;
  return type === command.command && deepSubset(command.match, fields as JsonObject) ? labels : undefined;
}

/** Keeps the leaves `keep` accepts; groups keep their non-empty projected branches. */
export function project(entries: readonly TraceEntry[], keep: (entry: TraceEntry) => boolean): TraceEntry[] {
  const out: TraceEntry[] = [];
  for (const entry of entries) {
    if (isUnordered(entry)) {
      const branches = entry.unordered.map((branch) => project(branch, keep)).filter((branch) => branch.length > 0);
      if (branches.length === 1) out.push(...branches[0]);
      else if (branches.length > 1) out.push({ unordered: branches });
    } else if (keep(entry)) out.push(entry);
  }
  return out;
}

interface Cursor {
  readonly items: readonly TraceEntry[];
  readonly index: number;
  readonly inner?: readonly Cursor[];
}

function complete(cursor: Cursor): boolean {
  if (cursor.inner) return cursor.inner.every(complete) && complete({ items: cursor.items, index: cursor.index + 1 });
  if (cursor.index >= cursor.items.length) return true;
  const item = cursor.items[cursor.index];
  if (!isUnordered(item)) return false;
  return complete({ items: cursor.items, index: cursor.index, inner: item.unordered.map((branch) => ({ items: branch, index: 0 })) });
}

interface State {
  readonly cursor: Cursor;
  readonly labels: Labels;
}

function advance(cursor: Cursor, observation: Observation, labels: Labels): State[] {
  if (cursor.inner) {
    const next: State[] = [];
    cursor.inner.forEach((branch, position) => {
      for (const moved of advance(branch, observation, labels)) {
        next.push({ cursor: { ...cursor, inner: cursor.inner?.map((other, at) => (at === position ? moved.cursor : other)) }, labels: moved.labels });
      }
    });
    if (cursor.inner.every(complete)) next.push(...advance({ items: cursor.items, index: cursor.index + 1 }, observation, labels));
    return next;
  }
  if (cursor.index >= cursor.items.length) return [];
  const item = cursor.items[cursor.index];
  if (isUnordered(item)) return advance({ ...cursor, inner: item.unordered.map((branch) => ({ items: branch, index: 0 })) }, observation, labels);
  const bound = leafMatches(item, observation, labels);
  return bound ? [{ cursor: { items: cursor.items, index: cursor.index + 1 }, labels: bound }] : [];
}

function frontier(cursor: Cursor): TraceEntry[] {
  if (cursor.inner) {
    const out = cursor.inner.flatMap(frontier);
    if (cursor.inner.every(complete)) out.push(...frontier({ items: cursor.items, index: cursor.index + 1 }));
    return out;
  }
  if (cursor.index >= cursor.items.length) return [];
  const item = cursor.items[cursor.index];
  if (isUnordered(item)) return frontier({ ...cursor, inner: item.unordered.map((branch) => ({ items: branch, index: 0 })) });
  return [item];
}

export type StreamResult = { readonly ok: true } | { readonly ok: false; readonly at: number; readonly observed?: Observation; readonly expected: readonly TraceEntry[] };

/** Matches one stream: every observation consumed, every expected entry used. */
export function matchStream(expected: readonly TraceEntry[], observed: readonly Observation[]): StreamResult {
  let states: State[] = [{ cursor: { items: expected, index: 0 }, labels: {} }];
  for (let at = 0; at < observed.length; at += 1) {
    const seen = new Set<string>();
    const next: State[] = [];
    for (const state of states) {
      for (const moved of advance(state.cursor, observed[at], state.labels)) {
        const key = JSON.stringify(moved);
        if (!seen.has(key)) {
          seen.add(key);
          next.push(moved);
        }
      }
    }
    if (next.length === 0) return { ok: false, at, observed: observed[at], expected: unique(states.flatMap((state) => frontier(state.cursor))) };
    states = next;
  }
  if (states.some((state) => complete(state.cursor))) return { ok: true };
  return { ok: false, at: observed.length, expected: unique(states.flatMap((state) => frontier(state.cursor))) };
}

function unique(entries: TraceEntry[]): TraceEntry[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const key = JSON.stringify(entry);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface TraceMismatch {
  readonly stream: 'elements' | 'commands';
  readonly at: number;
  readonly observed?: Observation;
  readonly expected: readonly TraceEntry[];
}

/** Matches a full trace. Returns no mismatches when both streams match. */
export function matchTrace(expected: readonly TraceEntry[], observations: readonly Observation[]): TraceMismatch[] {
  const relevant = observations.filter((observation) => isElement(observation) || observation.command !== ('project' as string));
  const mismatches: TraceMismatch[] = [];
  const elements = matchStream(project(expected, isElement), relevant.filter(isElement));
  if (!elements.ok) mismatches.push({ stream: 'elements', at: elements.at, observed: elements.observed, expected: elements.expected });
  const commands = matchStream(
    project(expected, isCommand),
    relevant.filter((observation) => !isElement(observation)),
  );
  if (!commands.ok) mismatches.push({ stream: 'commands', at: commands.at, observed: commands.observed, expected: commands.expected });
  return mismatches;
}

/** Flattens a trace into the leaf entries it names (for id checks and fake subjects). */
export function leaves(entries: readonly TraceEntry[]): (ElementEntry | CommandEntry)[] {
  return entries.flatMap((entry) => (isUnordered(entry) ? entry.unordered.flatMap((branch) => leaves(branch)) : [entry as ElementEntry | CommandEntry]));
}
