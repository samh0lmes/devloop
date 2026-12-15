import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { configSchema, example, loginCredential, missingLoginMessage, resolveModels } from '../src/config.ts';
import { browserRedactor } from '../src/actions.ts';
import { Store, newRun } from '../src/state.ts';
import { signIn } from '../src/external-browser.ts';
import { Infrastructure } from '../src/contract.ts';
import { chromeInstalled, form, loginServer } from './login-server.ts';

const login = { email: 'DEVLOOP_TEST_EMAIL', password: 'DEVLOOP_TEST_PASSWORD' };

function home(password?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'devloop-cred-'));
  const writeConfig = (value?: string) => writeFileSync(join(dir, 'config.json'),
    JSON.stringify({ projects: { demo: { browser: { external: { login: { ...login, defaults: value ? { email: 'qa@example.com', password: value } : undefined } } } } } }));
  writeConfig(password);
  process.env.DEVLOOP_HOME = dir;
  delete process.env.DEVLOOP_TEST_PASSWORD;
  return { dir, writeConfig };
}
function run(dir: string, password: string) {
  const cfg = configSchema.parse(structuredClone(example));
  const p = cfg.projects.demo;
  p.browser = { ...p.browser!, external: { url: 'https://app-{pr}.example.test', ready: { checkRun: 'x', path: '/up', timeoutSeconds: 60 }, prepare: [], login: { ...login, form, defaults: { email: 'qa@example.com', password } } } };
  return newRun(dir, 'demo', 'DEMO-9', p, resolveModels(cfg, p, {}), cfg.limits);
}

test('login credentials prefer the environment, then the current private config', (t) => {
  const { writeConfig } = home('SENTINEL-first');
  t.after(() => { delete process.env.DEVLOOP_HOME; delete process.env.DEVLOOP_TEST_PASSWORD; });
  assert.equal(loginCredential(login, 'password', 'demo'), 'SENTINEL-first');
  process.env.DEVLOOP_TEST_PASSWORD = 'SENTINEL-env';
  assert.equal(loginCredential(login, 'password', 'demo'), 'SENTINEL-env');
  delete process.env.DEVLOOP_TEST_PASSWORD;
  writeConfig('SENTINEL-rotated');
  assert.equal(loginCredential(login, 'password', 'demo'), 'SENTINEL-rotated');
});

test('missing credentials fail with an actionable message that holds no value', (t) => {
  home();
  t.after(() => { delete process.env.DEVLOOP_HOME; });
  assert.equal(loginCredential(login, 'password', 'demo'), undefined);
  const message = missingLoginMessage(login, 'password', 'demo');
  assert.match(message, /DEVLOOP_TEST_PASSWORD/);
  assert.match(message, /browser\.external\.login\.defaults\.password/);
});

test('browser output redacts the default and the environment password', (t) => {
  const { dir } = home('SENTINEL-default-pw');
  t.after(() => { delete process.env.DEVLOOP_HOME; delete process.env.DEVLOOP_TEST_PASSWORD; });
  process.env.DEVLOOP_TEST_PASSWORD = 'SENTINEL-env-pw';
  const r = run(dir, 'SENTINEL-default-pw');
  const out = browserRedactor(r.p, 'demo')('typed SENTINEL-default-pw then SENTINEL-env-pw; HTTP 422');
  assert.doesNotMatch(out, /SENTINEL/);
  assert.match(out, /HTTP 422/);
});

test('saved snapshots never hold login values and a resumed run uses the current config', (t) => {
  const { dir, writeConfig } = home('SENTINEL-saved-pw');
  t.after(() => { delete process.env.DEVLOOP_HOME; });
  const db = new Store(join(dir, 'demo'));
  t.after(() => db.db.close());
  const r = run(dir, 'SENTINEL-saved-pw');
  db.save(r, 'start');
  db.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  for (const file of ['state.sqlite', 'state.sqlite-wal'])
    try { assert.ok(!readFileSync(join(dir, 'demo', file)).includes('SENTINEL-saved-pw'), file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM runs WHERE data LIKE ?').get('%SENTINEL%')?.n, 0);
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM events WHERE payload LIKE ?').get('%SENTINEL%')?.n, 0);
  const resumed = db.load(r.key)!;
  assert.equal(resumed.p.browser!.external!.login!.password, 'DEVLOOP_TEST_PASSWORD');
  assert.equal(resumed.p.browser!.external!.login!.defaults, undefined);
  writeConfig('SENTINEL-rotated-pw');
  assert.equal(loginCredential(resumed.p.browser!.external!.login!, 'password', resumed.project), 'SENTINEL-rotated-pw');
});

test('opening a store scrubs snapshots saved with login values and keeps the history', (t) => {
  const { dir } = home('SENTINEL-legacy-pw');
  t.after(() => { delete process.env.DEVLOOP_HOME; });
  const first = new Store(join(dir, 'demo'));
  const r = run(dir, 'SENTINEL-legacy-pw');
  first.save(r, 'start');
  first.db.prepare('UPDATE runs SET data=? WHERE ticket=?').run(JSON.stringify(r), r.key);
  first.db.close();
  const raw = new DatabaseSync(join(dir, 'demo', 'state.sqlite'));
  assert.equal(raw.prepare('SELECT count(*) AS n FROM runs WHERE data LIKE ?').get('%SENTINEL-legacy-pw%')?.n, 1);
  raw.close();
  const db = new Store(join(dir, 'demo'));
  t.after(() => db.db.close());
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM runs WHERE data LIKE ?').get('%SENTINEL%')?.n, 0);
  assert.equal(db.load(r.key)?.key, r.key);
  assert.equal(db.logs(r.key).length, 1);
  db.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  for (const file of ['state.sqlite', 'state.sqlite-wal'])
    try { assert.ok(!readFileSync(join(dir, 'demo', file)).includes('SENTINEL-legacy-pw'), file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
});

test('sign-in saves a private session for the agent and keeps the password to itself', { skip: !chromeInstalled && 'Google Chrome is not installed' }, async (t) => {
  const site = await loginServer({ email: 'qa@example.com', password: 'SENTINEL-site-pw' }, 'SESSION-value-1f9e');
  t.after(() => site.close());
  const { dir } = home('SENTINEL-site-pw');
  t.after(() => { delete process.env.DEVLOOP_HOME; });
  const r = run(dir, 'SENTINEL-site-pw');
  const file = join(dir, 'session.json');
  await signIn(r, r.p.browser!.external!.login!, site.origin, site.origin, file, (v) => v, AbortSignal.timeout(60000));
  const saved = readFileSync(file, 'utf8');
  assert.match(saved, /SESSION-value-1f9e/);
  assert.doesNotMatch(saved, /SENTINEL-site-pw/);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('a rejected sign-in fails with an actionable message that holds no credential', { skip: !chromeInstalled && 'Google Chrome is not installed' }, async (t) => {
  const site = await loginServer({ email: 'qa@example.com', password: 'SENTINEL-site-pw' }, 'SESSION-value-1f9e');
  t.after(() => site.close());
  const { dir } = home('SENTINEL-wrong-pw');
  t.after(() => { delete process.env.DEVLOOP_HOME; });
  const r = run(dir, 'SENTINEL-wrong-pw');
  await assert.rejects(
    signIn(r, r.p.browser!.external!.login!, site.origin, site.origin, join(dir, 'session.json'), browserRedactor(r.p, 'demo'), AbortSignal.timeout(90000)),
    (error: Error) => error instanceof Infrastructure && /did not accept the credentials/.test(error.message) && /browser\.external\.login\.form/.test(error.message) && !/SENTINEL|qa@example/.test(error.message),
  );
});

test('a run saved before login.form existed signs in with the form from the current config', { skip: !chromeInstalled && 'Google Chrome is not installed' }, async (t) => {
  const site = await loginServer({ email: 'qa@example.com', password: 'SENTINEL-site-pw' }, 'SESSION-value-1f9e');
  t.after(() => site.close());
  const { dir } = home('SENTINEL-site-pw');
  t.after(() => { delete process.env.DEVLOOP_HOME; });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ projects: { demo: { browser: { external: { login: { ...login, form, defaults: { email: 'qa@example.com', password: 'SENTINEL-site-pw' } } } } } } }));
  const r = run(dir, 'SENTINEL-site-pw');
  const old = { ...r.p.browser!.external!.login! } as Record<string, unknown>;
  delete old.form;
  await signIn(r, old as never, site.origin, site.origin, join(dir, 'session.json'), (v) => v, AbortSignal.timeout(60000));
  assert.match(readFileSync(join(dir, 'session.json'), 'utf8'), /SESSION-value-1f9e/);
  delete (old as { form?: unknown }).form;
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ projects: { demo: { browser: { external: { login } } } } }));
  await assert.rejects(signIn(r, old as never, site.origin, site.origin, join(dir, 's2.json'), (v) => v, AbortSignal.timeout(60000)), /login\.form is missing/);
});
