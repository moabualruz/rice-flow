// Reviews a temporalio/api bump: compares the RPC inventory of a candidate proto tree with the vendored one and prints
// every added or removed RPC, changed request namespace field and changed /api/v1 binding. Run it before replacing
// vendor/temporalio-api, paste its output into the change description, then run `tools/generate-temporal.ts --fetch`
// with the new pins and classify any new RPC in the access table.
//
//   npx tsx tools/temporal-proto-diff.ts --candidate <path to a temporalio/api checkout> [--base <proto root>] [--fail-on-change]

import { join } from 'node:path';
import { isMain } from '../../../scripts/is-main.mjs';
import { PACKAGE_ROOT } from './generate-temporal.ts';
import { apiV1Bindings, type RpcInventoryEntry, readInventory } from './proto-inventory.ts';

export interface InventoryDiff {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
}

const bindingKey = (entry: RpcInventoryEntry) =>
  apiV1Bindings(entry)
    .map((binding) => `${binding.method} ${binding.path} body=${binding.body ?? '-'}`)
    .sort()
    .join('; ');

export function diffInventories(base: readonly RpcInventoryEntry[], candidate: readonly RpcInventoryEntry[]): InventoryDiff {
  const before = new Map(base.map((entry) => [entry.grpcPath, entry]));
  const after = new Map(candidate.map((entry) => [entry.grpcPath, entry]));
  const added = [...after.keys()].filter((path) => !before.has(path)).sort();
  const removed = [...before.keys()].filter((path) => !after.has(path)).sort();
  const changed: string[] = [];
  for (const [path, old] of before) {
    const next = after.get(path);
    if (!next) continue;
    if (old.namespaceField !== next.namespaceField) changed.push(`${path}: namespace field ${old.namespaceField} -> ${next.namespaceField}`);
    if (old.request !== next.request || old.response !== next.response) changed.push(`${path}: messages ${old.request}/${old.response} -> ${next.request}/${next.response}`);
    if (bindingKey(old) !== bindingKey(next)) changed.push(`${path}: bindings [${bindingKey(old)}] -> [${bindingKey(next)}]`);
  }
  return { added, removed, changed };
}

function main(args: readonly string[]): number {
  const value = (name: string) => {
    const at = args.indexOf(name);
    return at === -1 ? undefined : args[at + 1];
  };
  const candidate = value('--candidate');
  if (!candidate) {
    console.error('usage: temporal-proto-diff --candidate <proto root> [--base <proto root>] [--fail-on-change]');
    return 2;
  }
  const diff = diffInventories(readInventory(value('--base') ?? join(PACKAGE_ROOT, 'vendor/temporalio-api')), readInventory(candidate));
  for (const path of diff.added) console.log(`added    ${path}`);
  for (const path of diff.removed) console.log(`removed  ${path}`);
  for (const line of diff.changed) console.log(`changed  ${line}`);
  const total = diff.added.length + diff.removed.length + diff.changed.length;
  console.log(`temporal-proto-diff: ${diff.added.length} added, ${diff.removed.length} removed, ${diff.changed.length} changed`);
  return args.includes('--fail-on-change') && total > 0 ? 1 : 0;
}

if (isMain(import.meta)) process.exitCode = main(process.argv.slice(2));
