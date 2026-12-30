import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('published names cannot be empty', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'consumer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const names of ['', ' ', 'model,', ',model', 'model,,api', 'model, ,api']) {
    // Keep npm out of reach even if validation fails.
    const result = spawnSync(process.execPath, [join(import.meta.dirname, 'consumer-check.mjs'), '--published', names], {
      encoding: 'utf8',
      env: { ...process.env, PATH: dir, TMPDIR: dir },
    });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /usage:.*--published/);
  }
});

test('linked publish command lists packages', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'commands-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = join(dir, 'list-packages');
  symlinkSync(join(import.meta.dirname, 'publish.mjs'), link);
  const result = spawnSync(process.execPath, [link, 'list'], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /model/);
});

test('linked commands also run on Node versions without import.meta.main', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'commands-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = join(dir, 'list-packages');
  symlinkSync(join(import.meta.dirname, 'publish.mjs'), link);
  const preload = `import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      const result = next(url, context);
      if (url.endsWith('/publish.mjs')) return { ...result, source: 'delete import.meta.main;\\n' + result.source };
      return result;
    }});`;
  const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, link, 'list'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /model/);
});
