import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema, example, resolveModels } from '../src/config.ts';
import { newRun } from '../src/state.ts';
import { container } from '../src/container.ts';
import { bare, work } from '../src/git.ts';

test('verification containers isolate worktrees and never receive legacy agent credentials', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'devloop-mounts-')));
  const prior = process.env.PATH;
  t.after(() => {
    process.env.PATH = prior;
    rmSync(root, { recursive: true, force: true });
  });
  const cfg = configSchema.parse(example);
  const authFile = join(root, 'auth.json');
  writeFileSync(authFile, '{}');
  const p = { ...cfg.projects.demo, codex: { authFile } };
  const r = newRun(
    root,
    'demo',
    'DEMO-1',
    p,
    resolveModels(cfg, p, {}),
    cfg.limits,
  );
  writeFileSync(
    join(root, 'docker'),
    '#!/usr/bin/env node\nif(process.argv[2]==="run")console.log(JSON.stringify(process.argv.slice(2)))',
    { mode: 0o755 },
  );
  process.env.PATH = root + ':' + prior;
  r.decisions = [
    {
      stage: 'implement',
      response: 'Use the published date',
      at: '2026-12-10',
    },
  ];
  mkdirSync(work(r), { recursive: true });
  mkdirSync(bare(r));
  writeFileSync(join(work(r), '.git'), '');
  for (const role of ['implementation', 'review', 'command'] as const) {
    const result = await container(r, role, ['true'], new AbortController().signal);
    const args: string[] = JSON.parse(result.out);
    assert.ok(args.includes('--cap-drop=ALL'));
    assert.ok(args.includes('--security-opt=no-new-privileges'));
    const mounts = args.filter((x) => x.startsWith('type=bind,'));
    assert.ok(mounts.includes('type=bind,src=' + work(r) + ',dst=' + work(r) + (role === 'review' ? ',readonly' : '')));
    assert.ok(!args.some((arg) => /auth.json|CODEX|CLAUDE|API_KEY/.test(arg)));
    assert.equal(args.includes('DEVLOOP_DECISIONS_FILE=/devloop-decisions.json'), role === 'command');
  }
});
