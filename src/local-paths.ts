import { existsSync, lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { Run } from './state.ts';
import { work } from './git.ts';

function canonical(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  return join(canonical(dirname(path)), basename(path));
}

export function privateHome(path: string) {
  const root = canonical(resolve(path));
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || (stat.mode & 0o077) !== 0))
    throw Error('DEVLOOP_HOME must be an owner-only directory');
  for (let dir = root; dirname(dir) !== dir; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git')))
      throw Error('DEVLOOP_HOME must be outside Git checkouts');
  }
  return root;
}

export function assertRunPaths(projectDir: string, r: Run) {
  if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(r.id))
    throw Error('Invalid persisted run ID');
  const dir = join(projectDir, 'runs', r.id);
  if (join(canonical(dirname(r.dir)), basename(r.dir)) !== dir)
    throw Error('Run directory differs from its assigned location');
  for (const path of [projectDir, dirname(dir), dir, ...[
    basename(work(r)), 'repo.git', 'artifacts', 'sessions', 'claude-sessions', 'ticket-context', 'feedback-images',
  ].map((name) => join(dir, name))]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory())
      throw Error('Unsafe run path: ' + path);
  }
  const marker = lstatSync(join(work(r), '.git'), { throwIfNoEntry: false });
  if (marker && !marker.isFile()) throw Error('Unexpected worktree metadata');
  return dir;
}

function containsGit(path: string): boolean {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return false;
  const entries = readdirSync(path, { withFileTypes: true });
  return entries.some((entry) => entry.name === '.git') ||
    (entries.some((entry) => entry.name === 'HEAD') && entries.some((entry) => entry.name === 'objects')) ||
    entries.some((entry) => entry.isDirectory() && containsGit(join(path, entry.name)));
}

export function removeTemporaryRunFiles(dir: string) {
  const retained: string[] = [];
  for (const name of ['sessions', 'claude-sessions', 'ticket-context', 'feedback-images', 'artifacts', 'workspace', 'human-decisions.json']) {
    const path = join(dir, name);
    if (containsGit(path)) retained.push(name);
    else rmSync(path, { recursive: true, force: true });
  }
  return retained;
}
