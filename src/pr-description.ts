import { createHash } from 'node:crypto';
import { browserQA, browserQAPassed, outstandingVerification } from './browser-evidence.ts';
import { verificationMode } from './decisions.ts';
import { acceptanceBlocker, acceptanceVerification, checksComplete, humanChecklist } from './acceptance.ts';
import { redact } from './redact.ts';
import { pullNumber } from './reviews.ts';
import type { Run } from './state.ts';

const browserRequired = (r: Run) => !r.browserWaived && !!(r.browserNeeded || r.review?.browserScenarios?.length);

function line(value: string, max = 260) {
  const cleaned = redact(value).replace(/\s+/g, ' ').trim();
  const excerpt = cleaned.length > max ? cleaned.slice(0, max - 1).trimEnd() + '…' : cleaned;
  return excerpt.replace(/[\\`*_\[\]]/g, '\\$&').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
const list = (items: string[]) => items.map((item) => '- ' + item).join('\n');
const unique = (items: string[]) => [...new Set(items.filter(Boolean))];
const hash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 16);

function link(value?: string) {
  try {
    const url = new URL(value ?? '');
    if (url.protocol === 'https:' && !url.username && !url.password && redact(url.href) === url.href)
      return '<' + url.href + '>';
  } catch { /* Work can originate from a local task. */ }
}

function checklist(r: Run) {
  return humanChecklist(r).slice(0, 8).map((item) => {
    const id = typeof item === 'string' ? item : item.id;
    const description = typeof item === 'string' ? line(item, 350) :
      line(item.action, 340) + ' Look for ' + line(item.expected, 220) +
      (item.kind === 'functional-exception' && item.reason ? ' Automation gap — ' + line(item.reason) : '');
    return '- [ ] ' + description + ' <!-- devloop-check:' + hash(id) + ':' + hash(description) + ' -->';
  }).join('\n');
}

function acceptanceSection(r: Run) {
  const report = acceptanceVerification(r);
  if (!report?.criteria.length) return;
  return [
    report.head ? 'Revision `' + line(report.head) + '`.' : 'Revision pending.',
    list(report.criteria.map(({ id, outcome, status, gap, evidence }) =>
      '**' + line(id) + ' · ' + status + '** — ' + line(outcome) + [
        ...evidence.map((entry) => '\n  - ' + line(entry.name) + ' · ' + entry.status + ' — ' +
          line(entry.assertion) + (entry.reason ? ' (' + line(entry.reason) + ')' : '')),
        ...(gap ? ['\n  - Verification gap — ' + line(gap)] : []),
      ].join(''))),
  ].join('\n\n');
}

function commandLabel(argv: string[]) {
  const text = redact(argv.map((arg) => /\s/.test(arg) ? JSON.stringify(arg) : arg).join(' '));
  const excerpt = text.length > 180 ? text.slice(0, 177) + '…' : text;
  return ' (' + '`' + excerpt.replaceAll('`', 'ꞌ').replace(/[\r\n]/g, ' ') + '`' + ')';
}

function nextStep(r: Run) {
  const reviewed = !!r.head && (r.reviewedHead === r.head || r.approval === r.head);
  const evidence = browserQA(r);
  const browserPassed = browserQAPassed(r);
  const required = browserRequired(r);
  const ci = r.ci?.head === r.head ? r.ci : undefined;
  if (r.pendingInput) return 'Resolve the pending decision in DevLoop.';
  if (r.status === 'done') return 'Review the PR for merge.';
  if (ci?.conclusion === 'failure') return 'Diagnose the failed GitHub Actions workflow and rerun it.';
  if (evidence?.attempted && !browserPassed) return 'Inspect the browser QA results and rerun the affected scenarios on this revision.';
  if (r.limitStop) return 'Resolve any remaining verification gaps and review the limit in DevLoop.';
  if (r.status === 'paused' || r.status === 'blocked') return 'Review the pause details in DevLoop before continuing.';
  if (!reviewed) return 'Complete independent code review on this revision.';
  if (required && !browserPassed) return 'Complete browser QA on this revision.';
  if (acceptanceBlocker(r)) return 'Resolve the functional verification gaps listed under Acceptance verification.';
  if (!checksComplete(r)) return 'Complete the configured verification checks.';
  if (r.p?.github.workflow && ci?.conclusion !== 'success') return 'Wait for GitHub Actions to pass on this revision.';
  if (r.verificationDeferral && r.verificationDeferral.head === r.head)
    return 'Verify deferred acceptance criteria manually before approving this draft.';
  if (r.status === 'awaiting_manual_qa' || (r.stage === 'handoff' && (r.p?.manualQA ?? !!r.p?.development) && r.manualApproval !== r.head))
    return 'Review the tested revision and approve the DevLoop handoff.';
  return 'Complete the DevLoop handoff.';
}

function progressNotes(r: Run) {
  const reviewed = !!r.head && (r.reviewedHead === r.head || r.approval === r.head);
  const required = browserRequired(r);
  return {
    steps: [
      { done: reviewed, label: 'Implementation complete' },
      { done: reviewed, label: 'Code review rounds completed: ' + r.rounds },
      ...(required ? [{ done: browserQAPassed(r), label: 'Browser QA completed' }] : []),
    ],
    next: nextStep(r),
  };
}

function handoffNotes(r: Run) {
  const head = r.head;
  const evidence = browserQA(r);
  const ci = r.ci?.head === head ? r.ci : undefined;
  const ciURL = link(ci?.url);
  const prURL = link(r.pr)?.slice(1, -1);
  const headIsCommit = !!head && /^[a-f0-9]{40,64}$/.test(head);
  const browserPending = browserRequired(r) && !browserQAPassed(r);
  const reviewComplete = !!head && (r.reviewedHead === head || r.approval === head);
  const checks = r.verified === head && head ? r.checks?.filter(({ exit }) => exit === 0).length ?? 0 : 0;
  const notes = [
    headIsCommit ? 'DevLoop revision `' + head + '`.' : 'Start from the current PR head.',
    reviewComplete ? 'Independent review completed on this revision.' : 'Independent review is pending on this revision.',
    ...(checks ? [checks + ' verification ' + (checks === 1 ? 'check passed.' : 'checks passed.')] : []),
    ...(evidence?.scenarios.length ? ['Browser QA reported ' +
      evidence.scenarios.filter(({ status }) => status === 'passed').length + ' of ' + evidence.scenarios.length +
      ' scenarios passed' + (browserPending ? '. Browser verification is incomplete.' : '.')] : browserPending ? ['Browser QA is pending.'] : []),
    ...(ci?.conclusion ? [(ciURL ? '[GitHub Actions](' + ciURL + ')' : 'GitHub Actions') + ' reported ' + line(ci.conclusion) + '.'] : []),
  ];
  const gap = acceptanceBlocker(r);
  if (gap) notes.push(line(gap, 650));
  const prompt = [
    'Continue ' + line(r.key) + ' on the existing pull request' + (prURL ? ' at ' + prURL : '') + '.',
    headIsCommit ? 'DevLoop recorded its results at ' + head + '. Confirm the PR head before relying on them.' :
      'Confirm the current PR head before starting.',
    'Read the linked ticket, PR diff, repository instructions, and verification notes.',
    nextStep(r),
    ...(browserPending ? ['Run the pending browser scenarios locally with isolated test data and record the results.'] : []),
    'Resolve incomplete functional criteria using existing automated checks at the lowest reliable layer. Map outcomes to criterion IDs and report the tested commit, remaining blockers, and next action. Leave subjective product acceptance to the human reviewer and leave the PR open.',
  ];
  return { notes, prompt: prompt.join('\n') };
}

/** Orchestration metadata for the local dashboard. None of it belongs in the PR description. */
export function orchestration(r: Run) {
  const { notes, prompt } = handoffNotes(r);
  return { progress: progressNotes(r), notes, prompt };
}

function environmentLink(r: Run) {
  const template = r.p?.browser?.external?.url;
  const number = pullNumber(r);
  if (!template || !number) return;
  const url = link(template.replaceAll('{pr}', String(number)).replaceAll('{branch}', r.branch ?? '')
    .replaceAll('{head}', r.head ?? '').replaceAll('{ticket}', r.key ?? ''));
  return url?.slice(1, -1);
}

const attribution = (r: Run) => r.models?.implementation?.provider === 'codex'
  ? '🤖 Generated with Codex' : '🤖 Generated with [Claude Code](https://claude.com/claude-code)';

function browserSummary(r: Run) {
  if (r.browserWaived) return 'Browser QA was skipped at the developer\'s request. Nothing was verified in a browser.';
  const evidence = browserQA(r);
  if (!evidence) return !r.p || r.p.browser
    ? 'Browser QA did not apply to this change.'
    : r.review?.browserScenarios?.length
      ? 'Browser QA is unverified. The project needs a configured browser flow for the reviewed scenarios.'
      : 'Browser QA is not configured for this project.';
  const count = (status: string) => evidence.scenarios.filter((scenario) => scenario.status === status).length;
  const counts = ['passed', 'failed', 'blocked', 'unverified'].map((status) => [status, count(status)] as const)
    .filter(([, n]) => n).map(([status, n]) => n + ' ' + status).join(' · ') || 'no scenarios';
  const groups = new Map<string, string[]>();
  for (const scenario of evidence.scenarios) {
    if (!scenario.observed) continue;
    const observation = scenario.observed.startsWith('Deferred: ')
      ? 'Prerequisites are listed under Known issues.' : line(scenario.observed, 240);
    const key = scenario.status + ' · ' + observation;
    groups.set(key, [...groups.get(key) ?? [], line(scenario.id, 70)]);
  }
  const observations = [...groups].sort(([a], [b]) => Number(a.startsWith('passed')) - Number(b.startsWith('passed')));
  const displayed = observations.slice(0, 6).map(([detail, ids]) =>
    ids.slice(0, 4).join(', ') + (ids.length > 4 ? ' and ' + (ids.length - 4) + ' more' : '') + ' — ' + detail);
  if (observations.length > displayed.length) displayed.push('More observations are in the dashboard.');
  for (const issue of evidence.issues.slice(0, 2)) displayed.push(line(issue));
  return [(browserQAPassed(r) ? 'Passed: ' : 'Unverified: ') + counts + '.', ...(displayed.length ? [list(displayed)] : [])].join('\n\n');
}

function sections(r: Run, earlyDraft: boolean) {
  const entries = new Map<string, string>();
  const template = r.p?.prFormat === 'template';
  const headings: Record<string, string> = {
    summary: 'Description', reason: 'Reason/Reference', testing: 'Testing', manual: 'Manual QA checklist', issues: 'Known issues',
  };
  const put = (key: string, content: string) => {
    const title = headings[key];
    if (!title) return entries.set(key, content);
    const level = !template ? '## ' : key === 'manual' ? '#### ' : '### ';
    return entries.set(key, level + title + '\n\n' + content);
  };
  const ticket = link(r.ticket?.url);
  const proposed = earlyDraft ? undefined : r.review?.prSummary;
  const summary = proposed?.length ? proposed : [r.ticket?.title ?? r.summary?.summary ?? r.key];
  put('summary', [
    ticket ? '[' + line(r.key ?? r.ticket?.identifier ?? 'Issue') + '](' + ticket + ')' : line(r.ticket?.title ?? r.key),
    list(summary.slice(0, 4).map((item) => line(item))),
  ].join('\n\n'));
  put('reason', ticket
    ? 'Implements [' + line(r.key ?? r.ticket?.identifier ?? 'Issue') + '](' + ticket + ')' +
      (r.ticket?.title ? ': ' + line(r.ticket.title) : '.')
    : line(r.ticket?.title ?? r.key));

  const environment = environmentLink(r);
  const environmentLine = environment ? 'Test environment: [Preview environment](' + environment + ')' : undefined;
  if (earlyDraft) {
    put('testing', [environmentLine, 'Draft revision `' + line(r.head ?? '') + '`. Independent review and verification are pending.']
      .filter(Boolean).join('\n\n'));
    put('attribution', attribution(r));
    return entries;
  }

  const exact = !!r.head && r.verified === r.head;
  const checks = exact || (r.head && r.checksHead === r.head) ? r.checks ?? [] : [];
  const ci = r.head && r.ci?.head === r.head ? r.ci : undefined;
  const ciLink = link(ci?.url);
  const report = acceptanceVerification(r);
  const acceptance = report?.criteria.length ? list(report.criteria.map(({ id, outcome, status, gap, evidence, awaitingHuman }) => {
    const unmet = evidence.find((entry) => entry.status !== 'passed');
    return '**' + line(id) + '** · ' + status + ' — ' + line(outcome) +
      (awaitingHuman ? ' (' + line(awaitingHuman) + ')' : status !== 'passed' && (gap || unmet?.reason) ? ' (' + line(gap ?? unmet!.reason!, 200) + ')' : '');
  })) : undefined;
  put('testing', [
    environmentLine,
    r.head ? (exact ? 'Tested revision ' : 'Target revision ') + '`' + line(r.head) + '`.' : 'No tested revision recorded.',
    '**Browser QA**\n\n' + browserSummary(r),
    ...(acceptance ? ['**Acceptance**\n\n' + acceptance] : []),
    '**Checks**\n\n' + (list([
      ...(r.approval === r.head && r.head ? ['Static review — ' + (r.review?.summary && r.review.summary.length <= 160 ? line(r.review.summary) : 'approved')] : []),
      ...checks.filter(({ name }) => !['Browser QA', 'Independent browser QA'].includes(name)).map((check) => {
        const status = check.exit === 0 ? 'passed' : check.exit === null ? check.status ?? 'unverified' : 'failed, exit ' + check.exit;
        const argv = check.command ?? r.p?.checks.find(({ name }) => name === check.name)?.argv;
        return line(check.name) + ' — ' + status + (argv ? commandLabel(argv) : '');
      }),
      ...(ciLink ? ['[GitHub Actions](' + ciLink + ') — ' + line(ci?.conclusion ?? 'pending')] : []),
    ]) || 'No checks recorded.'),
  ].filter(Boolean).join('\n\n'));

  const manual = checklist(r);
  if (manual) put('manual', manual);

  const outstanding = outstandingVerification(r);
  const issues = unique([
    ...(r.verificationDeferral && r.verificationDeferral.head === r.head
      ? ['Deferred to manual QA, unverified on this revision — ' + r.verificationDeferral.criteria.map(id => line(id)).join(', ')] : []),
    ...(r.browserWaived ? ['Browser QA was skipped at the developer\'s request; verify the browser behavior manually.'] : []),
    ...(acceptanceBlocker(r) ? ['Merge blocker — acceptance verification is incomplete.'] : []),
    ...(browserQA(r) && !browserQAPassed(r) ? ['Merge blocker — required browser evidence is incomplete.'] : []),
    ...(r.p?.github.workflow && ci?.conclusion !== 'success' ? ['Merge blocker — required GitHub Actions workflow has not passed on this revision.'] : []),
    ...(checks.some(({ status }) => status === 'blocked') ? ['Merge blocker — a configured verification command could not start.'] : []),
    ...outstanding.map((entry) => {
      const mode = verificationMode(r, entry);
      return (mode === 'runner' ? 'Runner setup' : mode === 'provider' ? 'Provider setup' : 'Deferred verification') + ' — ' + line(entry.description);
    }),
    ...(r.dependencies ?? []).filter(({ scope }) => scope !== 'verification')
      .map(({ description }) => 'Dependency — ' + line(description)),
    ...(r.summary?.limitations ?? []).filter((item) =>
      !/\b(?:browser scenarios?|browser runner|verification runner|tests? passed|checks? passed|syntax checks?|sandbox evidence|browser qa|tests? (?:were |was )?not run|no shell)\b/i.test(item))
      .map((item) => 'Implementation limitation — ' + line(item)),
    ...(r.findings
      ? [...r.findings.filter(({ status }) => status === 'open'), ...r.findings.filter(({ status, kind }) => status === 'deferred' && kind !== 'dependency')]
        .map(({ status, file, explanation }) => (status === 'open' ? 'Unresolved review blocker — ' : 'Deferred review finding — ') + line(file + ' · ' + explanation))
      : (r.review?.findings ?? []).filter(({ kind }) => kind !== 'dependency')
        .map(({ file, explanation }) => 'Review finding — ' + line(file + ' · ' + explanation))),
  ]);
  if (issues.length) put('issues', list(issues.slice(0, 10)));
  put('attribution', attribution(r));
  return entries;
}

const section = (key: string, content: string) =>
  '<!-- devloop-section:' + key + ':' + hash(content) + ' -->\n' + content + '\n<!-- /devloop-section:' + key + ' -->';

/** Older descriptions carried progress and handoff sections. Remove them; orchestration now lives in the dashboard. */
export function updatePRProgress(_r: Run, existing: string) {
  return existing.replace(/<!-- devloop-section:(progress|handoff):[\da-f]+ -->\n[\s\S]*?\n<!-- \/devloop-section:\1 -->\n*/g, '').trimEnd();
}

export function body(r: Run, earlyDraft = false) {
  return ['<!-- devloop-run:' + r.id + ' -->',
    ...[...sections(r, earlyDraft)].map(([key, value]) => section(key, value)),
  ].join('\n\n');
}

const task = /^- \[([ xX])\] (.+) <!-- devloop-check:([\da-f]+):([\da-f]+) -->$/;
function updateChecklist(previous: string, next: string) {
  const oldLines = previous.split('\n');
  const nextItems = new Map(next.split('\n').flatMap((text) => {
    const match = task.exec(text);
    return match ? [[match[3], text] as const] : [];
  }));
  const kept = oldLines.flatMap((text) => {
    const match = task.exec(text);
    if (!match) return [text];
    const [, checked, description, id, checksum] = match;
    const replacement = nextItems.get(id);
    nextItems.delete(id);
    if (hash(description) !== checksum || checked.toLowerCase() === 'x') return [text];
    return replacement ? [replacement] : [];
  });
  return [...kept, ...nextItems.values()].join('\n').trimEnd();
}

export function updatePRBody(r: Run, existing: string, earlyDraft = false) {
  const generated = sections(r, earlyDraft);
  const blocks = /<!-- devloop-section:([a-z]+):([\da-f]+) -->\n([\s\S]*?)\n<!-- \/devloop-section:\1 -->/g;
  const matches = [...existing.matchAll(blocks)];
  if (!matches.length) {
    const marker = '<!-- devloop-run:' + r.id + ' -->';
    const previous = existing.replace(marker, '').trim();
    return body(r, earlyDraft) + (previous ? '\n\n<details>\n<summary>Previous PR description</summary>\n\n' + previous + '\n\n</details>' : '');
  }
  const order = [...generated.keys()];
  return existing.replace(blocks, (block, key: string, checksum: string, previous: string) => {
    const next = generated.get(key);
    generated.delete(key);
    const additions = [...generated].filter(([name]) =>
      order.indexOf(name) < order.indexOf(key) && !matches.some((match) => match[1] === name),
    );
    const prefix = additions.map(([name, content]) => {
      generated.delete(name);
      return section(name, content) + '\n\n';
    }).join('');
    if (key === 'manual' && !earlyDraft) {
      const checklist = updateChecklist(previous, next ?? '');
      return prefix + (next || /^- \[[ xX]\] /m.test(checklist) ? section(key, checklist) : '');
    }
    if (key === 'manual') return prefix + block;
    return prefix + (hash(previous) === checksum ? next ? section(key, next) : '' : block);
  }).trimEnd() + (generated.size ? '\n\n' + [...generated].map(([key, value]) => section(key, value)).join('\n\n') : '');
}
