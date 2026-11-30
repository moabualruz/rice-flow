import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expectedAsActual } from '../src/index.ts';

/** An exactly conforming engine: it reports every expected value and the expected error flag. */
export function echoEngine(mutate = () => undefined) {
  return {
    name: 'echo',
    version: '1',
    load: (input) => input.folder,
    evaluate: (_model, testCase) =>
      mutate(testCase) ?? {
        status: 'evaluated',
        results: Object.fromEntries(testCase.results.map((r) => [r.name, { value: expectedAsActual(r.expected), ...(r.errorResult ? { errors: ['expected error'] } : {}) }])),
      },
  };
}

/** The published scoreboard (docs/index.html at the pinned commit): product name and version to succeeded and total. */
export function publishedScoreboard(corpusDir) {
  const html = readFileSync(join(corpusDir, 'docs/index.html'), 'utf8');
  const board = new Map();
  for (const match of html.matchAll(/overview_(.+?)_([^_"]+)\.html[\s\S]*?Succeeded:&nbsp;<b>(\d+)\/(\d+)/g)) {
    const key = `${match[1]}@${match[2]}`;
    if (!board.has(key)) board.set(key, { succeeded: Number(match[3]), total: Number(match[4]) });
  }
  return board;
}

/** Every published vendor result: its product name, version and CSV text. */
export function publishedResults(corpusDir) {
  const root = join(corpusDir, 'TestResults');
  const out = [];
  for (const vendor of readdirSync(root).sort()) {
    for (const version of readdirSync(join(root, vendor)).sort()) {
      const props = Object.fromEntries(
        readFileSync(join(root, vendor, version, 'tck_results.properties'), 'utf8')
          .split('\n')
          .filter((line) => line.includes('=') && !line.startsWith('#'))
          .map((line) => [line.slice(0, line.indexOf('=')).trim(), line.slice(line.indexOf('=') + 1).trim()]),
      );
      out.push({ vendor, product: props['product.name'], version: props['product.version'], csv: readFileSync(join(root, vendor, version, 'tck_results.csv'), 'utf8') });
    }
  }
  return out;
}
