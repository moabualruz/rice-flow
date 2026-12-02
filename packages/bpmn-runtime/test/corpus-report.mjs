// Prints the reducer's corpus report: node --import tsx test/corpus-report.mjs [tag ...]
import { formatReport, runCorpus } from '@moabualruz/rice-flow-bpmn-corpus';
import { reducerSubject } from '../../bpmn-corpus/tools/reducer-subject.mjs';

const tags = process.argv.slice(2);
const report = await runCorpus(reducerSubject, tags.length ? { tags } : {});
console.log(formatReport(report));
