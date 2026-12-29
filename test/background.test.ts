import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { configSchema, example, resolveModels } from '../src/config.ts';
import { newRun } from '../src/state.ts';
import { verifyExclusively } from '../src/verification.ts';

test('detached workers acknowledge ownership, survive launcher exit and accept controls', async () => {
  const home = mkdtempSync(join(tmpdir(), 'devloop-background-'));
  const config = JSON.parse(
    readFileSync(
      new URL('../examples/config.example.json', import.meta.url),
      'utf8',
    ),
  );
  config.projects.demo.repoPath = home;
  writeFileSync(join(home, 'config.json'), JSON.stringify(config));
  writeFileSync(join(home, 'git'), '#!/bin/sh\nexec sleep 20\n', {
    mode: 0o700,
  });
  writeFileSync(join(home, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  function cli(...args: string[]) {
    const run = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('../src/cli.ts', import.meta.url)), ...args],
      {
        env: {
          ...process.env,
          DEVLOOP_HOME: home,
          PATH: home + ':' + process.env.PATH,
        },
        encoding: 'utf8',
        timeout: 8000,
      },
    );
    if (run.error) throw run.error;
    return run;
  }
  function start(...args: string[]) {
    const result = cli(...args);
    assert.equal(result.status, 0, result.stderr);
    const match = /started in the background .*PID (\d+)/.exec(result.stdout);
    assert.ok(match, result.stdout);
    return Number(match[1]);
  }
  async function waitStatus(value: string, key = 'DEMO-1') {
    for (let i = 0; i < 25; i++) {
      const result = cli('status', key);
      assert.equal(result.status, 0, result.stderr);
      const status = JSON.parse(result.stdout);
      if (status.status === value) return status;
      await delay(50);
    }
    assert.fail('Timed out waiting for ' + value);
  }
  try {
    const pid = start('run', 'DEMO-1');
    await waitStatus('running');
    const other = start('run', 'DEMO-2', '--execution', 'Run DevLoop with one code review and no browser QA.', '--max-fixes', '2');
    assert.notEqual(other, pid);
    const { execution } = await waitStatus('running', 'DEMO-2');
    assert.deepEqual([execution.reviews, execution.fixes, execution.browserQA], [1, 2, false]);
    const busy = cli('run', 'DEMO-3');
    assert.equal(busy.status, 1);
    assert.match(busy.stderr, /Execution limit reached \(2\)/);
    assert.match(cli('resume', 'DEMO-1').stderr, /already owns DEMO-1/);
    assert.match(cli('delete', 'DEMO-1', '--confirm').stderr, /already owns DEMO-1/);
    assert.match(cli('logs', 'DEMO-1').stdout, /worker_started/);
    assert.ok(pid > 0);
    assert.equal(cli('pause', 'DEMO-1').status, 0);
    await waitStatus('paused');
    start('resume', 'DEMO-1');
    await waitStatus('running');
    assert.equal(cli('cancel', 'DEMO-1').status, 0);
    const cancelled = await waitStatus('cancelled');
    await waitStatus('running', 'DEMO-2');
    const duplicate = cli('run', 'DEMO-1');
    assert.equal(duplicate.status, 1);
    assert.match(duplicate.stderr, /already exists/);
    assert.match(cli('resume', 'DEMO-1').stderr, /cancelled/);
    assert.match(cli('delete', 'DEMO-1').stderr, /requires --confirm/);
    const unrelated = join(home, 'unrelated');
    mkdirSync(unrelated);
    writeFileSync(join(unrelated, 'private.txt'), 'Keep this');
    mkdirSync(join(cancelled.worktree, '..'), { recursive: true });
    symlinkSync(unrelated, cancelled.worktree);
    assert.match(cli('delete', 'DEMO-1', '--confirm').stderr, /Unsafe run path/);
    assert.equal(readFileSync(join(unrelated, 'private.txt'), 'utf8'), 'Keep this');
    await waitStatus('cancelled');
    unlinkSync(cancelled.worktree);
    mkdirSync(cancelled.worktree, { recursive: true });
    writeFileSync(join(cancelled.worktree, 'draft.txt'), 'Uncommitted work');
    const temporary = join(cancelled.worktree, '..', 'ticket-context');
    mkdirSync(temporary);
    writeFileSync(join(temporary, 'ticket.json'), 'temporary');
    const deleted = cli('delete', 'DEMO-1', '--confirm');
    assert.equal(deleted.status, 0, deleted.stderr);
    assert.equal(readFileSync(join(cancelled.worktree, 'draft.txt'), 'utf8'), 'Uncommitted work');
    assert.equal(existsSync(temporary), false);
    assert.match(cli('status', 'DEMO-1').stderr, /Run not found/);
    assert.match(cli('logs', 'DEMO-1').stderr, /Run not found/);

    config.projects.demo.repoPath = join(home, 'missing');
    writeFileSync(join(home, 'config.json'), JSON.stringify(config));
    const blocked = cli('run', 'DEMO-3', '--foreground');
    assert.equal(blocked.status, 2, blocked.stderr);
    assert.equal(JSON.parse(blocked.stdout).status, 'blocked');
    await waitStatus('running', 'DEMO-2');
    assert.match(cli('resume', 'DEMO-3').stderr, /retry DEMO-3 --stage preflight/);
    assert.match(
      cli('retry', 'DEMO-3', '--stage', 'review').stderr,
      /current unfinished stage/,
    );
    start('retry', 'DEMO-3', '--stage', 'preflight');
    assert.match(cli('logs', 'DEMO-3').stdout, /manual_retry/);
  } finally {
    for (const key of ['DEMO-1', 'DEMO-2', 'DEMO-3']) {
      if (cli('cancel', key).status === 0) await waitStatus('cancelled', key);
    }
    rmSync(home, { recursive: true, force: true });
  }
});

test('shared verification is serialized across project workers and waiting runs can cancel', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'devloop-verification-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cfg = configSchema.parse(example);
  const project = cfg.projects.demo;
  const models = resolveModels(cfg, project, {});
  const first = newRun(root, 'demo', 'DEMO-1', project, models, cfg.limits);
  const second = newRun(root, 'other', 'DEMO-2', project, models, cfg.limits);
  const signal = new AbortController();
  const waiting = new AbortController();
  const order: string[] = [];
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  const leases = join(root, 'leases');
  const owning = verifyExclusively(leases, first, signal.signal, async () => {
    order.push('first entered');
    enter();
    await released;
    order.push('first exited');
  });
  await entered;
  const cancelled = verifyExclusively(leases, second, waiting.signal, async () => {
    assert.fail('cancelled verification acquired the shared resource');
  });
  waiting.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  const following = verifyExclusively(leases, second, signal.signal, async () => {
    order.push('second entered');
  });
  assert.deepEqual(order, ['first entered']);
  release();
  await Promise.all([owning, following]);
  assert.deepEqual(order, ['first entered', 'first exited', 'second entered']);
});
