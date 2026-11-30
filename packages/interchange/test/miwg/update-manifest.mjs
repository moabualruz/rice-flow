// Rewrites manifest.json from a fresh observation of every reference model, keeping the reason recorded for each known
// loss. A new loss gets the reason "UNREVIEWED", which the G2 test refuses until a person writes the real reason.
//
//   node --import tsx packages/interchange/test/miwg/update-manifest.mjs
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { observe } from './observe.mjs';
import { referenceModels } from './vendor-corpus.mjs';

const path = join(dirname(fileURLToPath(import.meta.url)), 'manifest.json');
const previous = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
const manifest = {};
for (const file of referenceModels()) {
  const { losses, idempotent, hashStable, secondReadWarnings, ...rest } = await observe(file);
  const reasons = new Map((previous[file]?.knownLosses ?? []).map((entry) => [entry.diff, entry.reason]));
  manifest[file] = { ...rest, knownLosses: losses.map((diff) => ({ diff, reason: reasons.get(diff) ?? 'UNREVIEWED' })) };
  if (!idempotent || !hashStable || secondReadWarnings.length > 0) console.error(`${file}: export is not a fixed point (${secondReadWarnings.length} second-read warnings)`);
}
writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`wrote ${Object.keys(manifest).length} models`);
