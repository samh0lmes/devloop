import { setTimeout as delay } from 'node:timers/promises';
import { Human } from './contract.ts';
import { acceptanceBlocker, checksComplete } from './acceptance.ts';
import type { Run, Store } from './state.ts';
import { command, success } from './proc.ts';
import { browserQA, browserQAPassed } from './browser-evidence.ts';
import { body, updatePRBody, updatePRProgress } from './pr-description.ts';
import { finishReviews } from './reviews.ts';
import {
  clean,
  git,
  remoteArgs,
  ghEnv,
  work,
  checkRepo,
} from './git.ts';
export async function gh(
  r: Run,
  args: string[],
  signal: AbortSignal,
  input?: string,
) {
  return success(
    await command('gh', args, { env: ghEnv(r), signal, input }),
    'gh ' + args[0],
  );
}
export async function identity(r: Run, s: AbortSignal) {
  const who = await gh(r, ['api', 'user', '--jq', '.login'], s);
  if (who.toLowerCase() !== r.p.github.account.toLowerCase())
    throw new Human('GitHub account mismatch: ' + who);
}
export async function existingTicketPR(r: Run, s: AbortSignal): Promise<string | undefined> {
  const title = new RegExp('^(?:\\[' + r.key + '\\]|' + r.key + '(?=$|[\\s:]))', 'i');
  const branch = new RegExp('(?:^|/)' + r.key + '(?=$|[-_])', 'i');
  const rows = await gh(r, [
    'api', '--paginate', 'repos/' + r.p.github.repo + '/pulls?state=open&per_page=100',
    '--jq', '.[] | {url: .html_url, title, branch: .head.ref} | @json',
  ], s);
  // A PR body can mention other tickets and GitHub PR numbers.
  for (const row of rows.split('\n').filter(Boolean)) {
    const pr: { url: string; title: string; branch: string } = JSON.parse(row);
    if (title.test(pr.title) || branch.test(pr.branch)) return pr.url;
  }
}
export { body } from './pr-description.ts';
interface Pull {
  number: number;
  url: string;
  body: string;
  headRefOid: string;
  baseRefName: string;
  state: string;
  isCrossRepository: boolean;
  isDraft: boolean;
  reviewRequests: { login?: string }[];
}
async function lookup(r: Run, s: AbortSignal): Promise<Pull | undefined> {
  const rows: Pull[] = JSON.parse(
    await gh(
      r,
      [
        'pr',
        'list',
        '--repo',
        r.p.github.repo,
        '--head',
        r.branch,
        '--state',
        'all',
        '--json',
        'number,url,body,baseRefName,headRefOid,isCrossRepository,state,isDraft,reviewRequests',
      ],
      s,
    ),
  );
  if (!rows.length) return;
  const pr = rows[0];
  if (
    rows.length !== 1 ||
    pr.state !== 'OPEN' ||
    pr.isCrossRepository ||
    pr.baseRefName !== r.p.base ||
    !pr.body.includes('<!-- devloop-run:' + r.id + ' -->') ||
    (r.pr && pr.url !== r.pr)
  )
    throw new Human('Existing PR differs from this run: ' + pr.url);
  return pr;
}

export async function pullHead(r: Run, s: AbortSignal) {
  const pr = await lookup(r, s);
  if (!pr) throw new Human('Could not find the run’s open pull request.');
  return pr.headRefOid;
}
async function refreshDescription(r: Run, pr: Pull, s: AbortSignal, earlyDraft = false) {
  await saveDescription(r, pr, updatePRBody(r, pr.body, earlyDraft), s);
}

async function saveDescription(r: Run, pr: Pull, description: string, s: AbortSignal) {
  if (description === pr.body) return;
  await gh(r, [
    'api', '--method', 'PATCH', 'repos/' + r.p.github.repo + '/pulls/' + pr.number,
    '--input', '-',
  ], s, JSON.stringify({ body: description }));
}

export async function refreshRunPR(r: Run, signal: AbortSignal) {
  const s = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  const pr = await lookup(r, s);
  if (pr && pr.headRefOid === r.head) await saveDescription(r, pr, updatePRProgress(r, pr.body), s);
}

async function currentPR(r: Run, s: AbortSignal) {
  const pr = await lookup(r, s);
  if (
    !pr ||
    pr.headRefOid !== r.head ||
    !r.head ||
    r.approval !== r.head ||
    !checksComplete(r)
  )
    throw new Human('PR head does not match the reviewed and tested revision');
  return pr;
}
export function publish(r: Run, s: AbortSignal, db?: Store) {
  return syncPull(r, s, false, db);
}

export function publishDraft(r: Run, s: AbortSignal, db?: Store) {
  return syncPull(r, s, true, db);
}

export function requireActive(r: Run, s: AbortSignal, db?: Store) {
  s.throwIfAborted();
  if (db && (db.cancelled(r.key) || db.pauseRequested(r.key))) throw new Human('Publication interrupted.');
}
async function syncPull(r: Run, s: AbortSignal, earlyDraft: boolean, db?: Store) {
  await clean(r, s);
  await identity(r, s);
  if (!r.head || r.head === r.base) throw new Human('No implementation commit to publish');
  if (!earlyDraft && (r.approval !== r.head || !checksComplete(r)))
    throw new Human('Missing revision-bound evidence');
  let existing = await lookup(r, s);
  if (r.verificationDeferral?.head === r.head && (!existing?.isDraft || existing.headRefOid !== r.head))
    throw new Human('Deferral requires the same published draft revision.');
  if (r.pendingReviews && earlyDraft && existing && !existing.isDraft &&
      existing.headRefOid === r.publishedHead && existing.headRefOid === r.pendingReviews.original) {
    requireActive(r, s, db);
    await gh(r, ['pr', 'ready', '--undo', String(existing.number), '--repo', r.p.github.repo], s);
    existing = await lookup(r, s);
  }
  if (earlyDraft && existing && !existing.isDraft)
    throw new Human('The run pull request is no longer a draft');
  if (r.pr && !existing)
    throw new Human('Previously published PR cannot be found');
  const ref = 'refs/heads/' + r.branch;
  const origin = await checkRepo(r, s);
  const refs = await git(
    [...remoteArgs, 'ls-remote', origin, 'refs/heads/' + r.p.base, ref],
    s,
    undefined,
    ghEnv(r),
  );
  const remote = new Map(
    refs
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [sha, name] = l.split('\t');
        return [name, sha];
      }),
  );
  // An advanced base does not block publication; rebase the branch afterwards if needed.
  const prior = remote.get(ref);
  if (prior !== r.head && prior !== r.publishedHead)
    throw new Human('Remote branch changed. Reconcile manually.');
  if (prior !== r.head) {
    if (
      prior !== r.publishedHead ||
      (existing && (!existing.isDraft || existing.headRefOid !== prior))
    )
      throw new Human('Run branch or draft changed outside Devloop');
    await clean(r, s);
    requireActive(r, s, db);
    await git(
      [...remoteArgs, 'push', origin, r.head + ':' + ref],
      s,
      work(r),
      ghEnv(r),
    );
  }
  requireActive(r, s, db);
  if (!existing)
    await gh(
      r,
      [
        'pr',
        'create',
        '--repo',
        r.p.github.repo,
        '--head',
        r.branch,
        '--base',
        r.p.base,
        '--title',
        r.key + ' ' + r.ticket!.title,
        '--body-file',
        '-',
        '--draft',
      ],
      s,
      body(r, earlyDraft),
    );
  for (const backoff of [250, 500, 1000, 2000, 0]) {
    const pr = await lookup(r, s);
    if (pr?.headRefOid === r.head) {
      if (earlyDraft && !pr.isDraft) throw new Human('The run pull request is no longer a draft');
      if (existing) await refreshDescription(r, pr, s, earlyDraft);
      r.publishedHead = r.head;
      return pr.url;
    }
    // The pull request index may still report the previous push.
    if (!backoff || (pr && pr.headRefOid !== r.publishedHead)) break;
    const remoteHead = await git([...remoteArgs, 'ls-remote', origin, ref], s, undefined, ghEnv(r));
    if (remoteHead !== r.head + '\t' + ref) break;
    await delay(backoff, undefined, { signal: s });
  }
  throw new Human(earlyDraft ? 'Draft PR head does not match the implementation commit'
    : 'PR head does not match the reviewed and tested revision');
}

interface ActionRun {
  id: number;
  head_sha: string;
  head_branch: string;
  event: string;
  path: string;
  status: string;
  conclusion: string | null;
  html_url: string;
}
export async function checkCI(
  r: Run,
  db: Store,
  s: AbortSignal,
): Promise<string | undefined> {
  const workflow = r.p.github.workflow;
  if (!workflow) return;
  await identity(r, s);
  await currentPR(r, s);
  const api = 'repos/' + r.p.github.repo + '/actions';
  const endpoint = api + '/workflows/' + workflow;
  if (r.ci?.head !== r.head || r.ci?.workflow !== workflow) {
    r.ci = { head: r.head!, workflow, intentAt: Date.now() };
    // Commit intent before dispatch. Lost responses are reconciled by workflow, unique branch and SHA.
    if (!db.save(r, 'dispatch_intent', { ...r.ci })) throw new Human('Dispatch interrupted.');
    requireActive(r, s, db);
    const response = await gh(
      r,
      [
        'api',
        '-H',
        'X-GitHub-Api-Version: 2026-03-10',
        '--method',
        'POST',
        endpoint + '/dispatches',
        '-f',
        'ref=' + r.branch,
      ],
      s,
    );
    if (response) {
      r.ci.id = JSON.parse(response).workflow_run_id;
      db.save(r, 'dispatched', { ...r.ci });
    }
  }
  const ci = r.ci!;
  while (Date.now() < r.deadline) {
    s.throwIfAborted();
    if (!ci.id) {
      const q = new URLSearchParams({
        branch: r.branch,
        head_sha: ci.head,
        event: 'workflow_dispatch',
      });
      const list = JSON.parse(await gh(r, ['api', endpoint + '/runs?' + q], s))
        .workflow_runs as ActionRun[];
      if (list.length > 1)
        throw new Human('Ambiguous workflow runs for this revision');
      if (!list.length && ci.intentAt && Date.now() - ci.intentAt > 120000) {
        if (ci.allowRedispatch) {
          delete r.ci;
          db.save(r, 'operator_redispatch_after_empty_lookup', {
            head: ci.head,
          });
          return checkCI(r, db, s);
        }
        throw new Human(
          'Dispatch was not confirmed. Check Actions for this branch before retrying CI.',
        );
      }
      if (list.length === 1) {
        ci.id = list[0].id;
        db.save(r, 'reconciled_dispatch', { ...ci });
      }
    }
    if (ci.id) {
      const run: ActionRun = JSON.parse(
        await gh(r, ['api', api + '/runs/' + ci.id], s),
      );
      if (
        run.id !== ci.id ||
        run.head_sha !== ci.head ||
        run.head_branch !== r.branch ||
        run.event !== 'workflow_dispatch' ||
        run.path !== '.github/workflows/' + workflow
      )
        throw new Human(
          'GitHub workflow result belongs to a different revision or workflow',
        );
      if (run.status === 'completed') {
        ci.url = run.html_url;
        ci.conclusion = run.conclusion ?? 'unknown';
        db.save(r, 'workflow_completed', { ...ci });
        if (ci.conclusion !== 'success') await refreshDescription(r, await currentPR(r, s), s);
        if (ci.conclusion === 'success') return;
        if (ci.conclusion === 'failure') {
          const jobs = JSON.parse(
            await gh(
              r,
              ['api', api + '/runs/' + ci.id + '/jobs?per_page=100'],
              s,
            ),
          ).jobs;
          const failed = jobs
            .filter((j: { conclusion: string }) => j.conclusion === 'failure')
            .map((j: { name: string }) => j.name);
          return (
            workflow +
            ' failed on ' +
            ci.head +
            ': ' +
            failed.join(', ') +
            '. ' +
            ci.url +
            '\nReproduce the failing check in the worktree and fix it.'
          );
        }
        throw new Human('Workflow ended with ' + ci.conclusion + ': ' + ci.url);
      }
    }
    await delay(
      Math.min(10000, Math.max(1, r.deadline - Date.now())),
      undefined,
      { signal: s },
    );
  }
  throw new Human(
    'Workflow wait exceeded the run deadline. Retry ci with additional time to continue watching.',
  );
}
export async function handoff(r: Run, s: AbortSignal, hold = false, db?: Store) {
  if (r.verificationDeferral && r.verificationDeferral.head === r.head && !hold && r.manualApproval !== r.head)
    throw new Human('Manual QA approval is required for deferred verification.');
  if (hold || r.manualApproval) await clean(r, s);
  await identity(r, s);
  let pr = await currentPR(r, s);
  if (
    r.p.github.workflow &&
    (r.ci?.head !== r.head ||
      r.ci?.conclusion !== 'success' ||
      r.ci?.workflow !== r.p.github.workflow)
  )
    throw new Human(
      'Required GitHub workflow has not passed for the current head',
    );
  if (r.p.github.workflow) {
    const run: ActionRun = JSON.parse(
      await gh(
        r,
        ['api', 'repos/' + r.p.github.repo + '/actions/runs/' + r.ci!.id],
        s,
      ),
    );
    if (
      run.head_sha !== r.head ||
      run.head_branch !== r.branch ||
      run.path !== '.github/workflows/' + r.p.github.workflow ||
      run.status !== 'completed' ||
      run.conclusion !== 'success'
    )
      throw new Human(
        'Workflow changed after verification. Inspect ' + r.ci!.url,
      );
  }
  requireActive(r, s, db);
  pr = await currentPR(r, s);
  await refreshDescription(r, pr, s);
  const blocker = acceptanceBlocker(r);
  if (blocker) throw new Human(blocker);
  if (browserQA(r) && !browserQAPassed(r))
    throw new Human('Browser QA is unverified for this revision. Handoff withheld.');
  if (r.checks?.some(({ status }) => status === 'blocked'))
    throw new Human('Configured verification is blocked for this revision. Handoff withheld.');
  if (hold) {
    if (!pr.isDraft) throw new Human('Move the PR back to draft before continuing manual QA.');
    return;
  }
  if (r.pendingReviews) {
    if (!db) throw new Human('Missing review execution state.');
    await clean(r, s);
    await finishReviews(r, s, db);
  }
  pr = await currentPR(r, s);
  requireActive(r, s, db);
  if (pr.isDraft)
    await gh(
      r,
      ['pr', 'ready', String(pr.number), '--repo', r.p.github.repo],
      s,
    );
  const reviewer = r.p.github.reviewer;
  if (!reviewer) return;
  pr = await currentPR(r, s);
  requireActive(r, s, db);
  if (pr.isDraft) throw Error('PR is still a draft');
  const matches = (login?: string) =>
    login?.toLowerCase() === reviewer.toLowerCase();
  if (matches(r.p.github.account)) {
    const assigned = await gh(
      r,
      [
        'api', '--method', 'POST',
        'repos/' + r.p.github.repo + '/issues/' + pr.number + '/assignees',
        '--input', '-', '--jq', '.assignees[].login',
      ],
      s,
      JSON.stringify({ assignees: [reviewer] }),
    );
    if (!assigned.split('\n').some(matches))
      throw new Human('GitHub did not confirm the PR assignment');
    r.assignedTo = reviewer;
    console.log('Ready for your review: ' + pr.url);
    return;
  }
  if (!pr.reviewRequests.some((x) => matches(x.login))) {
    const endpoint = 'repos/' + r.p.github.repo + '/pulls/' + pr.number;
    const reviews = await gh(
      r,
      [
        'api',
        '--paginate',
        endpoint + '/reviews?per_page=100',
        '--jq',
        '.[] | [.user.login, .commit_id] | @tsv',
      ],
      s,
    );
    const alreadyReviewed = reviews.split('\n').some((line) => {
      const [login, sha] = line.split('\t');
      return matches(login) && sha === r.head;
    });
    if (!alreadyReviewed)
      await gh(
        r,
        [
          'api',
          '--method',
          'POST',
          endpoint + '/requested_reviewers',
          '--input',
          '-',
        ],
        s,
        JSON.stringify({ reviewers: [reviewer] }),
      );
  }
  r.reviewerRequested = reviewer;
}
