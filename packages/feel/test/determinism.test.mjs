// Determinism: the same programs give byte-identical results across runs, host time zones and locales, and never read
// the host clock (now() and today() come from the injected environment).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const probe = fileURLToPath(new URL('./fixtures/determinism-probe.mjs', import.meta.url));

function runProbe(env) {
  const r = spawnSync(process.execPath, [probe], { env: { ...process.env, ...env }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

test('results are identical across runs, time zones and locales', () => {
  const baseline = runProbe({ TZ: 'UTC', LANG: 'C' });
  assert.ok(baseline.length > 1000);
  for (const env of [
    { TZ: 'UTC', LANG: 'C' },
    { TZ: 'America/Los_Angeles', LANG: 'en_US.UTF-8' },
    { TZ: 'Asia/Kolkata', LANG: 'de_DE.UTF-8', LC_ALL: 'de_DE.UTF-8' },
    { TZ: 'Pacific/Chatham', LANG: 'ar_EG.UTF-8' },
  ]) {
    assert.equal(runProbe(env), baseline, JSON.stringify(env));
  }
});
