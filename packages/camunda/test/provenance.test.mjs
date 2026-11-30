// Every third-party fixture is listed in PROVENANCE.json with its source repository, pinned commit, path, license and
// sha256, and its repository license text is vendored beside it. An unlisted, altered or unlicensed file fails.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('./fixtures/', import.meta.url);
const provenance = JSON.parse(readFileSync(new URL('PROVENANCE.json', root), 'utf8'));
const ALLOWED = new Set(['Apache-2.0', 'MIT']);
const vendored = ['camunda8', 'camunda7'].filter((d) => existsSync(new URL(`${d}/`, root))).flatMap((d) => readdirSync(new URL(`${d}/`, root)).map((f) => `${d}/${f}`));

test('every vendored fixture is listed exactly once and every listed file exists', () => {
  const listed = provenance.map((p) => p.file);
  assert.equal(new Set(listed).size, listed.length);
  assert.deepEqual([...listed].sort(), [...vendored].sort());
});

for (const entry of provenance) {
  test(`${entry.file}: digest, pinned commit and license`, () => {
    const bytes = readFileSync(new URL(entry.file, root));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256);
    assert.match(entry.commit, /^[0-9a-f]{40}$/);
    assert.ok(ALLOWED.has(entry.license), entry.license);
    assert.ok(entry.repo && entry.path && entry.licenseFile);
    const license = new URL(`licenses/${entry.repo.replace('/', '__')}__LICENSE`, root);
    assert.ok(existsSync(license), `license text for ${entry.repo}`);
    const text = readFileSync(license, 'utf8');
    assert.ok(entry.license === 'MIT' ? text.includes('Permission is hereby granted, free of charge') : text.includes('Apache License') && text.includes('Version 2.0'));
  });
}
