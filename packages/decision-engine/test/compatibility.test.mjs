// Closure pins and entry purity (PR17 acceptance criterion 1). The observed runtime import closure of
// each entry point is bound to exact lockfile resolved/integrity values; the owned evaluation path
// loads no third-party code, and the measured candidate is reachable only from its own worker module.

import assert from 'node:assert/strict';
import test from 'node:test';
import { diagnoseEntry } from '../dist/editor.js';
import { evaluatorIdentity } from '../dist/index.js';
import { runtimeClosure } from './tck/closure.mjs';

/** Exact closure pins recorded for PR17 (package-lock.json at the PR17 base). */
export const PINS = Object.freeze({
  '@floken-io/dmn': [
    '0.0.3',
    'https://registry.npmjs.org/@floken-io/dmn/-/dmn-0.0.3.tgz',
    'sha512-Aq/QkRu6t0BzOIwSFDpYt7sbL+Oc2rM4KhHQY1CfjZdL2b5RWq8sQxqvBjY+2DOsuynZyxuEQMltK0TlMru6Sg==',
  ],
  '@floken-io/feel': [
    '0.0.4',
    'https://registry.npmjs.org/@floken-io/feel/-/feel-0.0.4.tgz',
    'sha512-aKQo/Y0o7hSFTW7lwjGL7Rz3vnew0kv8EFL1SzyC72jnMCgJIXnRGQdjWychAGwf6DcMq4qRqohDmB4zAlVRPw==',
  ],
  'temporal-polyfill': [
    '1.0.5',
    'https://registry.npmjs.org/temporal-polyfill/-/temporal-polyfill-1.0.5.tgz',
    'sha512-+H/mmY74i6wXCMcjIhGuSnODcyZnc4eois2myhOyX0UqRAKNXQY5m9iB1en5jQ/n4SXtjLXo1ElBI5bmn8tZwQ==',
  ],
  'temporal-utils': [
    '1.0.3',
    'https://registry.npmjs.org/temporal-utils/-/temporal-utils-1.0.3.tgz',
    'sha512-9jbTSX3HvkOWvDpNpFzwX/d1mkCrgQgwLmVTOEiuocZGKHsrQJtttGZFmybJ2zYP5zCSZuU5ZyeS8+eOEPABiQ==',
  ],
  'fast-xml-parser': [
    '5.11.2',
    'https://registry.npmjs.org/fast-xml-parser/-/fast-xml-parser-5.11.2.tgz',
    'sha512-R9iDuNrQYeQut46cn2r2wHKn4HYzVDvDm5J1wW+koZewykv0yuO2HChTYeZtrULyHIDM9cj9TUXloCsueCQUog==',
  ],
  '@nodable/entities': [
    '3.1.0',
    'https://registry.npmjs.org/@nodable/entities/-/entities-3.1.0.tgz',
    'sha512-LsS/DjHr+uDM647Gru/cA8+J3a3HfhttwCKLyuoyN7yXTFCxKBtSgMQBvrW9yNPa2/zDRUNuGPaH5QUFoa4arQ==',
  ],
  'fast-xml-builder': [
    '1.3.1',
    'https://registry.npmjs.org/fast-xml-builder/-/fast-xml-builder-1.3.1.tgz',
    'sha512-pIM/1n3ntFXKYrUZwW7QCK0gAW7XY+wzj1YMIV3tLDvPj/V+zTGJK5e3/4WJfwj0qWw2ElNXiTixda/R+3YSug==',
  ],
  'is-unsafe': [
    '2.0.2',
    'https://registry.npmjs.org/is-unsafe/-/is-unsafe-2.0.2.tgz',
    'sha512-HgbIHPBH0KHHCcjLfGsCvhtPTVxjaAZlXjwdz7/GQC40SjSe4sfQsar8J5VFo8JOSbarkpV0OLG95bbaNd9aAQ==',
  ],
  'path-expression-matcher': [
    '1.6.2',
    'https://registry.npmjs.org/path-expression-matcher/-/path-expression-matcher-1.6.2.tgz',
    'sha512-enSlaiat05iasnzmgNxRj8reFdj3puY2QpNgP1aPIaVfT6nn9ICuPoFlKHk8EN22HcwewshO+mN2DGbkCEOtqQ==',
  ],
  strnum: ['2.5.1', 'https://registry.npmjs.org/strnum/-/strnum-2.5.1.tgz', 'sha512-UM4nTLWzQiDBseVxUGxN0wJzIk0UU89Qi7pKXz9qISo+lhviJikTuikBsK/oFRlpvYHvSdz0TVoLyQ+sEpYwxA=='],
  anynum: ['1.0.1', 'https://registry.npmjs.org/anynum/-/anynum-1.0.1.tgz', 'sha512-N6//FLET/tXYNM/F6ABca1oH6fWB+KlTt909Le28WMDBk8oaT4vY17DCrwg2MvmuqUKt3Ni4N5dGJ/EoBgcO6A=='],
  'xml-naming': [
    '0.3.0',
    'https://registry.npmjs.org/xml-naming/-/xml-naming-0.3.0.tgz',
    'sha512-ghig2TBE/H11aOVgmahA3MhimvkBr6JIYknH/Dhdk10nXwdbIqBJsbfMxpvFPG8bAw77gN29aQWvKpmVoPlvPQ==',
  ],
});

const names = (closure) => closure.packages.map((p) => p.name).sort();
function assertPinned(closure) {
  for (const p of closure.packages) {
    const pin = PINS[p.name];
    assert.ok(pin !== undefined, `unpinned runtime package ${p.name}`);
    assert.deepEqual([p.installed, p.locked, p.resolved, p.integrity], [pin[0], pin[0], pin[1], pin[2]], p.name);
    for (const file of p.files) assert.match(file.sha256, /^[0-9a-f]{64}$/);
  }
}

test('owned evaluation core loads no third-party module', () => {
  const closure = runtimeClosure(['packages/decision-engine/dist/evaluate.js', 'packages/decision-engine/dist/canonical.js', 'packages/decision-engine/dist/zones.js']);
  assert.deepEqual(names(closure), []);
});

test('public entry loads the pinned XML reader closure and never the measured candidate', () => {
  const closure = runtimeClosure(['packages/decision-engine/dist/index.js']);
  assertPinned(closure);
  assert.deepEqual(names(closure), ['@nodable/entities', 'anynum', 'fast-xml-builder', 'fast-xml-parser', 'is-unsafe', 'path-expression-matcher', 'strnum', 'xml-naming']);
});

test('editor diagnostics are owned and load no third-party module', () => {
  assert.deepEqual(names(runtimeClosure(['packages/decision-engine/dist/editor.js'])), []);
  assert.deepEqual(diagnoseEntry('>= 18', 'input-entry'), []);
  assert.equal(diagnoseEntry('matches(x, "a+")', 'input-entry')[0].code, 'feel.regex');
  assert.equal(diagnoseEntry('a + b', 'input-expression', ['a', 'b'])[0].code, 'feel.arithmetic');
});

test('measured candidate closure is pinned exactly and reachable only from its worker module', () => {
  const closure = runtimeClosure(['packages/decision-engine/dist/engines/floken.js']);
  assertPinned(closure);
  assert.deepEqual(names(closure), ['@floken-io/dmn', '@floken-io/feel', 'temporal-polyfill', 'temporal-utils']);
});

test('evaluator identities are distinct and bound to implementation digests', () => {
  const owned = evaluatorIdentity('owned');
  const floken = evaluatorIdentity('floken-guarded');
  assert.deepEqual([owned.id, owned.kind, owned.version], ['@moabualruz/rice-flow-decision-engine', 'bounded-table', '1.0.0']);
  assert.deepEqual([floken.id, floken.kind, floken.version], ['@floken-io/dmn', 'floken-guarded', '0.0.3']);
  assert.match(owned.implementationDigest, /^[0-9a-f]{64}$/);
  assert.notEqual(owned.implementationDigest, floken.implementationDigest);
});
