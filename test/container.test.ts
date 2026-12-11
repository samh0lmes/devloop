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
import { container, bwrapMarker } from '../src/container.ts';
import { bare, work } from '../src/git.ts';

test('file login mounts credentials beside persistent sessions across fresh containers', async (t) => {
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
  let markerEnabled = false;
  const check = async (
    role: 'command' | 'catalog' | 'implementation' | 'review',
  ) => {
    const result = await container(
      r,
      role,
      role === 'command'
        ? ['true']
        : ['node', '/opt/devloop/src/worker.ts', ...(role === 'catalog' ? ['catalog'] : [])],
      new AbortController().signal,
    );
    const args: string[] = JSON.parse(result.out);
    const enabled =
      markerEnabled && ['implementation', 'review'].includes(role);
    assert.equal(
      args.some((x) => x.startsWith('seccomp=')),
      enabled,
    );
    assert.ok(args.includes('--cap-drop=ALL'));
    assert.ok(args.includes('--security-opt=no-new-privileges'));
    const mounts = args.filter((x) => x.startsWith('type=bind,'));
    assert.equal(
      mounts.some((x) => /,dst=\/codex(,|$)/.test(x)),
      false,
    );
    if (role === 'command') {
      assert.ok(
        args.includes('DEVLOOP_DECISIONS_FILE=/devloop-decisions.json'),
      );
      assert.ok(
        mounts.includes(
          'type=bind,src=' +
            join(r.dir, 'human-decisions.json') +
            ',dst=/devloop-decisions.json,readonly',
        ),
      );
      assert.equal(
        mounts.some((m) => m.includes(authFile)),
        false,
      );
      return;
    }
    assert.ok(args.some((x) => x.startsWith('/codex:rw,mode=0700')));
    assert.ok(
      mounts.includes(
        'type=bind,src=' + authFile + ',dst=/codex/auth.json,readonly',
      ),
    );
    assert.ok(mounts.some((x) => x.endsWith(',dst=/opt/devloop/src/worker.ts,readonly')));
    assert.ok(mounts.some((x) => x.endsWith(',dst=/opt/devloop/src/contract.ts,readonly')));
    if (role === 'catalog') {
      assert.ok(args.includes('catalog'));
      assert.equal(args.includes('-w'), false);
      assert.equal(mounts.some((x) => x.includes('dst=/devloop-context')), false);
      return;
    }
    assert.ok(
      mounts.includes('type=bind,src=' + join(r.dir, 'ticket-context') + ',dst=/devloop-context,readonly'),
    );
    assert.ok(args.includes('CODEX_SQLITE_HOME=/devloop-state'));
    const roleRoot = join(
      r.dir,
      'sessions',
      role === 'review' ? 'review-' + r.turns : role,
    );
    assert.ok(
      mounts.includes('type=bind,src=' + roleRoot + ',dst=/devloop-state'),
    );
    assert.ok(
      mounts.includes(
        'type=bind,src=' + join(roleRoot, 'sessions') + ',dst=/codex/sessions',
      ),
    );
  };
  // A new run reaches the catalog before a checkout or ticket context exists.
  await check('catalog');
  mkdirSync(work(r), { recursive: true });
  mkdirSync(bare(r));
  mkdirSync(join(r.dir, 'ticket-context'));
  writeFileSync(join(work(r), '.git'), '');
  await check('implementation');
  writeFileSync(bwrapMarker(r), '');
  markerEnabled = true;
  await check('catalog');
  r.turns++;
  await check('review');
  r.turns++;
  await check('implementation');
  await check('command');
});
