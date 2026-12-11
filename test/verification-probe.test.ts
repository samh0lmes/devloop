import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
const argv = [
  '--input-type=module',
  '-e',
  readFileSync(
    new URL('../src/verification-probe.mjs', import.meta.url),
    'utf8',
  ),
  '--',
];
test('verification checks executables, loops back successfully and redacts failed service URLs', () => {
  execFileSync(process.execPath, [
    ...argv,
    JSON.stringify({ bins: ['node'], env: [], browser: true }),
  ]);
  const missing = spawnSync(
    process.execPath,
    [...argv, JSON.stringify({ bins: ['missing-devloop-tool'], env: [] })],
    { encoding: 'utf8' },
  );
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Missing verification executable/);
  const service = spawnSync(
    process.execPath,
    [...argv, JSON.stringify({ bins: [], env: ['REDIS_URL'] })],
    {
      encoding: 'utf8',
      env: { ...process.env, REDIS_URL: 'redis://:secret@127.0.0.1:0/0' },
    },
  );
  assert.equal(service.status, 1);
  assert.match(service.stderr, /REDIS_URL failed/);
  assert.doesNotMatch(service.stderr, /secret/);
});
