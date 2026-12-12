import { deferredChecks } from './decisions.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { Human } from './contract.ts';
import type { Run, Store } from './state.ts';
import { command, success } from './proc.ts';
import { browserQA, browserQAPassed } from './browser-evidence.ts';
import { redact } from './redact.ts';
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
export function body(r: Run) {
  const list = (a: string[] | undefined) =>
    a?.length ? a.map((x) => '- ' + x).join('\n') : 'None recorded.';
  const human = [...r.review!.humanQA];
  const evidence = browserQA(r);
  const passed = browserQAPassed(r);
  const deferred = deferredChecks(r);
  if (evidence && !passed)
    human.push(
      'Exercise the acceptance criteria in the running app and attach sanitized screenshots.',
    );
  return [
    '<!-- devloop-run:' + r.id + ' -->',
    r.ticket!.url || ('Local task: ' + r.ticket!.description),
    '## Implementation',
    r.summary!.summary,
    '## Architectural decisions',
    list(r.summary!.decisions),
    '## Verification',
    'Base `' + r.base + '` · reviewed and tested head `' + r.head + '`.',
    'Independent code review: ' + r.review!.summary,
    list(r.checks!.map((c) => c.name + ' — exit ' + c.exit)),
    ...(r.ci?.head === r.head && r.ci?.url
      ? ['GitHub Actions: ' + r.ci.conclusion + ' · ' + r.ci.url]
      : []),
    ...(deferred.length ? [
      '## Deferred verification',
      list(deferred.map(({ description, checks }) => 'Blocked — ' + description +
        (checks.length ? ' Checks: ' + checks.join(', ') + '.' : ''))),
    ] : []),
    '## Browser QA',
    evidence
      ? passed
        ? 'All required browser scenarios passed on this revision.'
        : 'Required browser scenarios remain unverified.'
      : 'No configured browser trigger matched. Browser flows were not run.',
    ...(evidence
      ? [
          ...evidence.issues.map((issue) => '- ' + issue),
          ...evidence.scenarios.map((scenario) =>
            '- ' + scenario.id + ' — ' + scenario.status +
            '. Steps ' + scenario.steps + '. Expected ' + scenario.expected + '. Observed ' +
            (scenario.observed ?? 'no recorded observation') + '.'
          ),
        ]
      : []),
    '## Known limitations',
    list([
      ...r.summary!.limitations,
      ...(r.dependencies ?? []).filter(({ scope }) => scope !== 'verification')
        .map(({ description }) => 'Dependency — ' + description),
      ...r.review!.findings.map((f) => f.file + ' — ' + f.explanation),
    ]),
    ...(human.length
      ? ['## Human QA', human.map((x) => '- [ ] ' + x).join('\n')]
      : []),
  ].map(redact).join('\n\n');
}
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
async function currentPR(r: Run, s: AbortSignal) {
  const pr = await lookup(r, s);
  if (
    !pr ||
    pr.headRefOid !== r.head ||
    !r.head ||
    r.approval !== r.head ||
    r.verified !== r.head
  )
    throw new Human('PR head does not match the reviewed and tested revision');
  return pr;
}
export async function publish(r: Run, s: AbortSignal) {
  await clean(r, s);
  await identity(r, s);
  if (!r.head || r.approval !== r.head || r.verified !== r.head)
    throw new Human('Missing revision-bound evidence');
  const existing = await lookup(r, s);
  if (r.pr && !existing)
    throw new Human('Previously published PR cannot be found');
  const ref = 'refs/heads/' + r.branch;
  const refs = await git(
    [...remoteArgs, 'ls-remote', await checkRepo(r, s), 'refs/heads/' + r.p.base, ref],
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
  if (remote.get('refs/heads/' + r.p.base) !== r.base)
    throw new Human('Base branch advanced. Reverify the updated base.');
  const prior = remote.get(ref);
  if (prior !== r.head) {
    if (
      prior !== r.publishedHead ||
      (existing && (!existing.isDraft || existing.headRefOid !== prior))
    )
      throw new Human('Run branch or draft changed outside Devloop');
    await git(
      [...remoteArgs, 'push', await checkRepo(r, s), r.head + ':' + ref],
      s,
      work(r),
      ghEnv(r),
    );
  }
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
      body(r),
    );
  const pr = await currentPR(r, s);
  r.publishedHead = r.head;
  return pr.url;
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
    db.save(r, 'dispatch_intent', { ...r.ci });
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
export async function handoff(r: Run, s: AbortSignal) {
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
  if (pr.body !== body(r))
    await gh(
      r,
      [
        'api',
        '--method',
        'PATCH',
        'repos/' + r.p.github.repo + '/pulls/' + pr.number,
        '--input',
        '-',
      ],
      s,
      JSON.stringify({ body: body(r) }),
    );
  if (browserQA(r) && !browserQAPassed(r))
    throw new Human('Browser QA is unverified for this revision. Handoff withheld.');
  pr = await currentPR(r, s);
  if (pr.isDraft)
    await gh(
      r,
      ['pr', 'ready', String(pr.number), '--repo', r.p.github.repo],
      s,
    );
  const reviewer = r.p.github.reviewer;
  if (!reviewer) return;
  pr = await currentPR(r, s);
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
