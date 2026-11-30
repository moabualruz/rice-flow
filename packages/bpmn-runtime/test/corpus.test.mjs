// Gate G3 on the pure reducer: every case of the owned BPMN execution corpus (rice-flow-bpmn-corpus) tagged for the core
// (U07) and scopes (U08) units produces its expected trace. Unsupported, erroring and failing cases all fail.
import assert from 'node:assert/strict';
import test from 'node:test';
import { formatReport, runCorpus } from '@moabualruz/rice-flow-bpmn-corpus';
import { reducerSubject } from './corpus/subject.mjs';

for (const tag of ['core', 'scopes', 'compensation', 'transaction', 'multi-instance']) {
  test(`execution corpus cases tagged ${tag} pass on the reducer`, async () => {
    const report = await runCorpus(reducerSubject, { tags: [tag] });
    assert.ok(report.ok, formatReport(report));
    assert.ok(report.total > 0);
  });
}
