import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema, example, resolveModels } from '../src/config.ts';
import { applyFileOps } from '../src/file-ops.ts';
import { work } from '../src/git.ts';
import { newRun } from '../src/state.ts';

function repo() {
  const root = mkdtempSync(join(tmpdir(), 'devloop-ops-'));
  const cfg = configSchema.parse(example);
  const p = cfg.projects.demo;
  const r = newRun(root, 'demo', 'DEMO-8', p, resolveModels(cfg, p, {}), cfg.limits);
  const dir = work(r);
  mkdirSync(join(dir, 'spec/old'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  writeFileSync(join(dir, 'shim.rb'), 'shim');
  writeFileSync(join(dir, 'spec/old/a_spec.rb'), 'spec');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base'], { cwd: dir });
  return { r, dir };
}
const signal = () => AbortSignal.timeout(20000);

test('file operations delete and move tracked files inside the worktree', async () => {
  const { r, dir } = repo();
  await applyFileOps(r, [{ op: 'delete', path: 'shim.rb' }, { op: 'move', path: 'spec/old/a_spec.rb', to: 'spec/new/a_spec.rb' }], signal());
  assert.equal(existsSync(join(dir, 'shim.rb')), false);
  assert.equal(existsSync(join(dir, 'spec/old/a_spec.rb')), false);
  assert.equal(existsSync(join(dir, 'spec/new/a_spec.rb')), true);
});

test('file operations reject escapes, .git and existing destinations', async () => {
  const { r } = repo();
  await assert.rejects(applyFileOps(r, [{ op: 'delete', path: '../outside' }], signal()), /not allowed/);
  await assert.rejects(applyFileOps(r, [{ op: 'delete', path: '/etc/passwd' }], signal()), /repository-relative/);
  await assert.rejects(applyFileOps(r, [{ op: 'delete', path: '.git/config' }], signal()), /not allowed/);
  await assert.rejects(applyFileOps(r, [{ op: 'move', path: 'shim.rb', to: 'spec/old/a_spec.rb' }], signal()), /already exists/);
});
