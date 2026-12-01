// Runs the corpus against the pure reducer and prints the per-clause report. Not part of the gate: the engine units
// (U07, U08) gate on their own selections; this report shows the whole corpus at once.
//
//   npm run reducer-report -w @moabualruz/rice-flow-bpmn-corpus [-- --tags core] [-- --json]
import { parseArgs } from 'node:util';
import { formatReport, runCorpus } from '../src/index.ts';
import { reducerSubject } from './reducer-subject.mjs';

const { values } = parseArgs({ options: { tags: { type: 'string' }, clauses: { type: 'string' }, json: { type: 'boolean' }, 'default-bindings': { type: 'boolean' } } });
const selection = {
  ...(values.tags ? { tags: values.tags.split(',') } : {}),
  ...(values.clauses ? { clauses: values.clauses.split(',') } : {}),
};
const subject = values['default-bindings'] ? { ...reducerSubject, name: `${reducerSubject.name} with default task bindings`, defaultBindings: true } : reducerSubject;
const report = await runCorpus(subject, selection);
console.log(values.json ? JSON.stringify(report, null, 2) : formatReport(report));
