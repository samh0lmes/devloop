import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative } from 'node:path';
import { Human } from './contract.ts';
import { git, work } from './git.ts';
import type { Run } from './state.ts';

export type FileOp = { op: 'delete' | 'move'; path: string; to?: string | null };

function inside(root: string, path: string) {
  if (!path || isAbsolute(path) || path.includes('\0')) throw new Human('File operations take repository-relative paths: ' + path);
  const clean = normalize(path).replace(/\/$/, '');
  if (clean === '.' || !clean || clean.startsWith('..') || clean.split('/').some(part => part.toLowerCase() === '.git'))
    throw new Human('File operation path is not allowed: ' + path);
  const full = join(root, clean);
  // Resolve the parent so a symlinked directory cannot point outside the worktree.
  let ancestor = dirname(full);
  while (!lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = dirname(ancestor);
  const parent = realpathSync(ancestor);
  if (relative(realpathSync(root), parent).startsWith('..')) throw new Human('File operation escapes the worktree: ' + path);
  return clean;
}

// Devloop applies explicit move and delete requests from the implementer.
export async function applyFileOps(r: Run, ops: FileOp[], s: AbortSignal) {
  const root = work(r);
  for (const op of ops) {
    const path = inside(root, op.path);
    const tracked = !!(await git(['--literal-pathspecs', 'ls-files', '--', path], s, root));
    if (op.op === 'delete') {
      if (tracked) await git(['--literal-pathspecs', 'rm', '-r', '-f', '--quiet', '--', path], s, root);
      else if (existsSync(join(root, path))) rmSync(join(root, path), { recursive: true, force: true });
      continue;
    }
    if (!op.to) throw new Human('A move needs a destination: ' + path);
    const to = inside(root, op.to);
    if (lstatSafe(join(root, to))) throw new Human('Move destination already exists: ' + to);
    if (!existsSync(join(root, path)) && !lstatSafe(join(root, path))) throw new Human('Move source does not exist: ' + path);
    mkdirSync(dirname(join(root, to)), { recursive: true });
    if (tracked) await git(['mv', '--', path, to], s, root);
    else await git(['-c', 'core.hooksPath=/dev/null', 'mv', '-f', '--', path, to], s, root).catch(() => {
      throw new Human('Could not move untracked file: ' + path);
    });
  }
}
const lstatSafe = (path: string) => { try { return lstatSync(path); } catch { return undefined; } };
