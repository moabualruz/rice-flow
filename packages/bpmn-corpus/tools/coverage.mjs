// Prints case counts per BPMN 2.0.2 clause, with each clause's tags and status (no engine needed).
//
//   npm run coverage -w @moabualruz/rice-flow-bpmn-corpus
import { coverage, loadCorpus } from '../src/index.ts';

const corpus = loadCorpus();
let uncovered = 0;
for (const { clause, cases } of coverage(corpus)) {
  if (cases === 0 && clause.status === 'required') uncovered += 1;
  console.log(`${clause.id.padEnd(8)} ${String(cases).padStart(3)}  ${clause.status.padEnd(14)} ${clause.tags.join(',').padEnd(16)} ${clause.title}`);
}
const adapted = corpus.cases.filter((testCase) => testCase.source.origin !== 'owned').length;
console.log(`${corpus.cases.length} cases (${corpus.cases.length - adapted} owned, ${adapted} adapted); ${uncovered} required clauses without a case`);
process.exitCode = uncovered ? 1 : 0;
