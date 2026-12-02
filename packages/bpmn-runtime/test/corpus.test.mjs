// The corpus gate is the U09 ratchet (`rice-flow-bpmn-corpus` corpus/reducer-passing.json, coordinator ruling): every case
// it lists must pass on the reducer, and newly passing cases are added to it in the change that makes them pass. This
// test only checks that the cases tagged for the core (U07) and scopes (U08) units are all in that list. Until the
// ratchet lands, it is skipped.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { CORPUS_DIR, loadCorpus } from '@moabualruz/rice-flow-bpmn-corpus';

const ratchet = join(CORPUS_DIR, 'reducer-passing.json');

for (const tag of ['core', 'scopes', 'compensation', 'transaction', 'multi-instance']) {
  test(`every corpus case tagged ${tag} is in the reducer ratchet`, { skip: existsSync(ratchet) ? false : 'the reducer ratchet has not landed' }, () => {
    const pinned = new Set(JSON.parse(readFileSync(ratchet, 'utf8')));
    // Ad hoc cases (also tagged scopes) join with the ad hoc engine change (#35).
    const tagged = loadCorpus().cases.filter((c) => c.effectiveTags.includes(tag) && !c.effectiveTags.includes('adhoc'));
    assert.ok(tagged.length > 0);
    assert.deepEqual(
      tagged.map((c) => c.id).filter((id) => !pinned.has(id)),
      [],
    );
  });
}
