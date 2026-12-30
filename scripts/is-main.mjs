import { existsSync, realpathSync } from 'node:fs';

// Node 24.0 and 24.1 lack import.meta.main. The loader resolves links in the module filename but not in argv.
export function isMain(meta) {
  const entry = process.argv[1];
  return meta.main ?? Boolean(entry && existsSync(entry) && realpathSync(entry) === meta.filename);
}
