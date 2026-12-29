import { basename, join } from 'node:path';
import { existsSync, readFileSync, realpathSync, mkdirSync } from 'node:fs';
import { command, success } from './proc.ts';
import { Human, Infrastructure } from './contract.ts';
import type { Run } from './state.ts';
import { redact } from './redact.ts';
export function work(r: Run) {
  const checkout = r.checkout ?? 'work';
  if (!/^work(?:-rebase-[a-f0-9]{12})?$/.test(checkout))
    throw new Human('Invalid run worktree directory');
  return join(r.dir, checkout);
}
export const bare = (r: Run) => join(r.dir, 'repo.git');
export function hostEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
    LANG: 'C.UTF-8',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GH_PROMPT_DISABLED: '1',
  };
}
export function ghEnv(r: Run) {
  const env = hostEnv();
  const key = r.p.github.tokenEnv;
  if (key) {
    if (!process.env[key]) throw new Infrastructure('Missing ' + key);
    env.GH_TOKEN = process.env[key];
  } else if (process.env.GH_CONFIG_DIR)
    env.GH_CONFIG_DIR = process.env.GH_CONFIG_DIR;
  return env;
}
export function origin(r: Run) {
  return 'https://github.com/' + r.p.github.repo + '.git';
}
export async function git(
  args: string[],
  signal?: AbortSignal,
  cwd?: string,
  env = hostEnv(),
  ms?: number,
) {
  return success(
    await command(
      'git',
      ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
      { env, cwd, signal, ms },
    ),
    'git ' + (args.find((a) => !a.startsWith('-')) ?? 'operation'),
  );
}
export async function changedCheckFiles(r: Run, check: Run['p']['checks'][number], signal: AbortSignal) {
  if (!check.argv.includes('{changed}')) return [];
  if (!r.base || !r.head) throw new Infrastructure('Missing verification revision.');
  const files = await git(
    ['diff', '--name-status', '--no-renames', '-z', '--diff-filter=d', r.base, r.head, '--', ...(check.paths ?? [])],
    signal, work(r),
  );
  return files.split('\0')
    .filter((_, index) => index % 2 === 1)
    .filter(file => file && (!check.extensions || check.extensions.some(ext => file.endsWith(ext))))
    .map(file => file.startsWith('-') ? './' + file : file);
}
export function commitArgs(p: { commitSigning?: { name: string; email: string; signingKey: string } }) {
  const c = p.commitSigning;
  if (!c) return ['-c', 'user.name=Devloop', '-c', 'user.email=devloop@localhost'];
  return ['-c', 'user.name=' + c.name, '-c', 'user.email=' + c.email, '-c', 'user.signingkey=' + c.signingKey, '-c', 'commit.gpgsign=true'];
}
export const remoteArgs = [
  '-c',
  'credential.helper=',
  '-c',
  'credential.https://github.com.helper=!gh auth git-credential',
];
export async function checkRepo(r: Run, s: AbortSignal) {
  if (!existsSync(r.p.repoPath))
    throw new Human('Local checkout directory does not exist: ' + r.p.repoPath);
  const url = await git(['remote', 'get-url', 'origin'], s, r.p.repoPath);
  if (!/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)[\w.-]+\/[\w.-]+$/i.test(url))
    throw new Human('Expected the local origin to use HTTPS or SSH on github.com');
  const identity = url
    .replace(
      /^https:\/\/github\.com\/|^git@github\.com:|^ssh:\/\/git@github\.com\//,
      '',
    )
    .replace(/\.git$/, '');
  if (identity.toLowerCase() !== r.p.github.repo.toLowerCase())
    throw new Human('Local origin and configured GitHub repository differ');
  await git(['check-ref-format', '--branch', r.p.base], s);
  return url;
}
export async function prepare(r: Run, s: AbortSignal, saveBase?: () => void) {
  mkdirSync(r.dir, { recursive: true });
  if (!existsSync(join(bare(r), 'HEAD')))
    await git(['init', '--bare', bare(r)], s);
  if (!r.base) {
    await git(
      [
        ...remoteArgs,
        '--git-dir',
        bare(r),
        'fetch',
        '--no-tags',
        await checkRepo(r, s),
        'refs/heads/' + r.p.base,
      ],
      s,
      undefined,
      ghEnv(r),
      1_800_000,
    );
    r.base = await git(['--git-dir', bare(r), 'rev-parse', 'FETCH_HEAD'], s);
    saveBase?.();
  }
  if (!existsSync(join(work(r), '.git'))) {
    const ref = await command(
      'git',
      [
        '--git-dir',
        bare(r),
        'show-ref',
        '--verify',
        '--quiet',
        'refs/heads/' + r.branch,
      ],
      { env: hostEnv(), signal: s },
    );
    const args =
      ref.code === 0 ? [work(r), r.branch] : ['-b', r.branch, work(r), r.base];
    await git(['--git-dir', bare(r), 'worktree', 'add', ...args], s);
  }
  await guard(r, s);
  r.head = await git(['rev-parse', 'HEAD'], s, work(r));
  if (r.head !== r.base)
    throw new Human('Existing worktree differs from the recorded base');
}
export async function guard(r: Run, s: AbortSignal) {
  const marker = readFileSync(join(work(r), '.git'), 'utf8').trim();
  if (marker !== 'gitdir: ' + join(realpathSync(bare(r)), 'worktrees', basename(work(r))))
    throw new Human('Unexpected worktree metadata');
  const branch = await git(['symbolic-ref', '--short', 'HEAD'], s, work(r));
  if (branch !== r.branch) throw new Human('Worktree branch changed');
}
export async function clean(r: Run, s: AbortSignal) {
  await guard(r, s);
  const head = await git(['rev-parse', 'HEAD'], s, work(r));
  if (
    head !== r.head ||
    (await git(
      ['status', '--porcelain', '--untracked-files=normal'],
      s,
      work(r),
    ))
  )
    throw new Human(
      'Worktree revision or files changed outside implementation. Inspect before continuing.',
    );
}
function commitLine(value?: string | null) {
  return redact(value ?? '').replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();
}

function snapshotSubject(r: Run) {
  const title = commitLine(r.ticket?.title);
  const description = commitLine(r.summary?.commitMessage) ||
    commitLine(r.summary?.summary.split(/\r?\n/).find((line) => line.trim()));
  let subject: string;
  if (r.head !== r.base) subject = description || 'Refine implementation for ' + r.key;
  else if (title === r.key || [':', ' ', '–', '—'].some((separator) => title.startsWith(r.key + separator)))
    subject = title;
  else subject = r.key + ': ' + (title || description || 'Implement ticket');
  const characters = Array.from(subject);
  return characters.length <= 72 ? subject : characters.slice(0, 71).join('').trimEnd() + '…';
}

export async function snapshot(r: Run, s: AbortSignal) {
  await guard(r, s);
  const current = await git(['rev-parse', 'HEAD'], s, work(r));
  const subject = snapshotSubject(r);
  const trailer = 'Devloop-Snapshot: ' + r.id + '/' + r.turns;
  if (current !== r.head) {
    const marker = await git(['log', '-1', '--format=%B'], s, work(r));
    if (
      (marker !== subject + '\n\n' + trailer && marker !== 'Devloop ' + r.key + ' snapshot ' + r.turns) ||
      (await git(['rev-parse', 'HEAD^'], s, work(r))) !== r.head
    )
      throw new Human('Unexpected commit during snapshot recovery');
  } else {
    await git(['add', '-A', '--', '.'], s, work(r));
    const staged = await git(['diff', '--cached', '--name-only'], s, work(r));
    if (staged)
      await git(
        [
          ...commitArgs(r.p),
          'commit',
          '-m', subject,
          '-m', trailer,
        ],
        s,
        work(r),
      );
  }
  const head = await git(['rev-parse', 'HEAD'], s, work(r));
  const changed = await git(['diff', '--name-only', r.base!, head], s, work(r));
  await clean({ ...r, head }, s);
  r.head = head;
  if (!changed) throw new Human('No changes relative to the ticket base');
}
