// Read-only lookup tables over one IR, built once per IR object and cached. Nothing here enters engine state.
import type { BpmnIr, IrElement, IrFlow, IrScope } from './ir.js';

export interface Graph {
  readonly ir: BpmnIr;
  readonly rootScope: string;
  element(id: string): IrElement;
  has(id: string): boolean;
  flow(id: string): IrFlow;
  outgoing(id: string): readonly IrFlow[];
  incoming(id: string): readonly IrFlow[];
  scope(id: string): IrScope;
  // The scope an element instance of `elementId` opens (subprocess inner scope), if any.
  innerScope(elementId: string): string | undefined;
  elementsIn(scopeId: string): readonly IrElement[];
  boundaries(activityId: string): readonly IrElement[];
  // Can a token at `from` reach `to` along sequence flows (and attached boundary events, and link pairs) without
  // passing through `avoid`?
  canReach(from: string, to: string, avoid: string): boolean;
  linkTarget(scopeId: string, name: string): string | undefined;
}

const cache = new WeakMap<BpmnIr, Graph>();

function group<T>(items: readonly T[], key: (item: T) => string | undefined): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    if (k === undefined) continue;
    const list = map.get(k);
    if (list) list.push(item);
    else map.set(k, [item]);
  }
  return map;
}

export function graphOf(ir: BpmnIr): Graph {
  const cached = cache.get(ir);
  if (cached) return cached;
  const elements = new Map(ir.elements.map((e) => [e.id, e]));
  const flows = new Map(ir.flows.map((f) => [f.id, f]));
  const scopes = new Map(ir.scopes.map((s) => [s.id, s]));
  const outgoing = group(ir.flows, (f) => f.source);
  const incoming = group(ir.flows, (f) => f.target);
  const byScope = group(ir.elements, (e) => e.scope);
  const boundaries = group(ir.elements, (e) => (e.kind === 'boundaryEvent' ? e.attachedTo : undefined));
  const root = ir.scopes.find((s) => s.kind === 'process');
  if (!root) throw new Error(`IR ${ir.bpmnProcessId} has no process scope`);
  const links = new Map<string, string>();
  for (const e of ir.elements) {
    if (e.kind === 'intermediateCatch' && e.event.type === 'link') links.set(`${e.scope}\u0000${e.event.name}`, e.id);
  }
  const reach = new Map<string, boolean>();
  const empty: readonly never[] = [];

  const graph: Graph = {
    ir,
    rootScope: root.id,
    element(id) {
      const e = elements.get(id);
      if (!e) throw new Error(`unknown element '${id}'`);
      return e;
    },
    has: (id) => elements.has(id),
    flow(id) {
      const f = flows.get(id);
      if (!f) throw new Error(`unknown sequence flow '${id}'`);
      return f;
    },
    outgoing: (id) => outgoing.get(id) ?? empty,
    incoming: (id) => incoming.get(id) ?? empty,
    scope(id) {
      const s = scopes.get(id);
      if (!s) throw new Error(`unknown scope '${id}'`);
      return s;
    },
    innerScope(elementId) {
      const e = elements.get(elementId);
      return e?.kind === 'subProcess' ? e.inner : undefined;
    },
    elementsIn: (scopeId) => byScope.get(scopeId) ?? empty,
    boundaries: (activityId) => boundaries.get(activityId) ?? empty,
    linkTarget: (scopeId, name) => links.get(`${scopeId}\u0000${name}`),
    canReach(from, to, avoid) {
      const memo = `${from}\u0000${to}\u0000${avoid}`;
      const known = reach.get(memo);
      if (known !== undefined) return known;
      const seen = new Set<string>([from]);
      const queue = [from];
      let found = from === to;
      while (!found && queue.length > 0) {
        const at = queue.shift() as string;
        if (at === avoid && at !== from) continue;
        const next: string[] = (outgoing.get(at) ?? []).map((f) => f.target);
        for (const b of boundaries.get(at) ?? []) next.push(b.id);
        const node = elements.get(at);
        if (node?.kind === 'intermediateThrow' && node.event.type === 'link') {
          const target = node.event.target ?? links.get(`${node.scope}\u0000${node.event.name}`);
          if (target) next.push(target);
        }
        for (const n of next) {
          if (n === to) {
            found = true;
            break;
          }
          if (!seen.has(n) && n !== avoid) {
            seen.add(n);
            queue.push(n);
          }
        }
      }
      reach.set(memo, found);
      return found;
    },
  };
  cache.set(ir, graph);
  return graph;
}
