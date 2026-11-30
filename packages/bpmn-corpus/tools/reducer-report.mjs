// Runs the corpus against the pure reducer and prints the per-clause report, including every failing case. The gate is
// test/reducer-ratchet.test.mjs (pinned passing ids in corpus/reducer-passing.json); this report shows the open work.
//
//   npm run reducer-report -w @moabualruz/rice-flow-bpmn-corpus [-- --tags core] [-- --json] [-- --pin]
//
// --pin adds every passing case of a full run (no selection, no --default-bindings) to corpus/reducer-passing.json. It
// never removes an id: a listed case that fails is a regression for the ratchet test to report.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { CORPUS_DIR, formatReport, runCorpus } from '../src/index.ts';
import { reducerSubject } from './reducer-subject.mjs';

const { values } = parseArgs({
  options: { tags: { type: 'string' }, clauses: { type: 'string' }, json: { type: 'boolean' }, 'default-bindings': { type: 'boolean' }, pin: { type: 'boolean' } },
});
const selection = {
  ...(values.tags ? { tags: values.tags.split(',') } : {}),
  ...(values.clauses ? { clauses: values.clauses.split(',') } : {}),
};
if (values.pin && (Object.keys(selection).length || values['default-bindings'])) throw new Error('--pin needs a full run without --default-bindings');
const subject = values['default-bindings'] ? { ...reducerSubject, name: `${reducerSubject.name} with default task bindings`, defaultBindings: true } : reducerSubject;
const report = await runCorpus(subject, selection);
console.log(values.json ? JSON.stringify(report, null, 2) : formatReport(report));
if (values.pin) {
  const file = join(CORPUS_DIR, 'reducer-passing.json');
  let pinned = [];
  try {
    pinned = JSON.parse(readFileSync(file, 'utf8'));
  } catch {}
  const passing = report.outcomes.filter((outcome) => outcome.status === 'passed').map((outcome) => outcome.id);
  writeFileSync(file, `${JSON.stringify([...new Set([...pinned, ...passing])].sort(), null, 2)}\n`);
  console.log(`pinned ${passing.length} passing case(s) in ${file}`);
}
