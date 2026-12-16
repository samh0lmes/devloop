import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configSchema, example, resolveModels } from '../src/config.ts';
import { newRun, Store } from '../src/state.ts';
import { awaitInput } from '../src/human.ts';
test('CLI persists answers before resume, rejects bypass, and preserves budgets, sessions and saved revisions', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'devloop-respond-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cfg = configSchema.parse(example),
    p = cfg.projects.demo;
  cfg.projects.demo.acknowledgeCodexReads = true;
  writeFileSync(join(root, 'config.json'), JSON.stringify(cfg));
  const db = new Store(join(root, 'demo'));
  t.after(() => db.db.close());
  const r = newRun(
    root,
    'demo',
    'DEMO-1712',
    p,
    resolveModels(cfg, p, {}),
    cfg.limits,
  );
  Object.assign(r, {
    stage: 'implement',
    base: 'base',
    head: 'fixed',
    turns: r.limits.agentTurns,
    session: 'original',
  });
  awaitInput(r, {
    kind: 'product_decision',
    question: 'Which date?',
    context: 'Filters',
    example: 'Invoice issued on June 1, due July 1; include it in July?',
    recommendation: 'Use July 1 because this filter tracks due dates.',
    reason: 'Defines acceptance',
  });
  db.save(r, 'awaiting_human_input');
  const cli = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL('../src/cli.ts', import.meta.url)), ...args],
      { encoding: 'utf8', env: { ...process.env, DEVLOOP_HOME: root } },
    );
  assert.equal(
    JSON.parse(cli('status', r.key).stdout).humanInput.context,
    'Filters',
  );
  for (const args of [
    ['resume', r.key],
    ['retry', r.key, '--stage', 'implement'],
  ]) {
    const v = cli(...args, '--foreground');
    assert.equal(v.status, 1);
    assert.match(v.stderr, /Answer the pending question/);
  }
  assert.equal(cli('respond', r.key, '   ').status, 1);
  assert.equal(cli('respond', r.key, 'Use the due date').status, 0);
  assert.equal(db.load(r.key)!.decisions![0].question!.question, 'Which date?');
  const v = cli(
    'respond',
    r.key,
    'Keep the index vendor-scoped',
    '--resume',
    '--foreground',
  );
  assert.equal(v.status, 2, v.stderr);
  const saved = db.load(r.key)!;
  assert.equal(saved.status, 'paused');
  assert.equal(saved.limitStop?.metric, 'agentTurns');
  assert.equal(saved.session, 'original');
  assert.equal(saved.head, 'fixed');
  assert.equal(saved.turns, cfg.limits.agentTurns);
  assert.equal(saved.decisions?.length, 2);
});
