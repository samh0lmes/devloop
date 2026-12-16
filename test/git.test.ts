import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/state.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { configSchema, example, resolveModels } from '../src/config.ts';
import { newRun } from '../src/state.ts';
import { git, work, bare, clean, snapshot, guard, prepare, origin } from '../src/git.ts';
test('prepare keeps the pinned base if main advances before the stage is saved', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'devloop-pin-'));
  const cfg = configSchema.parse(example), p = cfg.projects.demo;
  const r = newRun(root, 'demo', 'DEMO-6', p, resolveModels(cfg, p, {}), cfg.limits);
  const db = new Store(join(root, 'demo'));
  const signal = new AbortController().signal;
  const priorPath = process.env.PATH;
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  t.after(() => {
    process.env.PATH = priorPath;
    db.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const remote = join(root, 'remote');
  await git(['init', '-b', 'main', remote]);
  const commit = (message: string) => git(
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@local', 'commit', '--allow-empty', '-m', message],
    signal, remote,
  );
  await commit('initial');
  p.repoPath = remote;
  await git(['remote', 'add', 'origin', origin(r)], signal, remote);
  writeFileSync(join(root, 'git'),
    '#!/usr/bin/env node\n' +
    'const args=process.argv.slice(2).map((arg)=>arg=== ' + JSON.stringify(origin(r)) +
    ' ? ' + JSON.stringify(remote) + ' : arg);' +
    'process.exit(require("node:child_process").spawnSync(' + JSON.stringify(realGit) +
    ',args,{stdio:"inherit"}).status??1);',
    { mode: 0o700 },
  );
  process.env.PATH = root + ':' + priorPath;
  r.stage = 'prepare';
  await prepare(r, signal, () => db.save(r, 'pinned_base'));
  assert.ok(r.base);
  assert.equal(db.load(r.key)!.head, undefined);
  await commit('advanced');
  const resumed = db.load(r.key)!;
  await prepare(resumed, signal, () => assert.fail('The base was already pinned'));
  assert.equal(resumed.head, r.base);
});
test('snapshot recovery adopts only its own commit and never touches primary checkout', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'devloop-git-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cfg = configSchema.parse(example),
    p = cfg.projects.demo,
    r = newRun(
      root,
      'demo',
      'DEMO-5',
      p,
      resolveModels(cfg, p, {}),
      cfg.limits,
    );
  const primary = join(root, 'primary'),
    signal = new AbortController().signal;
  mkdirSync(primary);
  mkdirSync(r.dir, { recursive: true });
  await git(['init', '-b', 'main'], signal, primary);
  writeFileSync(join(primary, 'file'), 'original');
  await git(['add', '.'], signal, primary);
  await git(
    [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@local',
      'commit',
      '-m',
      'Base',
    ],
    signal,
    primary,
  );
  await git(['clone', '--bare', '--no-local', primary, bare(r)]);
  r.base = r.head = await git(['rev-parse', 'HEAD'], signal, primary);
  await git([
    '--git-dir',
    bare(r),
    'worktree',
    'add',
    '-b',
    r.branch,
    work(r),
    r.base,
  ]);
  r.ticket = { identifier: r.key, title: 'Add an exhibit status filter', description: '', url: '',
    labels: [], comments: [], links: [] };
  r.summary = { summary: 'Support filtering by exhibit status.', decisions: [], limitations: [] };
  writeFileSync(join(work(r), 'file'), 'new');
  await snapshot(r, signal);
  assert.equal(await git(['log', '-1', '--format=%s'], signal, work(r)), 'DEMO-5: Add an exhibit status filter');
  const newSha = r.head;
  r.head = r.base;
  await snapshot(r, signal);
  assert.equal(r.head, newSha);
  await clean(r, signal);
  assert.equal(readFileSync(join(primary, 'file'), 'utf8'), 'original');
  assert.equal(
    await git(['branch', '--show-current'], signal, primary),
    'main',
  );
  r.turns += 2;
  const { protectProject } = await import('../src/redact.ts');
  process.env.DEVLOOP_TEST_WORKSPACE_VALUE = 'synthetic-workspace-value';
  t.after(() => { delete process.env.DEVLOOP_TEST_WORKSPACE_VALUE; });
  protectProject({ ...r.p, development: {
    env: { LOGIN: 'DEVLOOP_TEST_WORKSPACE_VALUE' }, port: 3000, readyPath: '/', start: ['app'],
  } });
  r.summary = { summary: 'Updated the filter.', commitMessage: 'Keep archived exhibits out of active results synthetic-workspace-value',
    decisions: [], limitations: [] };
  writeFileSync(join(work(r), 'file'), 'second revision');
  await snapshot(r, signal);
  assert.equal(await git(['log', '-1', '--format=%s'], signal, work(r)), 'Keep archived exhibits out of active results [redacted]');
  const fixed = r.head;
  r.head = newSha;
  await snapshot(r, signal);
  assert.equal(r.head, fixed);

  r.turns += 2;
  const commitFixture = (msg: string) => git(
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@test.invalid', 'commit', '-m', msg],
    signal, work(r),
  );
  writeFileSync(join(work(r), 'file'), 'legacy revision');
  await git(['add', 'file'], signal, work(r));
  const legacy = 'Devloop ' + r.key + ' snapshot ' + r.turns;
  await commitFixture(legacy);
  await snapshot(r, signal);
  const legacySha = r.head;
  assert.equal(await git(['log', '-1', '--format=%s'], signal, work(r)), legacy);

  writeFileSync(join(work(r), 'file'), 'foreign revision');
  await git(['add', 'file'], signal, work(r));
  await commitFixture('Foreign worktree change');
  await assert.rejects(() => snapshot(r, signal), /Unexpected commit during snapshot recovery/);
  await git(['reset', '--hard', legacySha!], signal, work(r));
  writeFileSync(join(work(r), 'untracked'), 'dirty');
  await assert.rejects(() => clean(r, signal), /changed/);
  writeFileSync(join(work(r), '.git'), 'gitdir: /wrong');
  await assert.rejects(() => guard(r, signal), /metadata/);
});

test('empty snapshot recovery requires a clean worktree and explicit sufficient budget', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'devloop-empty-'));
  const cfg = configSchema.parse(example),
    p = cfg.projects.demo,
    r = newRun(
      root,
      'demo',
      'DEMO-4',
      p,
      resolveModels(cfg, p, {}),
      cfg.limits,
    );
  cfg.projects.demo.acknowledgeCodexReads = true;
  writeFileSync(join(root, 'config.json'), JSON.stringify(cfg));
  mkdirSync(r.dir, { recursive: true });
  const db = new Store(join(root, 'demo'));
  t.after(() => {
    db.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const primary = join(root, 'primary');
  mkdirSync(primary);
  await git(['init', '-b', 'main'], undefined, primary);
  await git(
    [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@local',
      'commit',
      '--allow-empty',
      '-m',
      'base',
    ],
    undefined,
    primary,
  );
  await git(['clone', '--bare', primary, bare(r)]);
  r.base = r.head = await git(['rev-parse', 'HEAD'], undefined, primary);
  await git([
    '--git-dir',
    bare(r),
    'worktree',
    'add',
    '-b',
    r.branch,
    work(r),
    r.base,
  ]);
  Object.assign(r, {
    stage: 'snapshot',
    status: 'blocked',
    session: 'existing',
    tokens: 1205006,
    reason: 'No changes relative to the ticket base',
  });
  r.limits.infraRetries = 0;
  r.limits.tokens = 800000;
  db.db
    .prepare('INSERT INTO responses VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(
      r.id,
      'existing',
      'r1',
      't',
      'implement',
      'sol',
      1,
      1205006,
      1107200,
      0,
    );
  db.save(r, 'blocked');
  writeFileSync(
    join(root, 'docker'),
    '#!/bin/sh\n[ "$1" = ps ] && exit 0\necho "fixture failure" >&2\nexit 1\n',
    { mode: 0o755 },
  );
  function retry(...args: string[]) {
    return spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('../src/cli.ts', import.meta.url)),
        'retry',
        r.key,
        '--stage',
        'implement',
        '--foreground',
        ...args,
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          DEVLOOP_HOME: root,
          PATH: root + ':' + process.env.PATH,
        },
      },
    );
  }
  const paused = retry();
  assert.equal(JSON.parse(paused.stdout).limitStop.metric, 'grossTokens');
  db.save(r, 'reset_fixture');
  writeFileSync(join(work(r), 'untracked'), 'dirty');
  assert.match(
    retry('--token-budget', '2000000').stderr,
    /changed outside implementation/,
  );
  assert.deepEqual(db.load(r.key), r);
  rmSync(join(work(r), 'untracked'));
  const result = retry('--token-budget', '2000000');
  assert.equal(result.status, 2, result.stderr);
  const saved = db.load(r.key)!;
  assert.equal(saved.session, r.session);
  assert.equal(saved.tokens, 1205006);
  assert.equal(saved.limits.tokens, 2000000);
  assert.equal(saved.stage, 'implement');
  assert.equal(saved.status, 'blocked');
  assert.equal(saved.turns, 0);
});
