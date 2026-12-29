import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { realpathSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema, example, resolveModels } from '../src/config.ts';
import { work } from '../src/git.ts';
import { runHostCheck } from '../src/host-check.ts';
import { newRun } from '../src/state.ts';

function repo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'devloop-host-')));
  const cfg = configSchema.parse(example);
  const p = cfg.projects.demo;
  const r = newRun(root, 'demo', 'DEMO-9', p, resolveModels(cfg, p, {}), cfg.limits);
  r.p = { ...r.p, repoPath: root };
  const dir = work(r);
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir }).toString().trim();
  git('init', '-q');
  writeFileSync(join(dir, 'a.txt'), 'a');
  git('add', '.'); git('commit', '-qm', 'base');
  r.base = git('rev-parse', 'HEAD');
  writeFileSync(join(dir, 'x.rb'), 'x'); writeFileSync(join(dir, 'y.ts'), 'y');
  git('add', '.'); git('commit', '-qm', 'change');
  r.head = git('rev-parse', 'HEAD');
  return r;
}
const base = { name: 'Lint', host: true as const };

test('host checks expand {changed} to matching files and run on this machine', async () => {
  const r = repo();
  const result = await runHostCheck(r, { ...base, extensions: ['.rb'], paths: ['x.rb', 'y.ts'],
    argv: ['node', '-e', 'console.log(process.argv.slice(1).join(","))', '--', '{changed}'] }, AbortSignal.timeout(20000), (v) => v);
  assert.equal(result.exit, 0);
  assert.match(result.output, /x\.rb/);
  assert.doesNotMatch(result.output, /y\.ts/);
});

test('a host check with no matching changed files is skipped, and a failing one reports its exit', async () => {
  const r = repo();
  const skipped = await runHostCheck(r, { ...base, paths: ['spec/'], argv: ['node', '-e', '0', '{changed}'] }, AbortSignal.timeout(20000), (v) => v);
  assert.equal(skipped.status, 'skipped');
  const failed = await runHostCheck(r, { ...base, argv: ['node', '-e', 'console.error("lint broke");process.exit(3)'] }, AbortSignal.timeout(20000), (v) => v);
  assert.equal(failed.exit, 3);
  assert.match(failed.output, /lint broke/);
});

test('a changed file whose name starts with a dash is never passed as an option', async () => {
  const r = repo();
  const dir = work(r);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir }).toString().trim();
  writeFileSync(join(dir, '--env=prod.rb'), 'z');
  git('add', '.'); git('commit', '-qm', 'dash');
  r.head = git('rev-parse', 'HEAD');
  const result = await runHostCheck(r, { ...base, extensions: ['.rb'],
    argv: ['node', '-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '{changed}'] }, AbortSignal.timeout(20000), (v) => v);
  const argv: string[] = JSON.parse(result.output.trim().split('\n')[0]);
  assert.ok(argv.includes('./--env=prod.rb'));
  assert.ok(argv.every((arg) => !arg.startsWith('-')));
});

test('local host commands see the run revision and only declared environment references', async t => {
  const r = repo();
  process.env.DEVLOOP_FIXTURE_SECRET = 'synthetic';
  t.after(() => { delete process.env.DEVLOOP_FIXTURE_SECRET; });
  const result = await runHostCheck(r, { ...base, hostEnv: { EXPLICIT: 'DEVLOOP_FIXTURE_SECRET' },
    argv: ['node', '-e', 'console.log([process.cwd(),process.env.EXPLICIT,process.env.DEVLOOP_FIXTURE_SECRET].join("|"))'] },
    AbortSignal.timeout(5000), v => v);
  assert.equal(result.output.trim(), [work(r), 'synthetic', ''].join('|'));
  r.head = r.base;
  await assert.rejects(runHostCheck(r, { ...base, argv: ['node','--version'] }, AbortSignal.timeout(5000), v=>v), /revision changed/);
});

test('remote adapters must independently report the target SHA before and after execution', async () => {
  const r = repo();
  const remoteRevision = ['node','-e','console.log(require("fs").readFileSync("deployed","utf8"))','{branch}'];
  const run = (script: string) => runHostCheck(r, { ...base, remoteRevision,
    argv: ['node','-e',script,'{branch}'] }, AbortSignal.timeout(5000), v => v);
  assert.ok(r.head);
  writeFileSync(join(r.p.repoPath, 'deployed'), r.head);
  assert.equal((await run('console.log(process.cwd())')).output.trim(), r.p.repoPath);
  await assert.rejects(run('require("fs").writeFileSync("deployed","stale")'), /Remote revision/);
  await assert.rejects(run('process.exit(1)'), /Remote revision/);
});
