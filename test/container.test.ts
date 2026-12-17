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
import { browserContainer, container } from '../src/container.ts';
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
    for (const setting of ['GIT_CONFIG_COUNT=1', 'GIT_CONFIG_KEY_0=safe.directory', 'GIT_CONFIG_VALUE_0=*'])
      assert.equal(args[args.indexOf(setting) - 1], '--env');
    const mounts = args.filter((x) => x.startsWith('type=bind,'));
    assert.ok(mounts.includes('type=bind,src=' + work(r) + ',dst=' + work(r) + (role === 'review' ? ',readonly' : '')));
    assert.ok(!args.some((arg) => /auth.json|CODEX|CLAUDE|API_KEY/.test(arg)));
    assert.equal(args.includes('DEVLOOP_DECISIONS_FILE=/devloop-decisions.json'), role === 'command');
  }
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

  writeFileSync(join(root, 'docker'), String.raw`#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'run' && !args.includes('-d')) {
  console.log('DEVLOOP_QA partial observation');
  console.error('local browser diagnostic');
  setInterval(() => {}, 200);
}
`, { mode: 0o755 });
  r.limits.commandSeconds = 1;
  const interrupted = await browserContainer(r, ['true'], AbortSignal.timeout(10000));
  assert.equal(interrupted.code, 124);
  assert.match(interrupted.out, /partial observation/);
  assert.match(interrupted.err, /local browser diagnostic[\s\S]*timed out/);
});
