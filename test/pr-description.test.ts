import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assessBrowserEvidence, providerBrowserScenarios } from '../src/browser-evidence.ts';
import { configSchema, example, resolveModels } from '../src/config.ts';
import { body, updatePRBody, updatePRProgress } from '../src/pr-description.ts';
import { collectScreenshots, publishScreenshots } from '../src/qa-artifacts.ts';
import { newRun } from '../src/state.ts';

const scenarios = [
  { id: 'desktop', steps: 'Open the activity page', expected: 'Recent activity is listed' },
  { id: 'mobile', steps: 'Filter activity on a narrow screen', expected: 'Only matching events appear' },
];
const head = 'a'.repeat(40);
function fixture(frontend = true) {
  const cfg = configSchema.parse(example);
  const p = cfg.projects.demo;
  const r = newRun(tmpdir(), 'demo', 'DEMO-22', p, resolveModels(cfg, p, {}), cfg.limits);
  r.ticket = { title: 'Show activity history', identifier: r.key, description: '', links: [], comments: [],
    url: 'https://linear.app/fictional/issue/DEMO-22', labels: [] };
  r.head = r.approval = r.verified = head;
  r.browserNeeded = frontend;
  r.review = {
    summary: 'Reviewed against ticket', findings: [], humanQA: [],
    browserScenarios: frontend ? scenarios : [],
    prSummary: ['Show recent activity and its date.', 'Make filters usable on mobile.'],
    manualQA: [{ id: 'filter-visual', action: 'At 375 px, open Activity and expand Filters.', expected: 'Controls fit without horizontal scrolling.' }],
  };
  r.checks = [{ name: 'Unit tests', command: ['npm', 'test'], exit: 0, output: 'Private diagnostic output' }];
  return r;
}
const report = (id: string, status: string, observed: string, evidence?: string) =>
  'DEVLOOP_QA ' + JSON.stringify({ id, status, observed, evidence });

test('backend handoff omits screenshots and keeps command output in artifacts', () => {
  const markdown = body(fixture(false));
  assert.match(markdown, /## Summary[\s\S]*linear.app[\s\S]*## Browser QA results[\s\S]*## Manual QA checklist[\s\S]*## Verification/);
  assert.match(markdown, /Unit tests — passed \(`npm test`\)/);
  assert.doesNotMatch(markdown, /Screenshots|Private diagnostic output/);
});

test('the progress checklist distinguishes review, browser QA and the next step', () => {
  const r = fixture();
  r.rounds = 9;
  r.reviewedHead = head;
  delete r.approval;
  r.ci = { head, workflow: 'checks.yml', conclusion: 'failure' };
  let markdown = body(r);
  assert.match(markdown, /\[x\] Implementation complete\n- \[x\] Code review rounds completed: 9\n- \[ \] Browser QA completed/);
  assert.match(markdown, /Next step\*\* Diagnose the failed GitHub Actions workflow/);

  r.head = 'b'.repeat(40);
  markdown = updatePRBody(r, markdown, true);
  assert.match(markdown, /\[ \] Implementation complete\n- \[ \] Code review rounds completed: 9\n- \[ \] Browser QA completed/);
  assert.match(markdown, /Next step\*\* Complete independent code review/);
  assert.equal(markdown.match(/## DevLoop progress/g)?.length, 1);

  r.approval = r.verified = r.head;
  r.browserEvidence = assessBrowserEvidence(r.head, scenarios, scenarios.map(({ id }) =>
    report(id, 'passed', 'Observed on this revision'),
  ).join('\n'));
  assert.match(updatePRBody(r, markdown), /\[x\] Browser QA completed/);
});

test('refreshing the progress of a paused PR preserves the author and verification sections', () => {
  const r = fixture();
  const previous = body(r).replace('Show recent activity and its date.', 'Author edit.');
  r.rounds = 11;
  r.status = 'paused';
  r.reason = 'A diagnostic that belongs in the run details';
  const updated = updatePRProgress(r, previous);
  assert.match(updated, /Author edit\./);
  assert.match(updated, /Unit tests — passed/);
  assert.match(updated, /Code review rounds completed: 11/);
  assert.match(updated, /Review the pause details in DevLoop/);
  assert.doesNotMatch(updated, /A diagnostic that belongs/);
  assert.equal(updatePRProgress(r, updated), updated);
  const legacy = previous.replace(/<!-- devloop-section:progress:[\da-f]+ -->[\s\S]*?<!-- \/devloop-section:progress -->\n\n/, '');
  assert.equal(updatePRProgress(r, legacy), updated);
  const edited = updated.replace('Resolve incomplete functional criteria', 'For this ticket, resolve incomplete functional criteria');
  assert.equal(updatePRProgress(r, edited), edited);
});

test('handoff gives another agent the PR context and outstanding work for the current revision', () => {
  const r = fixture();
  r.pr = 'https://github.com/example/demo/pull/12';
  r.ci = { head, workflow: 'checks.yml', conclusion: 'failure' };
  r.browserEvidence = assessBrowserEvidence(head, scenarios,
    report('desktop', 'passed', 'Confirmed in the browser'));
  const current = body(r);
  assert.match(current, /## Handoff notes[\s\S]*Independent review completed[\s\S]*1 of 2 scenarios passed/);
  assert.match(current, /\`\`\`text\nContinue DEMO-22 on the existing pull request at https:\/\/github.com\/example\/demo\/pull\/12\./);
  assert.match(current, /Diagnose the failed GitHub Actions workflow[\s\S]*Run the pending browser scenarios locally/);

  r.head = 'c'.repeat(40);
  const updated = updatePRProgress(r, current);
  const handoff = updated.split('## Handoff notes')[1].split('<!-- /devloop-section:handoff -->')[0];
  assert.match(handoff, /Independent review is pending on this revision/);
  assert.doesNotMatch(handoff, /reported failure|1 of 2 scenarios passed/);
  const legacy = current.replace(/<!-- devloop-section:handoff:[\da-f]+ -->[\s\S]*?<!-- \/devloop-section:handoff -->\n\n/, '');
  assert.equal(updatePRProgress(r, legacy), updated);
});

test('blocked and partial QA show observations and the merge gate without adding functional tasks', () => {
  const r = fixture();
  r.browserEvidence = assessBrowserEvidence(head, scenarios, [
    report('desktop', 'passed', 'Three recent activity rows appeared'),
    report('mobile', 'failed', 'The filter menu was clipped'),
  ].join('\n'));
  r.browserEvidence.attempted = true;
  let markdown = body(r);
  assert.match(markdown, /1 passed · 1 failed · 0 blocked/);
  assert.match(markdown, /mobile — failed · The filter menu was clipped/);
  assert.doesNotMatch(markdown, /\[ \] Filter activity on a narrow screen/);
  assert.match(markdown, /Merge blocker/);
  r.browserEvidence = assessBrowserEvidence(head, scenarios, scenarios.map(({ id }) =>
    report(id, 'blocked', 'Disposable database unavailable'),
  ).join('\n'));
  markdown = body(r);
  assert.match(markdown, /0 passed · 0 failed · 2 blocked/);
  assert.equal(markdown.match(/Disposable database unavailable/g)?.length, 1);
  assert.match(markdown, /No screenshot was captured/);
});

test('an isolated synthetic pass does not clear a provider dependency', () => {
  const r = fixture();
  r.dependencies = [{ key: 'sandbox', scope: 'verification', verificationMode: 'provider',
    description: 'Provider sandbox unavailable', checks: ['mobile'], blocksProgress: false }];
  const provider = providerBrowserScenarios(r);
  const desktop = report('desktop', 'passed', 'Activity appeared');
  r.browserEvidence = assessBrowserEvidence(head, scenarios, desktop + '\n' +
    report('mobile', 'passed', 'Synthetic activity was filtered', 'synthetic'), undefined, undefined, provider);
  assert.match(body(r), /1 passed · 0 failed · 1 blocked/);
  assert.match(body(r), /Synthetic activity was filtered/);
  r.browserEvidence = assessBrowserEvidence(head, scenarios, desktop + '\n' +
    report('mobile', 'passed', 'Sandbox event was filtered', 'provider'), undefined, undefined, provider);
  assert.match(body(r), /2 passed · 0 failed · 0 blocked/);
  assert.doesNotMatch(body(r), /Provider sandbox unavailable/);
});

test('sanitized captured screenshots require durable reachable publication and the same head', async (t) => {
  const r = fixture();
  const directory = mkdtempSync(join(tmpdir(), 'devloop-shot-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const screenshots = join(directory, 'screenshots');
  mkdirSync(screenshots);
  writeFileSync(join(screenshots, 'activity.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBKsAAAAASUVORK5CYII=', 'base64'));
  symlinkSync('activity.png', join(screenshots, 'linked.png'));
  r.browserEvidence = assessBrowserEvidence(head, scenarios, [
    report('desktop', 'passed', 'Activity appeared'), report('mobile', 'passed', 'Filters collapsed'),
  ].join('\n'));
  const screenshot = (file: string, sanitized = true) => 'DEVLOOP_SCREENSHOT ' +
    JSON.stringify({ scenario: 'desktop', label: 'Desktop activity', file, sanitized });
  r.qaArtifacts = collectScreenshots(head, directory,
    [screenshot('activity.png', false), screenshot('linked.png'), screenshot('activity.png')].join('\n'),
    r.browserEvidence);
  assert.equal(r.qaArtifacts.images.length, 1);
  assert.match(body(r), /Some screenshot reports were invalid/);
  const signal = new AbortController().signal;
  const origin = 'https://images.example.test';
  const hook = (url: string) => [
    process.execPath, '-e',
    'const data = JSON.parse(require("fs").readFileSync(0, "utf8"));' +
    'if (data.head !== ' + JSON.stringify(head) + ') process.exit(2);' +
    'console.log(JSON.stringify({"activity.png":' + JSON.stringify(url) + '}));',
  ];
  const flow = { paths: [], labels: [], start: [], flows: [] };
  r.p.browser = { ...flow, screenshotPublisher: { origin, argv: hook(origin + '/activity.png?token=short-lived') } };
  await publishScreenshots(r, signal, async () => true);
  assert.match(body(r), /did not return a reachable, durable image URL/);
  assert.doesNotMatch(body(r), /short-lived|!\[Desktop activity\]/);
  r.p.browser!.screenshotPublisher!.argv = hook(origin + '/activity.png');
  await publishScreenshots(r, signal, async () => true);
  assert.match(body(r), /!\[Desktop activity\]\(<https:\/\/images.example.test\/activity.png>\)/);
  r.head = 'b'.repeat(40);
  assert.doesNotMatch(body(r), /images.example.test/);
});

test('refresh replaces generated results and retains Markdown progress and reviewer edits', () => {
  const r = fixture();
  let existing = 'Reviewer preface\n\n' + body(r) + '\n\nHuman footer';
  existing = existing.replace('- [ ] At 375', '- [x] At 375').replace('Show recent activity and its date.', 'Human summary edit.');
  existing = existing.replace('<!-- /devloop-section:manual -->', '- [x] Custom reviewer check\n<!-- /devloop-section:manual -->');
  r.head = r.approval = r.verified = 'c'.repeat(40);
  r.browserEvidence = assessBrowserEvidence(r.head, scenarios, scenarios.map(({ id }) =>
    report(id, 'passed', 'Current evidence'),
  ).join('\n'));
  const updated = updatePRBody(r, existing);
  assert.equal(updatePRBody(r, updated), updated);
  assert.match(updated, /Reviewer preface[\s\S]*Human summary edit[\s\S]*2 passed[\s\S]*\[x\] At 375[\s\S]*\[x\] Custom reviewer check[\s\S]*Human footer/);
  assert.equal(updated.match(/## Browser QA results/g)?.length, 1);
  assert.doesNotMatch(updated, new RegExp(head));
  const legacy = updatePRBody(r, '<!-- devloop-run:' + r.id + ' -->\n\nLegacy author notes');
  assert.match(legacy, /Legacy author notes\s*<\/details>$/);
  assert.equal(updatePRBody(r, legacy), legacy);
});

test('a new draft revision replaces stale verification and preserves the reviewer checklist', () => {
  const r = fixture();
  r.browserEvidence = assessBrowserEvidence(head, scenarios, scenarios.map(({ id }) =>
    report(id, 'passed', 'Prior evidence'),
  ).join('\n'));
  const previous = body(r).replace('- [ ] At 375', '- [x] At 375') + '\n\nReviewer notes';
  r.head = 'd'.repeat(40);
  const current = updatePRBody(r, previous, true);
  assert.match(current, /Draft revision .+ Independent review and verification are pending/);
  assert.match(current, /\[x\] At 375[\s\S]*Reviewer notes/);
  assert.doesNotMatch(current, /Prior evidence|Tested revision|All required browser scenarios passed/);
  assert.doesNotMatch(current, new RegExp(head));
});

test('template format uses the repository PR headings and survives updates', () => {
  const r = fixture(false);
  r.p.prFormat = 'template';
  const markdown = body(r);
  assert.match(markdown, /### Description[\s\S]*### Reason\/Reference[\s\S]*Implements \[DEMO-22\][\s\S]*### Testing[\s\S]*#### Manual QA checklist[\s\S]*#### Verification/);
  assert.equal(markdown.match(/### Testing/g)?.length, 1);
  assert.doesNotMatch(markdown, /^## /m);
  assert.match(updatePRBody(r, markdown), /### Reason\/Reference/);
  assert.match(updatePRBody(r, '<!-- devloop-run:' + r.id + ' -->\nOld body'), /### Description/);
});

test('a project without a browser section reports a missing browser flow without moving scenarios to humans', async () => {
  const r = fixture();
  delete (r.p as { browser?: unknown }).browser;
  const { browserQA, browserQAPassed } = await import('../src/browser-evidence.ts');
  assert.equal(browserQA(r), undefined);
  assert.equal(!!browserQAPassed(r), false);
  const markdown = body(r);
  assert.match(markdown, /Browser QA is unverified.*needs a configured browser flow/);
  assert.doesNotMatch(markdown, /\[ \] Open the activity page/);
});

test('PR traces automated outcomes to the revision and keeps the product checklist focused', () => {
  const r = fixture(false);
  r.checksHead = r.head;
  r.review!.acceptanceCriteria = [
    { id: 'totals', outcome: 'Totals exclude archived items.', gap: null, verification: [
      { kind: 'check', name: 'Unit tests', assertion: 'An archived item does not change the total.' },
    ] },
    { id: 'receipt', outcome: 'The provider receipt matches the displayed label.', gap: 'The provider exposes receipts only on physical terminals.', verification: [] },
  ];
  r.review!.manualQA = [
    { id: 'copy', kind: 'product', action: 'Review the activity labels.', expected: 'The terms read naturally.' },
    { id: 'receipt', kind: 'functional-exception', criterionId: 'receipt', action: 'Compare the terminal receipt.', expected: 'The two labels match.', reason: 'The provider exposes receipts only on physical terminals.' },
    { id: 'totals', kind: 'functional-exception', criterionId: 'totals', action: 'Recheck the totals.', expected: 'Archived items are excluded.', reason: 'Redundant check.' },
  ];
  const markdown = body(r);
  assert.match(markdown, new RegExp('Acceptance verification[\\s\\S]*' + head + '[\\s\\S]*totals · passed'));
  assert.match(markdown, /Unit tests · passed — An archived item does not change the total/);
  assert.match(markdown, /receipt · unverified/);
  assert.match(markdown, /\[ \] Review the activity labels/);
  assert.match(markdown, /\[ \] Compare the terminal receipt.*Automation gap/);
  assert.doesNotMatch(markdown, /Recheck the totals/);
});
