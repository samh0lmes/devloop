import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { acceptanceBlocker, acceptanceVerification, coverageFinding, humanChecklist } from '../src/acceptance.ts';
import { assessBrowserEvidence, browserQAPassed } from '../src/browser-evidence.ts';
import { configSchema, example, resolveModels } from '../src/config.ts';
import { resultContract, type ReviewedCriterion } from '../src/contract.ts';
import { newRun } from '../src/state.ts';

const search = {
  id: 'search', outcome: 'Selecting a filter persists after reload.', gap: null,
  verification: [{ kind: 'browser', name: 'filter', assertion: 'Reload keeps the filter and shows only matching results.' }],
} satisfies ReviewedCriterion;
const scopes = {
  id: 'scopes', outcome: 'Other accounts cannot read those results.', gap: null,
  verification: [{ kind: 'check', name: 'Unit tests', assertion: 'A request from another account returns 403.' }],
} satisfies ReviewedCriterion;
const plan = [{ id: 'filter', steps: 'Filter and reload.', expected: 'The filter persists.', screenshot: true }];

function fixture() {
  const cfg = configSchema.parse(example), p = cfg.projects.demo;
  const r = newRun(tmpdir(), 'demo', 'DEMO-1', p, resolveModels(cfg, p, {}), cfg.limits);
  r.head = 'current';
  r.review = { summary: 'Reviewed', humanQA: [], findings: [], acceptanceCriteria: [search, scopes], browserScenarios: plan };
  return r;
}

test('review results require structured acceptance mapping and reject unmapped check names', () => {
  const r = fixture();
  const valid = { ...r.review, humanInput: null, manualQA: [] };
  assert.ok(resultContract('review').safeParse(valid).success);
  assert.ok(!resultContract('review').safeParse({ ...valid, acceptanceCriteria: undefined }).success);
  assert.equal(coverageFinding(r), undefined);
  r.p.checks = [];
  assert.match(coverageFinding(r)?.remediation ?? '', /scopes references an unavailable check Unit tests/);
});

test('acceptance outcomes distinguish stale, failed, and passed evidence by revision', () => {
  const r = fixture();
  r.checks = [{ name: 'Unit tests', exit: 0, output: 'Passed' }];
  r.checksHead = 'old';
  r.browserEvidence = assessBrowserEvidence('old', plan,
    'DEVLOOP_QA {"id":"filter","status":"passed","observed":"The filter survived reload"}');
  const statuses = () => acceptanceVerification(r)?.criteria.map(({ status }) => status);
  assert.deepEqual(statuses(), ['unverified', 'unverified']);

  r.checksHead = r.head;
  r.checks[0].exit = 1;
  r.browserEvidence.head = r.head!;
  assert.deepEqual(statuses(), ['passed', 'failed']);
  // A passed browser scenario needs no stored image: visual verification is the observation.
  r.checks[0].exit = 0;
  assert.deepEqual(statuses(), ['passed', 'passed']);
  assert.ok(browserQAPassed(r));

  r.browserEvidence.scenarios[0].status = 'failed';
  assert.deepEqual(statuses(), ['failed', 'passed']);
});

test('an external browser pass needs evidence that the deployment matches the revision', () => {
  const r = fixture();
  r.p.browser!.external = { url: 'https://preview.example.test', ready: { path: '/', timeoutSeconds: 60 }, prepare: [] };
  r.review!.browserScenarios = plan.map((scenario) => ({ ...scenario, screenshot: false }));
  r.browserEvidence = assessBrowserEvidence(r.head!, r.review!.browserScenarios,
    'DEVLOOP_QA {"id":"filter","status":"passed","observed":"The filter survived reload"}');
  assert.equal(acceptanceVerification(r)?.criteria[0].status, 'unverified');
  assert.match(acceptanceVerification(r)?.criteria[0].evidence[0].reason ?? '', /deployment/);
  r.browserEvidence.deploymentHead = r.head;
  assert.equal(acceptanceVerification(r)?.criteria[0].status, 'passed');
});

test('a legacy PR screenshot gap is optional while the underlying behavior still needs evidence', () => {
  const r = fixture();
  assert.ok(r.review);
  const image = {
    ...search, id: 'screenshot-on-pr', publishedScreenshot: true,
    outcome: 'A screenshot of the filter is attached to the PR.',
    gap: 'The ticket asks a person to attach an image.',
  };
  const behavior = { ...search, publishedScreenshot: true };
  r.summary = { summary: 'Filter', decisions: [], limitations: [], acceptanceCriteria: [behavior, image] };
  r.review.acceptanceCriteria = [behavior, image];
  assert.match(acceptanceBlocker(r) ?? '', /search \(unverified\)/);
  assert.doesNotMatch(acceptanceBlocker(r) ?? '', /screenshot-on-pr/);
  assert.deepEqual(humanChecklist(r), []);
  assert.ok(r.head);
  r.browserEvidence = assessBrowserEvidence(r.head, plan,
    'DEVLOOP_QA {"id":"filter","status":"passed","observed":"The filter survived reload"}');
  assert.equal(acceptanceBlocker(r), undefined);
  assert.deepEqual(acceptanceVerification(r)?.criteria.map(c => c.id), ['search']);
  assert.deepEqual(humanChecklist(r), []);
  r.review.acceptanceCriteria = [behavior];
  assert.equal(coverageFinding(r, [image]), undefined);
  assert.equal(acceptanceBlocker(r), undefined);
  r.browserEvidence.scenarios[0].status = 'failed';
  assert.match(acceptanceBlocker(r) ?? '', /search \(failed\)/);
});

test('a validation command cannot prove an outcome or fill a verification gap', () => {
  const r = fixture();
  r.p.checks.push({ name: 'Style', kind: 'validation', argv: ['lint'] });
  r.checksHead = r.finalFixHead = r.head;
  r.checks = ['Style', 'Unit tests'].map(name => ({ name, exit: 0, output: 'ok' }));
  const style = { ...scopes.verification[0], name: 'Style' };
  r.review!.acceptanceCriteria = [{ ...scopes, verification: [style] }];
  assert.match(acceptanceBlocker(r)!, /passing test/);
  r.review!.acceptanceCriteria = [{ ...scopes, gap: 'Missing cross-account assertion' }];
  r.fixCoverage = { head: r.head!, criteria: [{ id: 'scopes', checks: [style] }] };
  assert.match(acceptanceBlocker(r)!, /Missing cross-account assertion/);
  r.fixCoverage.criteria[0].checks = scopes.verification;
  assert.equal(acceptanceBlocker(r), undefined);
});
