import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema, example, resolveModels } from '../src/config.ts';
import { newRun } from '../src/state.ts';
import { browserContainer, container, bwrapMarker } from '../src/container.ts';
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

test('isolated browser containers have their own namespace, environment and cleanup', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'devloop-browser-containers-')));
  const prior = process.env.PATH;
  t.after(() => {
    process.env.PATH = prior;
    rmSync(root, { recursive: true, force: true });
  });
  const cfg = configSchema.parse(example);
  const p = cfg.projects.demo;
  p.checkEnv = { DATABASE_URL: 'UNSET_SHARED_DATABASE_URL' };
  p.browser = {
    paths: [], labels: [], start: [], flows: [['true']],
    isolated: { services: [
      { image: 'postgres:16', port: 5432, env: { POSTGRES_DB: 'DEVLOOP_TEST_RUN_ID' } },
      { image: 'redis:7', port: 6379 },
    ] },
  };
  const r = newRun(root, 'demo', 'DEMO-1', p, resolveModels(cfg, p, {}), cfg.limits);
  mkdirSync(work(r), { recursive: true });
  mkdirSync(bare(r));
  writeFileSync(join(work(r), '.git'), '');
  const trace = join(root, 'docker.jsonl');
  const name = 'devloop-' + r.id;
  writeFileSync(join(root, 'docker'), String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(args) + '\n');
if (args[0] === 'ps') console.log(${JSON.stringify([name + '-browser-0', name, name + '-browser-1', 'unrelated'].join(String.fromCharCode(10)))});
`, { mode: 0o755 });
  process.env.PATH = root + ':' + prior;
  process.env.DEVLOOP_TEST_RUN_ID = 'fixture';
  t.after(() => delete process.env.DEVLOOP_TEST_RUN_ID);
  await browserContainer(r, ['true'], AbortSignal.timeout(10000));
  const calls: string[][] = readFileSync(trace, 'utf8').trim().split(String.fromCharCode(10)).map((line) => JSON.parse(line));
  const [postgres, redis, runner, list, ...removals] = calls;
  assert.ok(postgres.includes('none'));
  assert.ok(postgres.includes('POSTGRES_DB'));
  assert.ok(redis.includes('container:' + name + '-browser-0'));
  assert.ok(runner.includes('container:' + name + '-browser-0'));
  assert.equal(runner.includes('DATABASE_URL'), false);
  assert.ok(list.includes('label=devloop.run=' + r.id));
  assert.deepEqual(removals.map((cmd) => cmd.at(-1)), [name, name + '-browser-1', name + '-browser-0']);
});
