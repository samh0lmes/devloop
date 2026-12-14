import test from 'node:test';
import assert from 'node:assert/strict';
import { configSchema, example, loginCredential } from '../src/config.ts';
import { browserRedactor } from '../src/actions.ts';

const login = { email: 'DEVLOOP_TEST_EMAIL', password: 'DEVLOOP_TEST_PASSWORD', defaults: { email: 'qa@example.com', password: 'SENTINEL-default-pw' } };

test('login credentials prefer the environment and fall back to the configured default', () => {
  delete process.env.DEVLOOP_TEST_PASSWORD;
  assert.equal(loginCredential(login, 'password'), 'SENTINEL-default-pw');
  process.env.DEVLOOP_TEST_PASSWORD = 'SENTINEL-env-pw';
  try { assert.equal(loginCredential(login, 'password'), 'SENTINEL-env-pw'); }
  finally { delete process.env.DEVLOOP_TEST_PASSWORD; }
});

test('browser output redacts both the default and the environment password', () => {
  const cfg = configSchema.parse(structuredClone(example));
  const p = cfg.projects.demo;
  p.browser = { ...p.browser!, external: { url: 'https://app-{pr}.example.test', ready: { checkRun: 'x', path: '/up', timeoutSeconds: 60 }, prepare: [], login } };
  process.env.DEVLOOP_TEST_PASSWORD = 'SENTINEL-env-pw';
  try {
    const out = browserRedactor(p)('typed SENTINEL-default-pw then SENTINEL-env-pw; HTTP 422');
    assert.doesNotMatch(out, /SENTINEL/);
    assert.match(out, /HTTP 422/);
  } finally { delete process.env.DEVLOOP_TEST_PASSWORD; }
});
