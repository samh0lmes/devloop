import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { configSchema, example, resolveModels } from '../src/config.ts';
import { bare, git, origin, work } from '../src/git.ts';
import { execute } from '../src/engine.ts';
import { rebaseRun } from '../src/rebase.ts';
import { newRun, Store } from '../src/state.ts';

async function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'devloop-rebase-')));
  const upstream = join(root, 'upstream');
  const signal = AbortSignal.timeout(20000);
  const cfg = configSchema.parse(example);
  const p = { ...cfg.projects.demo, repoPath: upstream };
  const run = newRun(root, 'demo', 'DEMO-1', p, resolveModels(cfg, p, {}), cfg.limits);
  const db = new Store(join(root, 'demo'));
  const oldPath = process.env.PATH;
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  t.after(() => {
    process.env.PATH = oldPath;
    db.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(join(root, 'git'), '#!/usr/bin/env node\n' +
    'const args = process.argv.slice(2).map(arg => arg === ' + JSON.stringify(origin(run)) +
    ' ? ' + JSON.stringify(upstream) + ' : arg);' +
    'process.exit(require("node:child_process").spawnSync(' + JSON.stringify(realGit) +
    ',args,{stdio:"inherit"}).status ?? 1);', { mode: 0o700 });
  writeFileSync(join(root, 'gh'), '#!/bin/sh\nprintf "%s\\n" example-user\n', { mode: 0o700 });
  await git(['init', '-b', 'main', upstream], signal);
  await git(['remote', 'add', 'origin', origin(run)], signal, upstream);
  process.env.PATH = root + ':' + oldPath;
  const save = async (cwd: string, message: string) => {
    await git(['add', '-A'], signal, cwd);
    await git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', message], signal, cwd);
    return git(['rev-parse', 'HEAD'], signal, cwd);
  };
  writeFileSync(join(upstream, 'shared'), 'original\n');
  const base = await save(upstream, 'Initial base');
  await git(['clone', '--bare', upstream, bare(run)], signal);
  await git(['--git-dir', bare(run), 'worktree', 'add', '-b', run.branch, work(run), base], signal);
  Object.assign(run, { base, head: base, stage: 'implement', status: 'blocked' });
  return { root, upstream, run, base, db, signal, save };
}

test('rebases committed and dirty work, preserves the old checkout, and reviews before publishing', async (t) => {
  const { run, db, signal, save, upstream } = await fixture(t);
  const before = work(run);
  writeFileSync(join(before, 'committed'), 'ticket changes\n');
  run.head = await save(before, 'Ticket changes');
  writeFileSync(join(before, 'shared'), 'dirty tracked change\n');
  writeFileSync(join(before, 'untracked'), 'dirty untracked file\n');
  writeFileSync(join(upstream, 'upstream'), 'new dependency\n');
  const base = await save(upstream, 'New upstream dependency');
  run.turns = 2;
  run.rounds = 1;
  run.approval = run.verified = run.head;
  run.decisions = [{ response: 'Keep the approved scope.', stage: 'implement', at: 'fixture' }];
  const verdict = { summary: 'Clean', findings: [], humanQA: [] };
  run.stage = 'review';
  db.save(run, 'review', { base: run.base, head: run.head, decisionCount: 1, result: verdict });
  run.stage = 'implement';
  db.save(run, 'blocked');
  const result = await rebaseRun(run, db, signal);
  assert.equal(result.changed, true);
  const restored = db.load(run.key)!;
  assert.equal(restored.base, base);
  assert.equal(restored.approval, undefined);
  assert.equal(restored.verified, undefined);
  assert.equal(restored.stage, 'setup');
  assert.equal(restored.reviewAfterSetup, true);
  assert.equal(restored.priorReviewRounds, 1);
  assert.deepEqual(restored.decisions, run.decisions);
  assert.equal(readFileSync(join(before, 'shared'), 'utf8'), 'dirty tracked change\n');
  assert.equal(await git(['rev-parse', 'HEAD'], signal, before), run.head);
  for (const [file, contents] of Object.entries({ shared: 'dirty tracked change\n',
    committed: 'ticket changes\n', untracked: 'dirty untracked file\n', upstream: 'new dependency\n' })) {
    assert.equal(readFileSync(join(work(restored), file), 'utf8'), contents);
  }
  const calls: string[] = [];
  await execute(restored, {
    async setup() { calls.push('setup'); },
    async checkReviewRunner() {},
    async implement() { assert.fail('Rebase should preserve implementation'); },
    async review() { calls.push('review'); return verdict; },
    async checks() { calls.push('checks'); return [{ name: 'test', exit: 0, output: '' }]; },
    async publish() { calls.push('publish'); return 'https://example.invalid/pr/1'; },
    async ci() {}, async teardown() {}, async handoff() {},
  } as unknown as Parameters<typeof execute>[1], db, signal);
  assert.equal(restored.status, 'done', restored.reason);
  assert.deepEqual(calls, ['setup', 'review', 'checks', 'publish']);
  assert.equal(restored.rounds, 2);
});

test('leaves the checkpoint untouched on conflict and accepts a prepared patch for the exact new base', async (t) => {
  const { root, run, db, signal, save, upstream, base: originalBase } = await fixture(t);
  const before = work(run);
  writeFileSync(join(before, 'shared'), 'ticket version\n');
  run.head = await save(before, 'Ticket change');
  writeFileSync(join(before, 'untracked'), 'keep original edits\n');
  writeFileSync(join(upstream, 'shared'), 'upstream version\n');
  const base = await save(upstream, 'Conflicting upstream change');
  db.save(run, 'blocked');
  await assert.rejects(() => rebaseRun(run, db, signal), /did not change the saved run/);
  assert.equal(db.load(run.key)?.base, originalBase);
  assert.equal(await git(['rev-parse', 'HEAD'], signal, before), run.head);
  assert.equal(readFileSync(join(before, 'untracked'), 'utf8'), 'keep original edits\n');
  const patch = join(root, 'resolved.patch');
  writeFileSync(join(upstream, 'shared'), 'resolved version\n');
  writeFileSync(patch, (await git(['diff', '--binary'], signal, upstream)) + '\n');
  await assert.rejects(() => rebaseRun(run, db, signal, { path: patch, base: originalBase }), /patch base differs/);
  await rebaseRun(run, db, signal, { path: patch, base });
  const restored = db.load(run.key)!;
  assert.equal(readFileSync(join(work(restored), 'shared'), 'utf8'), 'resolved version\n');
  assert.equal(readFileSync(join(before, 'shared'), 'utf8'), 'ticket version\n');
});

test('configured signing survives rebase including a dirty checkpoint', async t => {
  if (spawnSync('gpg', ['--version'], { stdio: 'ignore' }).status !== 0) return t.skip('Requires GnuPG');
  const {run,db,signal,upstream,save} = await fixture(t);
  // GnuPG's Unix socket path can exceed the macOS limit under the default TMPDIR.
  const home = mkdtempSync('/tmp/dl-gpg-');
  const previous = process.env.HOME;
  process.env.HOME = home;
  const env = {HOME:home, PATH:process.env.PATH};
  t.after(() => {
    process.env.HOME = previous;
    try { execFileSync('gpgconf', ['--kill','all'], {env}); }
    finally { rmSync(home,{recursive:true,force:true}); }
  });
  const gpg = (...args:string[]) => execFileSync('gpg', ['--batch', ...args], {env,encoding:'utf8'});
  gpg('--pinentry-mode','loopback','--passphrase','','--quick-gen-key','Fixture <fixture@example.invalid>','ed25519','sign','1d');
  const signingKey = gpg('--with-colons','--list-secret-keys').split('\n').find(line=>line.startsWith('fpr:'))?.split(':')[9];
  assert.ok(signingKey);
  run.p.commitSigning = { name:'Fixture',email:'fixture@example.invalid',signingKey };
  writeFileSync(join(work(run),'ticket'),'first');
  run.head = await save(work(run),'first');
  writeFileSync(join(work(run),'ticket'),'second');
  writeFileSync(join(upstream,'base'),'update');
  await save(upstream,'advance');
  await rebaseRun(run,db,signal);
  const saved = db.load(run.key);
  assert.ok(saved?.base);
  assert.equal(await git(['log','--format=%G?',saved.base+'..HEAD'],signal,work(saved)), 'G\nG');
});
