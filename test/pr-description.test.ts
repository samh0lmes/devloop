import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assessBrowserEvidence, providerBrowserScenarios } from '../src/browser-evidence.ts';
import { configSchema, example, resolveModels } from '../src/config.ts';
import { acceptanceVerification } from '../src/acceptance.ts';
import { body, orchestration, updatePRBody, updatePRProgress } from '../src/pr-description.ts';
import { collectScreenshots, discardScreenshots, publishScreenshots } from '../src/qa-artifacts.ts';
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

const orchestrationText = /DevLoop progress|Handoff notes|Prompt to give an agent|Next step|Code review rounds|Execution budgets/;

test('the PR description carries reviewer content only and no orchestration metadata', () => {
  const markdown = body(fixture(false));
  assert.match(markdown, /## Description[\s\S]*linear.app[\s\S]*## Reason\/Reference[\s\S]*## Testing[\s\S]*Browser QA[\s\S]*## Manual QA checklist/);
  assert.match(markdown, /Unit tests — passed \(`npm test`\)/);
  assert.match(markdown, /Generated with/);
  assert.doesNotMatch(markdown, /Screenshots|Private diagnostic output/);
  assert.doesNotMatch(markdown, orchestrationText);
  assert.match(markdown, /<!-- devloop-run:/);
  assert.doesNotMatch(body(fixture(false), true), orchestrationText);
});

test('Testing links the preview environment for manual verification', () => {
  const r = fixture();
  r.pr = 'https://github.com/example/demo/pull/12';
  r.p.browser = { paths: [], labels: [], start: [], flows: [],
    external: { url: 'https://app-{pr}.example.test', ready: { path: '/', timeoutSeconds: 60 }, prepare: [] } } as never;
  assert.match(body(r), /## Testing[\s\S]*Test environment: \[Preview environment\]\(https:\/\/app-12\.example\.test\/?\)/);
  assert.match(body(r, true), /Test environment: \[Preview environment\]/);
});

test('orchestration progress and handoff are available to the dashboard', () => {
  const r = fixture();
  r.rounds = 9;
  r.reviewedHead = head;
  delete r.approval;
  r.ci = { head, workflow: 'checks.yml', conclusion: 'failure' };
  let o = orchestration(r);
  assert.deepEqual(o.progress.steps.map(({ done, label }) => [done, label]), [
    [true, 'Implementation complete'], [true, 'Code review rounds completed: 9'], [false, 'Browser QA completed'],
  ]);
  assert.match(o.progress.next, /Diagnose the failed GitHub Actions workflow/);
  r.head = 'b'.repeat(40);
  o = orchestration(r);
  assert.equal(o.progress.steps[0].done, false);
  assert.match(o.progress.next, /Complete independent code review/);
  r.pr = 'https://github.com/example/demo/pull/12';
  assert.match(orchestration(r).prompt, /^Continue DEMO-22 on the existing pull request at https:\/\/github.com\/example\/demo\/pull\/12\./);
  assert.match(orchestration(r).notes.join('\n'), /Independent review is pending on this revision/);
});

test('updatePRProgress removes legacy orchestration sections and keeps reviewer content', () => {
  const r = fixture();
  const legacy = (key: string, text: string) => '<!-- devloop-section:' + key + ':0123456789abcdef -->\n' + text + '\n<!-- /devloop-section:' + key + ' -->\n\n';
  const previous = body(r).replace('Show recent activity and its date.', 'Author edit.')
    .replace('<!-- devloop-section:summary', legacy('progress', '## DevLoop progress') + legacy('handoff', '## Handoff notes') + '<!-- devloop-section:summary');
  const updated = updatePRProgress(r, previous);
  assert.match(updated, /Author edit\./);
  assert.match(updated, /Unit tests — passed/);
  assert.doesNotMatch(updated, orchestrationText);
  assert.equal(updatePRProgress(r, updated), updated);
});

test('blocked and partial QA show observations and the merge gate without adding functional tasks', () => {
  const r = fixture();
  r.browserEvidence = assessBrowserEvidence(head, scenarios, [
    report('desktop', 'passed', 'Three recent activity rows appeared'),
    report('mobile', 'failed', 'The filter menu was clipped'),
  ].join('\n'));
  r.browserEvidence.attempted = true;
  let markdown = body(r);
  assert.match(markdown, /1 passed · 1 failed/);
  assert.match(markdown, /mobile — failed · The filter menu was clipped/);
  assert.doesNotMatch(markdown, /\[ \] Filter activity on a narrow screen/);
  assert.doesNotMatch(markdown, /Known issues|Merge blocker|devloop-section:issues/);
  r.browserEvidence = assessBrowserEvidence(head, scenarios, scenarios.map(({ id }) =>
    report(id, 'blocked', 'Disposable database unavailable'),
  ).join('\n'));
  markdown = body(r);
  assert.match(markdown, /2 blocked/);
  assert.equal(markdown.match(/Disposable database unavailable/g)?.length, 1);
});

test('an isolated synthetic pass does not clear a provider dependency', () => {
  const r = fixture();
  r.dependencies = [{ key: 'sandbox', scope: 'verification', verificationMode: 'provider',
    description: 'Provider sandbox unavailable', checks: ['mobile'], blocksProgress: false }];
  const provider = providerBrowserScenarios(r);
  const desktop = report('desktop', 'passed', 'Activity appeared');
  r.browserEvidence = assessBrowserEvidence(head, scenarios, desktop + '\n' +
    report('mobile', 'passed', 'Synthetic activity was filtered', 'synthetic'), undefined, undefined, provider);
  assert.match(body(r), /1 passed · 1 blocked/);
  assert.match(body(r), /Synthetic activity was filtered/);
  r.browserEvidence = assessBrowserEvidence(head, scenarios, desktop + '\n' +
    report('mobile', 'passed', 'Sandbox event was filtered', 'provider'), undefined, undefined, provider);
  assert.match(body(r), /Passed: 2 passed/);
  assert.doesNotMatch(body(r), /Provider sandbox unavailable/);
});

test('screenshots are temporary: captured for verification, never shown in the PR, published only by a configured publisher', async (t) => {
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
  assert.doesNotMatch(body(r), /Screenshots|!\[/);

  // Without a publisher the temporary images are deleted and nothing is stored.
  const kept = structuredClone(r.qaArtifacts);
  discardScreenshots(r);
  assert.deepEqual(r.qaArtifacts.images, []);
  assert.equal(existsSync(screenshots), false);

  // Publication is optional and does not change acceptance results.
  mkdirSync(screenshots);
  writeFileSync(join(screenshots, 'activity.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBKsAAAAASUVORK5CYII=', 'base64'));
  r.qaArtifacts = kept;
  r.review!.acceptanceCriteria = [{ id: 'evidence', outcome: 'Screenshots are attached to the PR.', gap: null, publishedScreenshot: true,
    verification: [{ kind: 'browser', name: 'desktop', assertion: 'Activity appears.' }] }];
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
  r.approval = head;
  await assert.rejects(publishScreenshots(r, signal, ''), /explicit approval/);
  discardScreenshots(r);
  assert.equal(r.qaArtifacts.images.length, 1);
  await publishScreenshots(r, signal, head, async () => true);
  assert.equal(r.qaArtifacts.images[0].url, undefined);
  assert.deepEqual(acceptanceVerification(r)?.criteria, []);
  assert.doesNotMatch(body(r), /Attach screenshots|Screenshots are attached/);
  assert.doesNotMatch(body(r), /Merge blocker — acceptance verification is incomplete/);
  r.p.browser!.screenshotPublisher!.argv = hook(origin + '/activity.png');
  await publishScreenshots(r, signal, head, async () => true);
  assert.deepEqual(acceptanceVerification(r)?.criteria, []);
  assert.doesNotMatch(body(r), /images.example.test|!\[/);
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
  assert.match(updated, /Reviewer preface[\s\S]*Human summary edit[\s\S]*passed[\s\S]*\[x\] At 375[\s\S]*\[x\] Custom reviewer check[\s\S]*Human footer/);
  assert.equal(updated.match(/## Testing/g)?.length, 1);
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
  assert.doesNotMatch(current, /Prior evidence|Tested revision|Passed: \d+ passed/);
  assert.doesNotMatch(current, new RegExp(head));
});

test('template format uses the repository PR headings and survives updates', () => {
  const r = fixture(false);
  r.p.prFormat = 'template';
  const markdown = body(r);
  assert.match(markdown, /### Description[\s\S]*### Reason\/Reference[\s\S]*Implements \[DEMO-22\][\s\S]*### Testing[\s\S]*#### Manual QA checklist/);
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
  assert.match(markdown, new RegExp('Tested revision `' + head + '`[\\s\\S]*\\*\\*totals\\*\\* · passed'));
  assert.match(markdown, /\*\*receipt\*\* · unverified/);
  assert.match(markdown, /\[ \] Review the activity labels/);
  assert.match(markdown, /\[ \] Compare the terminal receipt.*Automation gap/);
  assert.doesNotMatch(markdown, /Recheck the totals/);
});

test('skipping browser QA finishes without a browser blocker and says so in the PR', () => {
  const r = fixture();
  r.review!.acceptanceCriteria = [{ id: 'filters', outcome: 'Filters work on mobile.', gap: null,
    verification: [{ kind: 'browser', name: 'mobile', assertion: 'Only matching events appear.' }] }];
  assert.match(body(r), /\*\*filters\*\* · unverified/);
  r.browserWaived = { at: new Date().toISOString(), head };
  r.browserNeeded = false;
  const markdown = body(r);
  assert.match(markdown, /Browser QA was skipped at the developer's request\. Nothing was verified in a browser/);
  assert.match(markdown, /\*\*filters\*\* · unverified[\s\S]*Browser QA was skipped/);
  assert.match(markdown, /\[ \] Verify filters manually/);
  assert.doesNotMatch(markdown, /Merge blocker/);
  assert.equal(orchestration(r).progress.steps.some(({ label }) => /Browser QA/.test(label)), false);
});

test('refresh removes only unchanged generated issues and preserves human notes', () => {
  const r = fixture();
  const issues = '### Known issues\n\n- Merge blocker';
  const checksum = createHash('sha256').update(issues).digest('hex').slice(0, 16);
  const previous = body(r) + '\n\n<!-- devloop-section:issues:' + checksum + ' -->\n' + issues + '\n<!-- /devloop-section:issues -->';
  assert.equal(updatePRBody(r, previous), body(r));
  assert.match(updatePRBody(r, previous.replace('Merge blocker', 'Human note')), /Human note/);
});
