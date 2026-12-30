// The schema check hands every model to the validator, owned cases and vendored upstream files alike.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CORPUS_DIR } from '../src/index.ts';

const script = fileURLToPath(new URL('../tools/validate-xsd.sh', import.meta.url));

test('every model of the corpus reaches the schema check, and one refusal fails it', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'validate-xsd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seen = join(dir, 'seen');
  writeFileSync(join(dir, 'BPMN20.xsd'), '');
  writeFileSync(join(dir, 'xmllint'), '#!/usr/bin/env bash\nshift 3\nprintf \'%s\\n\' "$@" >> "$SEEN"\nfor f; do case "$f" in $REFUSE) exit 1 ;; esac; done\n');
  chmodSync(join(dir, 'xmllint'), 0o755);
  const run = (refuse) =>
    spawnSync('bash', [script, dir], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, SEEN: seen, REFUSE: refuse },
      encoding: 'utf8',
    });

  const all = run('none');
  assert.equal(all.status, 0, all.stderr);
  const models = readdirSync(CORPUS_DIR, { recursive: true })
    .filter((file) => /\.(bpmn|bpmn20\.xml)$/.test(file))
    .map((file) => join(CORPUS_DIR, file))
    .sort();
  assert.ok(models.some((file) => file.includes(`${sep}upstream${sep}`)));
  assert.deepEqual(readFileSync(seen, 'utf8').trim().split('\n').sort(), models);
  assert.notEqual(run('*/upstream/*').status, 0);
});
