import { randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Human } from './contract.ts';
import { identity } from './github.ts';
import { bare, checkRepo, clean, commitArgs, ghEnv, git, guard, hostEnv, remoteArgs, work } from './git.ts';
import { command } from './proc.ts';
import type { Run, Store } from './state.ts';

export type PreparedPatch = { path: string; base: string };
const commitIdentity = ['-c', 'user.name=Devloop', '-c', 'user.email=devloop@localhost', '-c', 'commit.gpgsign=false'];

async function snapshotTree(r: Run, signal: AbortSignal) {
  const dir = mkdtempSync(join(r.dir, 'rebase-index-'));
  try {
    const env = { ...hostEnv(), GIT_INDEX_FILE: join(dir, 'index') };
    await git(['read-tree', r.head!], signal, work(r), env);
    await git(['add', '-A', '--', '.'], signal, work(r), env);
    const tree = await git(['write-tree'], signal, work(r), env);
    if (tree === await git(['rev-parse', 'HEAD^{tree}'], signal, work(r))) return r.head!;
    return git([...commitIdentity, 'commit-tree', tree, '-p', r.head!, '-m',
      'Devloop ' + r.key + ' work in progress before rebase'], signal, work(r), env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function rebaseRun(r: Run, db: Store, signal: AbortSignal, patch?: PreparedPatch) {
  if (!['paused', 'blocked', 'ready'].includes(r.status) || r.pendingInput || db.cancelled(r.key))
    throw new Human('Rebase requires a stopped run without a pending decision.');
  if (!r.base || !r.head || r.pr || r.publishedHead ||
    !['setup', 'implement', 'snapshot', 'draft', 'precheck', 'review', 'checks', 'publish'].includes(r.stage))
    throw new Human('Rebase requires a prepared run that has not published a branch or PR.');
  await guard(r, signal);
  const original = work(r);
  if (await git(['rev-parse', 'HEAD'], signal, original) !== r.head)
    throw new Human('The worktree head differs from the saved checkpoint. Inspect the run before rebasing.');

  await identity(r, signal);
  const remote = await checkRepo(r, signal);
  const branchRef = 'refs/heads/' + r.branch;
  if (await git([...remoteArgs, 'ls-remote', remote, branchRef], signal, undefined, ghEnv(r)))
    throw new Human('The run branch already exists on GitHub. Rebase is available before publication.');
  await git([...remoteArgs, '--git-dir', bare(r), 'fetch', '--no-tags', remote, 'refs/heads/' + r.p.base],
    signal, undefined, ghEnv(r));
  const base = await git(['--git-dir', bare(r), 'rev-parse', 'FETCH_HEAD'], signal);
  if (!patch && base === r.base) return { changed: false, base, original };
  if (patch && base !== patch.base)
    throw new Human('The patch base differs from the current remote base (' + base + '). Prepare the patch against that revision.');

  const ancestry = await command('git', ['--git-dir', bare(r), 'merge-base', '--is-ancestor', r.base, base],
    { env: hostEnv(), signal });
  if (ancestry.code === 1) throw new Human('The remote base no longer contains the saved base. Inspect the upstream history before rebasing.');
  if (ancestry.code !== 0) throw Error('Could not verify the new base ancestry.');
  const originalBase = r.base;
  const originalHead = r.head;
  const input = patch ? realpathSync(patch.path) : await snapshotTree(r, signal);
  const suffix = randomBytes(6).toString('hex');
  const checkout = 'work-rebase-' + suffix;
  const path = join(r.dir, checkout);
  const branch = 'devloop/' + r.key.toLowerCase() + '-' + r.id.slice(0, 8) + '-rebase-' + suffix;
  await git(['--git-dir', bare(r), 'worktree', 'add', '--detach', path, patch ? base : input], signal);
  try {
    if (patch) {
      await git(['apply', '--index', '--binary', '--', input], signal, path);
      await git([...commitArgs(r.p), 'commit', '-m', 'Devloop ' + r.key + ' rebased snapshot'], signal, path);
    } else {
      await git([...commitArgs(r.p), 'rebase', ...(r.p.commitSigning ? ['--gpg-sign'] : []), '--onto', base, originalBase], signal, path);
    }
    const head = await git(['rev-parse', 'HEAD'], signal, path);
    if (await git(['rev-parse', 'HEAD^{tree}'], signal, path) ===
        await git(['rev-parse', base + '^{tree}'], signal, path))
      throw new Human('No ticket changes remain relative to the new base.');
    await git(['switch', '-c', branch], signal, path);
    const rebased: Run = {
      ...r, checkout, branch, base, head, stage: 'setup', status: 'paused',
      reason: 'Rebased onto ' + r.p.base + '; resume for fresh review and QA.',
      reviewAfterSetup: true, inflight: false,
      priorReviewRounds: (r.priorReviewRounds ?? 0) + db.reviewRounds(r),
      dependencies: r.dependencies?.filter(({ scope }) => scope !== 'implementation'),
    };
    for (const field of ['approval', 'verified', 'finalFixHead', 'finalChecks', 'coverageRepair', 'fixCoverage', 'revalidateHead', 'review', 'checks', 'browserEvidence', 'browserNeeded', 'qaAssessment',
      'qaThread', 'reviewThread', 'session', 'remediationSession', 'implementationAttempt', 'implementationDecisionCount',
      'remediating', 'feedback', 'failureKind', 'limitStop', 'findings', 'findingsRound', 'precheck', 'fixKind', 'checkFixes', 'unverified', 'verificationRetries', 'verificationRetry'] as const) delete rebased[field];
    await clean(rebased, signal);
    if (!db.save(rebased, 'rebased', { originalBase, originalHead, original, base, head, dependencies: r.dependencies }))
      throw new Human('The run was cancelled while rebasing.');
    return { changed: true, base, original, path };
  } catch (error) {
    throw new Human('Rebase did not change the saved run. Inspect ' + path + '. ' + (error as Error).message);
  }
}
