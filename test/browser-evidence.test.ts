import test from 'node:test';
import assert from 'node:assert/strict';
import { assessBrowserEvidence, browserQAPassed, deferredBrowserScenarios } from '../src/browser-evidence.ts';
import type { BrowserObservation } from '../src/contract.ts';
import { body } from '../src/github.ts';
import type { Run } from '../src/state.ts';

const plan = [
  { id: 'details', steps: 'Open invoice 42', expected: 'Invoice 42 is shown' },
  { id: 'keyboard', steps: 'Focus the first row and press Enter', expected: 'Invoice 17 is shown' },
];
const report = (id: string, status: BrowserObservation['status'], observed: string) =>
  'DEVLOOP_QA ' + JSON.stringify({ id, status, observed });
const details = report('details', 'passed', 'Heading Invoice 42 appeared');
const keyboard = report('keyboard', 'passed', 'Heading Invoice 17 appeared');

test('browser promotion requires complete, unique observations for the reviewed head and plan', () => {
  const r = { head: 'approved', browserNeeded: true, review: { browserScenarios: plan } } as Run;
  for (const stdout of [
    '',
    details,
    details + '\n' + report('keyboard', 'passed', ' '),
    details + '\n' + keyboard + '\n' + keyboard,
    details + '\n' + keyboard + '\n' + report('other', 'passed', 'OK'),
    details + '\n' + report('keyboard', 'blocked', 'Missing fixture'),
  ]) {
    r.browserEvidence = assessBrowserEvidence('approved', plan, stdout);
    assert.equal(browserQAPassed(r), false, stdout);
  }
  const all = details + '\n' + keyboard;
  r.browserEvidence = assessBrowserEvidence('approved', plan, all);
  assert.equal(browserQAPassed(r), true);
  r.head = 'changed';
  assert.equal(browserQAPassed(r), false);
  r.head = 'approved';
  r.review!.browserScenarios = plan.map((s) => ({ ...s, expected: 'A new expectation' }));
  assert.equal(browserQAPassed(r), false);
});

test('a failed scenario remains actionable when the flow also reports a pass', () => {
  const evidence = assessBrowserEvidence(
    'approved', plan, [details, keyboard, report('details', 'failed', 'Invoice 76 appeared')].join('\n'),
  );
  assert.equal(evidence.scenarios[0].status, 'failed');
  assert.match(evidence.scenarios[0].observed!, /Invoice 76/);
  assert.ok(evidence.issues.length);
});

test('deferred QA stays blocked even when a flow claims it passed, and appears in the draft PR', () => {
  const run = {
    id: 'fixture', key: 'DEMO-1', base: 'base', head: 'approved', browserNeeded: true,
    ticket: { url: 'https://example.invalid/issue' },
    summary: { summary: 'Implemented independently', decisions: [], limitations: [] },
    review: { summary: 'Independently approved', findings: [], humanQA: [], browserScenarios: plan },
    dependencies: [{ key: 'DEMO-2', scope: 'verification', description: 'DEMO-2 supplies navigation.',
      checks: ['keyboard'], blocksProgress: false }],
    checks: [{ name: 'Independent browser QA', exit: 0, output: '' }],
  } as unknown as Run;
  const deferred = deferredBrowserScenarios(run);
  run.browserEvidence = assessBrowserEvidence('approved', plan, details + '\n' + keyboard, undefined, deferred);
  assert.equal(run.browserEvidence.scenarios[0].status, 'passed');
  assert.equal(run.browserEvidence.scenarios[1].status, 'blocked');
  assert.equal(browserQAPassed(run), false);
  assert.match(body(run), /Known issues \/ blockers[\s\S]*Deferred verification — DEMO-2 supplies navigation/);
  assert.match(body(run), /keyboard — blocked/);
  assert.doesNotMatch(body(run), /keyboard — passed/);
  const failed = assessBrowserEvidence('approved', plan, report('details', 'failed', 'Missing invoice'), undefined, deferred);
  assert.equal(failed.scenarios[0].status, 'failed');
});
