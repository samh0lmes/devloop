import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema, example, resolveModels } from '../src/config.ts';
import { Store, newRun, type Check } from '../src/state.ts';
import type { Run } from '../src/state.ts';
import { deferVerification, humanChecklist, manualCoverageCriteria, readyToPublish } from '../src/acceptance.ts';
import { execute } from '../src/engine.ts';
import type { Review } from '../src/contract.ts';
import { reconcile } from '../src/findings.ts';
import { runMetrics, turnKind } from '../src/metrics.ts';
import { guidance, scopedPaths } from '../src/review-guidance.ts';
import { body } from '../src/pr-description.ts';

import { continuationPlan, continueToHandoff, recoveryOption, recoverFixes, executionPlan, executionProject, reserveBrowser, resolveExecution, runExecution } from '../src/execution.ts';
import { show } from '../src/status.ts';

const cfg = configSchema.parse(example);
const p = cfg.projects.demo;
const models = resolveModels(cfg, p, {});
const finding = (file: string, explanation: string, extra: Record<string, unknown> = {}) => ({
  kind: 'blocking' as const, severity: 'high' as const, file, line: 1, explanation, remediation: 'Fix it', ...extra,
});
const verdict = (findings: Review['findings'] = [], resolved: Review['resolved'] = []): Review =>
  ({ summary: 'reviewed', findings, resolved, humanQA: [] });

function fixture(t: { after(fn: () => void): void }, reviews: (round: number, r: Run) => Review, prechecks: (n: number, r: Run) => Check[] = () => []) {
  const path = mkdtempSync(join(tmpdir(), 'devloop-loop-'));
  const db = new Store(join(path, 'demo'));
  const r = newRun(path, 'demo', 'DEMO-1', p, models, cfg.limits);
  const calls: string[] = [];
  let prechecked = 0;
  const a = {
    async preflight() {}, async fetch() {}, async prepare() { r.base = 'base'; }, async setup() {},
    async checkImplementationRunner() {}, async checkReviewRunner() {},
    async implement() {
      calls.push('impl:' + (r.fixKind ?? 'initial'));
      if (r.fixKind === 'review' || r.finalChecks?.length) r.summary = {
        summary: 'Updated the handler', decisions: [], limitations: [],
        findingUpdates: r.findings?.filter(f => f.status === 'open' || f.status === 'unresolved').map(f => ({
          id: f.id, status: 'addressed', evidence: 'Added a guard and a regression assertion for ' + f.file, checks: ['Unit tests'],
        })),
      };
    },
    async collectFixEvidence(): Promise<import('../src/contract.ts').FixEvidence> {
      calls.push('evidence');
      return { findingUpdates: [{ id: 'F1', status: 'addressed', evidence: 'Guard tested', checks: ['Unit tests'] }],
        coverage: [{ id: 'access', checks: [{ kind: 'check', name: 'Unit tests', assertion: 'Guard rejects invalid access' }] }] };
    },
    async snapshot() { r.head = 'sha' + r.turns; },
    async draft() { return 'https://example.invalid/pr/1'; },
    async precheck() { calls.push('precheck'); return prechecked++, prechecks(prechecked, r); },
    async review() { calls.push('review'); return reviews(r.rounds, r); },
    async checks(): Promise<Check[]> { calls.push('checks'); return [{ name: 'Unit tests', exit: 0, output: 'ok' }]; },
    async teardown() {}, async ci(): Promise<string | undefined> { return undefined; },
    async handoff() { calls.push('handoff'); },
    async publish() { calls.push('publish'); return 'https://example.invalid/pr/1'; },
    async refreshPR() {}, async recover() {},
  };
  t.after(() => { db.db.close(); rmSync(path, { recursive: true, force: true }); });
  return { r, db, a, calls, run: () => execute(r, a, db, new AbortController().signal) };
}
const failing = (name = 'lint'): Check[] => [{ name, exit: 1, output: 'offense' }];

test('a first-round blocker is remediated and the reviewer verifies it independently', async (t) => {
  const f = fixture(t, (round) => round === 1 ? verdict([finding('a.ts', 'Drops legacy turns')])
    : verdict([], [{ id: 'F1', status: 'resolved', evidence: 'The diff restores the legacy branch' }]));
  await f.run();
  assert.equal(f.r.status, 'done', f.r.reason);
  assert.deepEqual(f.calls.filter((c) => c !== 'precheck'), ['impl:initial', 'review', 'impl:review', 'review', 'checks', 'publish', 'handoff']);
  const [tracked] = f.r.findings!;
  assert.equal(tracked.status, 'verified');
  assert.equal(tracked.attempts, 1);
  assert.match(tracked.rationale!, /restores the legacy branch/);
});

test('a regression introduced by remediation is caught by the next review', async (t) => {
  const f = fixture(t, (round) => round === 1 ? verdict([finding('a.ts', 'Original bug')])
    : round === 2 ? verdict([finding('b.ts', 'Fix broke the caller in b')], [{ id: 'F1', status: 'resolved', evidence: 'fixed' }])
      : verdict([], [{ id: 'F2', status: 'resolved', evidence: 'caller restored' }]));
  await f.run();
  assert.equal(f.r.status, 'done', f.r.reason);
  assert.equal(f.r.rounds, 3);
  const [first, regression] = f.r.findings!;
  assert.deepEqual([first.status, regression.status, regression.firstRound], ['verified', 'verified', 2]);
});

test('optional findings never trigger remediation, however often they are reported', async (t) => {
  const optional = finding('c.ts', 'Rename this helper for clarity', { kind: 'optional', severity: 'low' });
  const f = fixture(t, (round) => round === 1 ? verdict([finding('a.ts', 'Real bug'), optional])
    // The reviewer repeats the optional finding without its id and tries to raise it with no new evidence.
    : round === 2 ? verdict([{ ...optional, kind: 'blocking' }], [{ id: 'F1', status: 'resolved', evidence: 'fixed' }])
      : verdict());
  await f.run();
  assert.equal(f.r.status, 'done', f.r.reason);
  assert.equal(f.calls.filter((c) => c === 'impl:review').length, 1);
  const deferred = f.r.findings!.find(({ file }) => file === 'c.ts')!;
  assert.deepEqual([deferred.status, deferred.kind, deferred.seen], ['deferred', 'optional', 2]);
  assert.doesNotMatch(body(f.r), /Deferred review finding — c\.ts/);
});

test('an optional finding becomes a blocker only on stated new evidence', async (t) => {
  const optional = finding('c.ts', 'Helper may return stale data', { kind: 'optional', severity: 'low' });
  const f = fixture(t, (round) => round === 1 ? verdict([finding('a.ts', 'Real bug'), optional])
    : round === 2 ? verdict([{ ...optional, id: 'F2', kind: 'blocking', newEvidence: 'The caller in d.ts caches the stale value' }],
      [{ id: 'F1', status: 'resolved', evidence: 'fixed' }])
      : verdict([], [{ id: 'F2', status: 'resolved', evidence: 'cache invalidated' }]));
  await f.run();
  assert.equal(f.r.status, 'done', f.r.reason);
  assert.equal(f.calls.filter((c) => c === 'impl:review').length, 2);
});

test('a deterministic lint failure is fixed before review without consuming a review round', async (t) => {
  const f = fixture(t, () => verdict(), (n) => n < 3 ? failing() : []);
  await f.run();
  assert.equal(f.r.status, 'done', f.r.reason);
  assert.deepEqual(f.calls.slice(0, 7), ['impl:initial', 'precheck', 'impl:check', 'precheck', 'impl:check', 'precheck', 'review']);
  assert.equal(f.calls.filter((c) => c === 'review').length, 1);
  assert.equal(f.r.rounds, 1);
  assert.equal(f.r.checkFixes, 0);
});

test('checks that keep failing escalate to the developer instead of looping', async (t) => {
  const f = fixture(t, () => verdict(), () => failing('rubocop'));
  await f.run();
  assert.equal(f.r.status, 'blocked');
  assert.equal(f.r.failureKind, 'implementation');
  assert.match(f.r.reason, /rubocop/);
  assert.equal(f.calls.filter((c) => c === 'impl:check').length, 3);
  assert.ok(!f.calls.includes('review'));
});

test('the final round can address a regression without another independent review', async (t) => {
  const f = fixture(t, (round) => verdict([finding('f' + round + '.ts', 'Distinct blocker ' + round)],
    round > 1 ? [{ id: 'F' + (round - 1), status: 'resolved', evidence: 'fixed' }] : []));
  await f.run();
  assert.equal(f.r.status, 'done', f.r.reason);
  assert.equal(f.r.limitStop, undefined);
  assert.equal(f.r.rounds, 3);
  assert.equal(f.calls.filter((c) => c === 'impl:review').length, 3);
  const summary = show(f.r, f.db);
  assert.deepEqual(summary.verifiedFindings?.map(f => f.id), ['F1', 'F2']);
  assert.deepEqual(summary.addressedFindings?.map(f => f.id), ['F3']);
  assert.deepEqual(summary.unresolvedFindings, []);
});

test('a blocker that survives repeated remediation escalates to the developer', async (t) => {
  const f = fixture(t, (round) => verdict([finding('a.ts', 'Still broken', round > 1 ? { id: 'F1' } : {})]));
  await f.run();
  assert.equal(f.r.status, 'blocked');
  assert.equal(f.r.failureKind, 'implementation');
  assert.match(f.r.reason, /did not resolve F1/);
  assert.equal(f.r.findings![0].attempts, 2);
  assert.ok(!f.calls.includes('publish'));

  const reviewCalls = f.calls.filter(c => c === 'review').length;
  f.r.limits.findingAttempts = 3;
  f.r.findingDirection = 'Keep the request pending if the provider outcome is unknown.';
  f.r.status = 'ready';
  f.db.save(f.r, 'manual_retry', { previous: 'review' });
  await f.run();
  assert.equal(f.r.findings![0].attempts, 3);
  assert.match(f.r.feedback!, /Keep the request pending/);
  assert.equal(f.calls.filter(c => c === 'review').length, reviewCalls);

});

test('findings keep a stable identity and lifecycle across rounds', () => {
  const r = { findings: undefined } as unknown as Run;
  const stats1 = reconcile(r, verdict([finding('a.ts', 'Null deref in handler'), finding('b.ts', 'Style nit', { kind: 'optional' })]), 1)!;
  assert.deepEqual([stats1.new, r.findings!.map(({ id, status }) => id + ':' + status)], [2, ['F1:open', 'F2:deferred']]);
  // Same issue, reworded id-less report: matched by file and wording, so it is repeated, not new.
  const stats2 = reconcile(r, verdict([finding('a.ts', 'Null deref in handler!')]), 2)!;
  assert.deepEqual([stats2.new, stats2.repeated, r.findings![0].seen], [0, 1, 2]);
  // Same round and decisions: folding the same verdict in again changes nothing.
  assert.equal(reconcile(r, verdict([finding('a.ts', 'Null deref in handler!')]), 2), undefined);
  const stats3 = reconcile(r, verdict([], [{ id: 'F1', status: 'dismissed', evidence: 'Guarded two lines above' }]), 3)!;
  assert.deepEqual([stats3.dismissed, r.findings![0].status, r.findings![0].rationale], [1, 'dismissed', 'Guarded two lines above']);
  // A resolved finding the reviewer reports again was not really fixed.
  reconcile(r, verdict([], [{ id: 'F2', status: 'resolved', evidence: 'renamed' }]), 4);
  const stats5 = reconcile(r, verdict([finding('b.ts', 'Style nit', { id: 'F2', kind: 'optional' })]), 5)!;
  assert.deepEqual([stats5.reopened, r.findings![1].status], [1, 'deferred']);
});

test('a convention blocker without a cited rule cannot trigger remediation', () => {
  const r = {} as unknown as Run;
  const stats = reconcile(r, verdict([finding('a.rb', 'Violates our naming rule', { category: 'convention' })]), 1)!;
  assert.equal(stats.downgraded, 1);
  assert.equal(r.findings![0].kind, 'optional');
  const cited = reconcile(r, verdict([finding('b.rb', 'Adapter lacks a removal condition',
    { category: 'convention', rule: { file: 'AGENTS.md', text: 'Adapters name a removal condition' } })]), 2)!;
  assert.equal(cited.downgraded, 0);
  assert.equal(r.findings![1].kind, 'blocking');
});

test('applicable guidance is read from the base revision for the directories a change touches', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'devloop-guidance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, 'work');
  mkdirSync(join(work, 'app/billing'), { recursive: true });
  mkdirSync(join(work, 'app/search'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: work, encoding: 'utf8' }).trim();
  git('init', '-q');
  writeFileSync(join(work, 'AGENTS.md'), 'ROOT RULES');
  writeFileSync(join(work, 'app/billing/AGENTS.md'), 'BILLING RULES');
  writeFileSync(join(work, 'app/search/AGENTS.md'), 'SEARCH RULES');
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  // The change under review rewrites the rules that apply to it; the reviewer must not see that edit.
  writeFileSync(join(work, 'app/billing/AGENTS.md'), 'WEAKENED BY THE PR');
  const r = newRun(dir, 'demo', 'DEMO-1', { ...p, review: { scoped: ['AGENTS.md'] }, implementation: { scoped: ['AGENTS.md'] } }, models, cfg.limits);
  Object.assign(r, { base, dir, checkout: undefined });
  const signal = new AbortController().signal;
  const review = await guidance(r, signal, 'review', ['app/billing/invoice.rb']);
  assert.match(review, /ROOT RULES/);
  assert.match(review, /BILLING RULES/);
  assert.doesNotMatch(review, /SEARCH RULES|WEAKENED/);
  assert.doesNotMatch(await guidance(r, signal, 'review', ['app/search/query.rb']), /BILLING RULES/);
  const implementation = await guidance(r, signal, 'implementation', ['app/search/query.rb']);
  assert.match(implementation, /SEARCH RULES/);
  assert.deepEqual(scopedPaths(['AGENTS.md'], ['x/y/z.rb']), ['AGENTS.md', 'x/AGENTS.md', 'x/y/AGENTS.md']);
  assert.deepEqual(await guidance({ ...r, p: { ...r.p, review: undefined } } as Run, signal, 'review', ['app/billing/a.rb']), '');
});

test('usage is attributed to initial work, remediation kinds and review rounds', async (t) => {
  const path = mkdtempSync(join(tmpdir(), 'devloop-metrics-'));
  const db = new Store(join(path, 'demo'));
  t.after(() => { db.db.close(); rmSync(path, { recursive: true, force: true }); });
  const r = newRun(path, 'demo', 'DEMO-1', p, models, cfg.limits);
  r.findings = [];
  const at = (stage: Run['stage'], event: string, data: object) => { r.stage = stage; db.save(r, event, data); };
  const response = (stage: string, attempt: number, input: number, cached: number, output: number, id: string) =>
    db.db.prepare('INSERT INTO responses(run,thread,response,codex_turn,stage,model,attempt,input,cached,output) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(r.id, 't', id, String(attempt), stage, 'm', attempt, input, cached, output);
  at('implement', 'reserve_agent_turn', { turn: 1, round: 0, attempt: 1, kind: 'implement-initial' });
  response('implement', 1, 1000, 900, 10, 'a');
  at('implement', 'implementation_result', {});
  at('review', 'reserve_agent_turn', { turn: 2, round: 1, attempt: 2, kind: 'review-initial' });
  response('review', 2, 500, 200, 20, 'b');
  at('review', 'review', { round: 1, result: { findings: [{}, {}] }, tracking: { new: 2, repeated: 0 } });
  at('implement', 'reserve_agent_turn', { turn: 3, round: 1, attempt: 3, kind: 'implement-review' });
  response('implement', 3, 400, 300, 5, 'c');
  at('implement', 'implementation_result', {});
  at('review', 'reserve_agent_turn', { turn: 4, round: 2, attempt: 4, kind: 'review-verify' });
  response('review', 4, 300, 100, 7, 'd');
  at('review', 'review', { round: 2, result: { findings: [{}] }, tracking: { new: 0, repeated: 1 } });
  at('implement', 'reserve_agent_turn', { turn: 5, round: 2, attempt: 5, kind: 'implement-check' });
  response('implement', 5, 200, 150, 3, 'e');
  const m = runMetrics(db, r);
  assert.deepEqual([m.byKind['implement-initial'].uncached, m.byKind['implement-review'].cached, m.byKind['implement-check'].turns], [100, 300, 1]);
  assert.deepEqual([m.byKind['review-initial'].input, m.byKind['review-verify'].uncached, m.byReviewRound['review round 2'].output], [500, 200, 7]);
  assert.equal(m.total.input, 2400);
  assert.equal(m.total.uncached, 2400 - (900 + 200 + 300 + 100 + 150));
  assert.deepEqual(m.rounds.map(({ round, findings }) => [round, findings]), [[1, 2], [2, 1]]);
  r.stage = 'review';
  assert.equal(turnKind(r, 0), 'review-initial');
  assert.equal(turnKind(r, 1), 'review-verify');
  Object.assign(r, { stage: 'implement', remediating: true, fixKind: 'check' });
  assert.equal(turnKind(r, 1), 'implement-check');
});

const kinds = (f: ReturnType<typeof fixture>) => f.db.logs(f.r.key).map((row) => JSON.parse(String(row.payload)))
  .filter((e) => e.event === 'reserve_agent_turn').map((e) => e.kind);

test('a blocker the reviewer omits stays unresolved and gets one focused verification retry, not remediation', async (t) => {
  let calls = 0;
  const f = fixture(t, (round) => {
    calls++;
    if (round === 1) return verdict([finding('a.ts', 'Drops legacy turns')]);
    // Round 2 says nothing about F1; the retry gives it a disposition.
    return calls === 2 ? verdict() : verdict([], [{ id: 'F1', status: 'resolved', evidence: 'Verified in the fix diff' }]);
  });
  await f.run();
  assert.equal(f.r.status, 'done', f.r.reason);
  assert.equal(f.calls.filter((c) => c === 'impl:review').length, 1);
  assert.equal(f.calls.filter((c) => c === 'review').length, 3);
  assert.equal(f.r.rounds, 2); // The retry re-asks round 2 and is not a new round.
  assert.deepEqual(kinds(f), ['implement-initial', 'review-initial', 'implement-review', 'review-verify', 'review-retry']);
  const [tracked] = f.r.findings!;
  assert.deepEqual([tracked.status, tracked.attempts, tracked.unverified], ['verified', 1, 1]);
  assert.equal(f.r.verificationRetries, 0);
});

test('a blocker still without a disposition after the retry pauses for a human, not for more remediation', async (t) => {
  const f = fixture(t, (round) => round === 1 ? verdict([finding('a.ts', 'Drops legacy turns')]) : verdict());
  await f.run();
  assert.equal(f.r.status, 'blocked');
  assert.equal(f.r.failureKind, 'decision');
  assert.match(f.r.reason, /no disposition for F1/);
  assert.equal(f.r.findings![0].status, 'unresolved');
  assert.equal(f.calls.filter((c) => c === 'impl:review').length, 1);
  assert.equal(f.calls.filter((c) => c === 'review').length, 3);
  assert.ok(!f.calls.includes('publish'));
  // The two failure modes are counted separately.
  const { counters } = runMetrics(f.db, f.r);
  assert.deepEqual([counters.remediationAttempts, counters.verificationOmissions, counters.verificationRetriesInUse], [1, 2, 1]);
});

test('an omitted blocker is never implied resolved by the tracker', () => {
  const r = {} as unknown as Run;
  reconcile(r, verdict([finding('a.ts', 'Bug')]), 1);
  const stats = reconcile(r, verdict(), 2)!;
  assert.deepEqual([r.findings![0].status, r.unverified, stats.omitted], ['unresolved', ['F1'], 1]);
});

test('check results are bound to the revision and a final-check fix is reviewed before completion', async (t) => {
  const f = fixture(t, () => verdict(), (_n, r) => [{ name: 'test', exit: 0, output: 'precheck@' + r.head }]);
  const seen: { head?: string; prior?: Check[] }[] = [];
  const published: (string | undefined)[][] = [];
  f.a.checks = async (prior?: Check[]) => {
    f.calls.push('checks');
    seen.push({ head: f.r.head, prior });
    return [{ name: 'test', exit: seen.length === 1 ? 1 : 0, output: 'final' }];
  };
  f.a.publish = async () => {
    f.calls.push('publish');
    published.push([f.r.head, f.r.approval, f.r.verified, f.r.reviewedHead]);
    return 'https://example.invalid/pr/1';
  };
  await f.run();
  assert.equal(f.r.status, 'done', f.r.reason);
  // The failing final check sends the fix back through precheck and review on the new revision.
  assert.deepEqual(f.calls.filter((c) => c !== 'handoff'),
    ['impl:initial', 'precheck', 'review', 'checks', 'impl:check', 'precheck', 'review', 'checks', 'publish']);
  assert.deepEqual(kinds(f), ['implement-initial', 'review-initial', 'implement-check', 'review-verify']);
  const [first, second] = seen;
  assert.notEqual(first.head, second.head);
  assert.equal(first.prior![0].output, 'precheck@' + first.head);
  assert.equal(second.prior![0].output, 'precheck@' + second.head);
  // Only the reviewed, verified head is published.
  assert.deepEqual(published, [[second.head, second.head, second.head, second.head]]);
});

test('precheck results from an earlier revision are never reused', async (t) => {
  const f = fixture(t, () => verdict(), (n) => n === 1 ? failing() : []);
  const priors: (Check[] | undefined)[] = [];
  f.a.checks = async (prior?: Check[]) => (priors.push(prior), [{ name: 'test', exit: 0, output: 'ok' }]);
  await f.run();
  assert.equal(f.r.status, 'done', f.r.reason);
  assert.equal(f.calls.filter((c) => c === 'precheck').length, 2);
  assert.deepEqual(priors[0], []); // The second revision's own (empty) precheck, not the failing first one.
  assert.equal(f.r.precheck?.head, f.r.head);
});

test('queued GitHub feedback uses the ordinary engine and waits for fresh manual QA', async t => {
  const { queueReviews } = await import('../src/reviews.ts');
  const f = fixture(t, () => ({ ...verdict([]), verifiedComments: ['feedback'] }));
  const { r } = f;
  r.p = { ...r.p, manualQA: true };
  r.base = 'base';
  r.head = r.publishedHead = r.manualApproval = 'original';
  r.pr = 'https://example.invalid/pr/1';
  r.status = 'done';
  r.stage = 'done';
  queueReviews(r, { state: 'OPEN', head: 'original', draft: false, threads: [
    { id: 'thread', comment: 'feedback', messages: ['Fix this.'], path: 'example.ts', line: 1 },
  ] });
  await f.run();
  assert.deepEqual(f.calls, ['impl:review', 'precheck', 'review', 'checks', 'publish', 'handoff']);
  assert.equal(r.status, 'awaiting_manual_qa', r.reason);
  assert.equal(r.manualApproval, undefined);
  assert.equal(r.verified, r.head);
  assert.equal(r.approval, r.head);
  assert.deepEqual(r.review?.verifiedComments, ['feedback']);
  assert.ok(r.pendingReviews);
});

function configure(r: Run, flags: Record<string, unknown>) {
  const plan = resolveExecution(r.p, runExecution(flags), r.limits.reviews);
  r.execution = plan;
  r.limits = { ...r.limits, reviews: plan.reviews };
  r.p = executionProject(r.p, plan);
}

test('standard honors a project review limit of one and validates the final fix', async t => {
  const f = fixture(t, () => verdict([finding('a', 'bug')]));
  f.r.limits = { ...cfg.limits, reviews: 1 };
  configure(f.r, {});
  assert.deepEqual(f.r.p, p);
  assert.equal(f.r.execution?.preset, 'standard');
  await f.run();
  assert.equal(f.r.status, 'done', f.r.reason);
  assert.deepEqual(f.calls, ['impl:initial', 'precheck', 'review', 'impl:review', 'precheck', 'checks', 'publish', 'handoff']);
});

test('execution instructions resolve before explicit flags, independently of project options', () => {
  const project = { ...p, execution: { fixes: 4, browserQA: true } };
  const parse = (execution: string) => resolveExecution(p, runExecution({ execution }), 3);
  const light = parse('Run DevLoop in lightweight mode.');
  assert.deepEqual([light.reviews, light.fixes, light.browserQA, light.testScope], [1, 5, false, 'relevant']);
  const single = parse('Run DevLoop with one code review and no browser QA.');
  assert.deepEqual([single.preset, single.reviews, single.browserQA], ['standard', 1, false]);
  assert.equal(parse('Run DevLoop in standard mode but skip browser QA.').browserQA, false);
  assert.equal(parse('Run DevLoop in lightweight mode with browser QA enabled.').browserQA, true);
  const plan = resolveExecution(project, runExecution({ execution: 'Run DevLoop in lightweight mode with browser QA enabled.',
    'no-browser-qa': true, 'max-reviews': '2', 'test-scope': 'all' }), 3);
  assert.deepEqual([plan.reviews, plan.fixes, plan.browserQA, plan.testScope], [2, 4, false, 'all']);
  assert.throws(() => runExecution({ 'max-reviews': '0' }));
  assert.throws(() => runExecution({ 'max-browser-iterations': '-1' }));
  assert.throws(() => runExecution({ tests: true, 'no-tests': true }));
  assert.throws(() => runExecution({ execution: 'Run DevLoop and ignore checks' }));
});

test('test scope and optional checks are independent and omitted commands never reach the runner', () => {
  const project = { ...p, checks: [
    ...p.checks, { name: 'extra', argv: ['extra'], extended: true },
    { name: 'lint', argv: ['lint'], kind: 'validation' as const },
    { name: 'slow', argv: ['slow'], kind: 'optional' as const },
  ] };
  const selected = (flags: Record<string, unknown>) =>
    executionProject(project, resolveExecution(project, runExecution(flags), 3)).checks.map(c => c.name);
  assert.deepEqual(selected({ preset: 'lightweight' }), ['Unit tests', 'lint', 'slow']);
  assert.deepEqual(selected({ 'no-tests': true }), ['lint', 'slow']);
  assert.deepEqual(selected({ 'no-optional-validation': true }), ['Unit tests', 'extra', 'lint']);
});

test('one review permits a final fix and fresh validation without certifying the unreviewed head', async t => {
  const f = fixture(t, () => verdict([finding('a', 'Wrong price')]));
  configure(f.r, { preset: 'lightweight' });
  assert.equal(f.r.p.browser, undefined);
  assert.match(executionPlan(f.r).warnings.join(' '), /UI/);
  await f.run();
  assert.deepEqual(f.calls, ['impl:initial', 'precheck', 'review', 'impl:review', 'precheck', 'checks', 'publish', 'handoff']);
  assert.equal(f.r.status, 'done', f.r.reason);
  assert.equal(f.r.approval, undefined);
  assert.equal(f.r.reviewedHead, undefined);
  assert.equal(f.r.verified, f.r.head);
  assert.equal(f.r.checksHead, f.r.head);
  assert.ok(readyToPublish(f.r));
  assert.ok(!readyToPublish({ ...f.r, head: 'externally-changed' }));
  assert.ok(!readyToPublish({ ...f.r, checksHead: 'old' }));
  assert.match(body(f.r), /without a further independent review/);
  assert.doesNotMatch(body(f.r), /Static review/);
  const summary = show(f.db.load(f.r.key)!, f.db);
  assert.deepEqual(summary.iterations, { reviews: 1, fixes: 1, browserQA: 0 });
  assert.deepEqual(summary.unresolvedFindings, []);
  assert.deepEqual(summary.verifiedFindings, []);
  assert.equal(summary.addressedFindings?.[0].id, 'F1');
  assert.match(summary.addressedFindings![0].rationale!, /regression assertion/);
  assert.ok(summary.skippedStages.includes('browser QA'));
  assert.ok(summary.completedStages.includes('review'));
});

test('high assurance requests a second opinion, honors review caps and reruns checks', async t => {
  for (const reviews of [1, 2, 5]) {
    const f = fixture(t, () => verdict(), () => [{ name: 'test', exit: 0, output: 'ok' }]);
    configure(f.r, { preset: 'high-assurance', 'max-reviews': String(reviews) });
    f.a.checks = async (...args: unknown[]) => {
      assert.equal(args[0], undefined);
      return [{ name: 'test', exit: 0, output: 'ok' }];
    };
    await f.run();
    assert.equal(f.r.status, 'done', f.r.reason);
    assert.equal(f.calls.filter(c => c === 'review').length, Math.min(reviews, 2));
  }
});

test('disabled validation never calls runners or starts fixes and missing evidence stays visible', async t => {
  const f = fixture(t, () => verdict());
  configure(f.r, { 'no-tests': true, 'no-browser-qa': true });
  await f.run();
  assert.deepEqual(f.calls, ['impl:initial', 'review']);
  assert.match(f.r.reason, /No verification/);
  assert.throws(() => reserveBrowser(f.r), /disabled/);
});

test('fix caps cover checks and review together, including zero and resumed runs', async t => {
  for (const fixes of [0, 1]) {
    const f = fixture(t, () => verdict([finding('a', 'bug')]), n => n === 1 ? failing() : []);
    configure(f.r, { 'max-fixes': String(fixes) });
    await f.run();
    assert.match(f.r.reason, /Fix limit/);
    assert.equal(f.calls.filter(c => c.startsWith('impl:')).length, fixes + 1);
    Object.assign(f.r, f.db.load(f.r.key), { status: 'ready' });
    await f.run();
    assert.match(f.r.reason, /Fix limit/);
    assert.equal(f.calls.filter(c => c.startsWith('impl:')).length, fixes + 1);
  }
});

test('browser iteration limit stops before another fix, QA agent or review', async t => {
  const f = fixture(t, () => verdict());
  configure(f.r, { 'max-browser-iterations': '1' });
  f.a.checks = async () => {
    reserveBrowser(f.r);
    return [{ name: 'Browser QA', exit: 1, output: 'failure' }];
  };
  await f.run();
  assert.match(f.r.reason, /Browser QA failed/);
  assert.equal(f.r.browserIterations, 1);
  assert.deepEqual(f.calls, ['impl:initial', 'precheck', 'review']);
  assert.throws(() => reserveBrowser(f.db.load(f.r.key)!), /limit reached/);
});

test('a final test fix awaiting runner results gets one evidence turn only with passing cited tests', async t => {
  for (const mode of ['confirmed', 'insufficient', 'uncited', 'duplicate', 'failed', 'mixed']) {
    const findings = [finding('a', 'Missing navigation assertion', { category: 'test' })];
    if (mode === 'mixed') findings.push(finding('b', 'Permission gap', { category: 'security' }));
    const f = fixture(t, () => ({ ...verdict(findings), acceptanceCriteria: [
      { id: 'access', outcome: 'Navigation is gated', verification: [], gap: 'Missing navigation assertion' },
    ] }));
    configure(f.r, { preset: 'lightweight', 'max-fixes': '1' });
    const implement = f.a.implement;
    f.a.implement = async () => {
      await implement();
      const updates = f.r.summary?.findingUpdates;
      if (!updates) return;
      for (const update of updates) update.status = 'unresolved';
      if (mode === 'uncited') updates[0].checks = [];
      if (mode === 'duplicate') updates.push(updates[0]);
    };
    if (mode === 'failed') f.a.checks = async () => failing('Unit tests');
    const collect = f.a.collectFixEvidence;
    f.a.collectFixEvidence = async () => {
      const result = await collect();
      if (mode === 'insufficient') result.findingUpdates[0].status = 'unresolved';
      return result;
    };
    await f.run();
    const confirmed = mode === 'confirmed';
    assert.equal(f.r.status, confirmed ? 'done' : 'blocked', mode + ' ' + f.r.reason);
    assert.equal(f.r.findings![0].status, confirmed ? 'addressed' : 'unresolved', mode);
    assert.deepEqual([f.r.rounds, f.r.fixIterations], [1, 1]);
    assert.equal(f.calls.filter(c => c === 'evidence').length, Number(confirmed || mode === 'insufficient'), mode);
  }
});

test('final fixes fail closed on missing, conflicting, unresolved or untested evidence', async t => {
  for (const mode of ['missing', 'duplicate', 'unresolved', 'unrelated', 'skipped', 'failed', 'blocked', 'precheck']) {
    const f = fixture(t, () => verdict([finding('a', 'Access control', { category: 'security' })]),
      n => mode === 'precheck' && n === 2 ? failing() : []);
    configure(f.r, { preset: 'lightweight', 'max-fixes': '1' });
    const implement = f.a.implement;
    f.a.implement = async () => {
      await implement();
      if (!f.r.summary) return;
      const updates = f.r.summary.findingUpdates!;
      if (mode === 'missing') updates.length = 0;
      if (mode === 'duplicate') updates.push(updates[0]);
      if (mode === 'unresolved') updates[0].status = 'unresolved';
      if (mode === 'unrelated') updates[0].checks = ['Backend permissions'];
    };
    if (mode === 'failed') f.a.checks = async () => failing('Unit tests');
    if (mode === 'skipped' || mode === 'blocked')
      f.a.checks = async () => [{ name: 'Unit tests', status: mode, exit: null, output: 'No changed files of this type.' }];
    await f.run();
    assert.equal(f.r.status, 'blocked', mode);
    assert.equal(f.r.findings![0].status, 'unresolved', mode);
    assert.equal(f.r.verified, undefined);
    assert.equal(f.r.rounds, 1);
    assert.ok(!f.calls.includes('publish'));
  }
});

test('optional browser and optional command references are skipped without generating manual work', async t => {
  const f = fixture(t, () => ({ ...verdict([finding('a', 'Price')]), acceptanceCriteria: [
    { id: 'price', outcome: 'Correct total', gap: null, verification: [
      { kind: 'check', name: 'Unit tests', assertion: 'Total is correct' },
      { kind: 'check', name: 'Optional smoke', assertion: 'Smoke test total' },
      { kind: 'browser', name: 'price-preview', assertion: 'Rendered total' },
    ] },
  ] }));
  f.r.p = { ...p, checks: [...p.checks, { name: 'Optional smoke', kind: 'optional', argv: ['smoke'] }] };
  configure(f.r, { preset: 'lightweight', 'no-optional-validation': true });
  await f.run();
  assert.equal(f.r.status, 'done', f.r.reason);
  const summary = show(f.r, f.db);
  assert.deepEqual(summary.manualChecklist, []);
  assert.ok(summary.skippedStages.includes('Optional smoke'));
  assert.ok(summary.skippedStages.includes('browser QA'));
  assert.equal(summary.acceptanceVerification?.criteria[0].status, 'unverified');
});

test('final fix respects manual approval and genuine acceptance gaps', async t => {
  for (const gap of [null, 'No assertion covers cross-vendor access.']) {
    const f = fixture(t, () => ({ ...verdict([finding('a', 'Access')]), acceptanceCriteria: [
      { id: 'access', outcome: 'Private data stays private', gap, verification: [
        { kind: 'check', name: 'Unit tests', assertion: 'Checks access' },
      ] },
    ] }));
    f.r.p = { ...p, manualQA: true };
    f.a.collectFixEvidence = async () => ({ findingUpdates: [], coverage: [] });
    configure(f.r, { preset: 'lightweight' });
    await f.run();
    assert.equal(f.r.status, gap ? 'blocked' : 'awaiting_manual_qa', f.r.reason);
    assert.equal(f.calls.includes('publish'), !gap);
    assert.equal(f.r.rounds, 1);
  }
});

test('a validation retry on the same fix recovers without another agent turn', async t => {
  const f = fixture(t, () => verdict([finding('a', 'Bad price')]));
  configure(f.r, { preset: 'lightweight', 'max-fixes': '1' });
  const checks = f.a.checks;
  f.a.checks = async () => failing('Unit tests');
  await f.run();
  assert.equal(f.r.findings![0].status, 'unresolved');
  Object.assign(f.r, f.db.load(f.r.key), { status: 'ready' });
  f.db.save(f.r, 'manual_retry', { previous: 'checks' });
  f.a.checks = checks;
  await f.run();
  assert.equal(f.r.status, 'done', f.r.reason);
  assert.equal(f.r.findings![0].status, 'addressed');
  assert.equal(f.r.turns, 3);
});

test('a failed CI run after a validated fix reports CI instead of a review budget stop', async t => {
  const f = fixture(t, () => verdict([finding('a', 'Bad price')]));
  configure(f.r, { preset: 'lightweight' });
  f.a.ci = async () => 'Tax calculation failed';
  await f.run();
  assert.equal(f.r.status, 'blocked');
  assert.match(f.r.reason, /CI failed.*Tax calculation/);
  assert.equal(f.r.limitStop, undefined);
  assert.equal(f.r.turns, 3);
  assert.ok(!f.calls.includes('handoff'));
});

test('a blocked implementation can authorize exactly one extra fix on the existing branch', async t => {
  const f = fixture(t, round => round === 1 ? verdict([finding('a', 'bug')])
    : verdict([], [{ id: 'F1', status: 'resolved', evidence: 'verified guard' }]));
  configure(f.r, { preset: 'lightweight', 'max-reviews': '2', 'max-fixes': '0' });
  await f.run();
  assert.deepEqual(recoveryOption(f.r), { action: 'extend-fixes', limit: 0 });
  assert.throws(() => recoverFixes(f.r, 2));
  const { branch, pr } = f.r;
  recoverFixes(f.r, 1);
  assert.throws(() => recoverFixes(f.r, 1));
  f.r.status = 'ready';
  await f.run();
  assert.equal(f.r.status, 'done', f.r.reason);
  assert.deepEqual([f.r.branch, f.r.pr, f.r.fixIterations, f.r.rounds], [branch, pr, 1, 2]);
});

test('a browser-disabled final fix hands remaining observations to manual QA on the same draft', async t => {
  const f = fixture(t, () => verdict());
  configure(f.r, { preset: 'lightweight' });
  const r = f.r;
  Object.assign(r, {
    status: 'blocked', stage: 'checks', base: 'base', head: 'fix', publishedHead: 'fix',
    finalFixHead: 'fix', checksHead: 'fix', rounds: 1, coverageRepair: true,
    pr: 'https://example.invalid/pr/1', finalChecks: ['Unit tests'],
    checks: [{ name: 'Unit tests', exit: 0, output: 'Passed' }],
    fixCoverage: { head: 'fix', criteria: [], unverified: [{ id: 'layout', reason: 'Rendered placement needs review.' }] },
    review: { ...verdict(), acceptanceCriteria: [{
      id: 'layout', outcome: 'The description appears below the actions.',
      verification: [{ kind: 'check', name: 'Unit tests', assertion: 'DOM order puts actions first.' }],
      gap: 'Check visual placement.',
    }] },
  });
  assert.deepEqual(manualCoverageCriteria(r), ['layout']);
  r.checks![0].exit = 1;
  assert.deepEqual(manualCoverageCriteria(r), []);
  r.checks![0].exit = 0;
  assert.throws(() => deferVerification(r, f.db, 'older'));

  deferVerification(r, f.db, 'fix');
  assert.equal(r.approval, undefined);
  assert.equal(readyToPublish(r), false);
  const [item] = humanChecklist(r);
  assert.ok(item && typeof item !== 'string');
  assert.match(item.action, /description appears below/);
  r.status = 'ready';
  f.db.save(r, 'manual_retry', { previous: 'checks' });
  await f.run();
  assert.equal(r.status, 'awaiting_manual_qa', r.reason);
  assert.equal(r.head, 'fix');
  assert.equal(r.manualApproval, undefined);
  assert.equal(r.verified, undefined);
  assert.deepEqual(f.calls, ['checks', 'publish', 'handoff']);
});

test('revalidate missing evidence at the same revision without edits or a new review', async t => {
  for (const mode of ['passed', 'failed', 'missing', 'wrong check']) {
    const f = fixture(t, () => ({ ...verdict([finding('a', 'access bug')]), acceptanceCriteria: [
      { id: 'access', outcome: 'Private data stays private', verification: [], gap: 'Missing guard test' },
    ] }));
    configure(f.r, { preset: 'lightweight', 'max-fixes': '1' });
    const implement = f.a.implement;
    f.a.implement = async () => { await implement(); if (f.r.summary) delete f.r.summary.findingUpdates; };
    await f.run();
    const { head, turns, pr } = f.r;
    assert.deepEqual(recoveryOption(f.r), { action: 'revalidate-fixes', head });
    assert.throws(() => recoverFixes(f.r, undefined, 'stale'));
    recoverFixes(f.r, undefined, head);
    f.r.status = 'ready';
    f.db.save(f.r, 'manual_retry', { previous: 'checks' });
    if (mode === 'failed') f.a.checks = async () => failing('Unit tests');
    if (mode === 'missing') f.a.collectFixEvidence = async () => ({ findingUpdates: [], coverage: [] });
    if (mode === 'wrong check') {
      const collect = f.a.collectFixEvidence;
      f.a.collectFixEvidence = async () => { const result = await collect(); result.coverage[0].checks[0].name = 'Unrun'; return result; };
    }
    await f.run();
    assert.deepEqual([f.r.head, f.r.pr, f.r.rounds, f.r.fixIterations], [head, pr, 1, 1]);
    assert.equal(f.r.turns, turns + Number(mode !== 'failed'));
    assert.equal(f.r.status, mode === 'passed' ? 'done' : 'blocked', f.r.reason);
    if (mode === 'passed') {
      assert.equal(f.r.findings![0].status, 'addressed');
      assert.equal(f.r.review!.acceptanceCriteria![0].gap, 'Missing guard test');
      assert.equal(f.calls.filter(c => c === 'checks').length, 2);
    }
    if (mode === 'failed') {
      assert.equal(recoveryOption(f.r)?.action, 'extend-fixes');
      f.r.limits.findingAttempts = 1;
      assert.equal(recoveryOption(f.r)?.attempts, 1);
      assert.throws(() => recoverFixes(f.r, 2), /findingAttempts=2/);
      assert.equal(f.r.execution?.fixes, 1);
      f.r.limits.findingAttempts = 2;
      recoverFixes(f.r, 2);
      assert.equal(f.r.stage, 'implement');
      assert.match(f.r.feedback!, /Unit tests/);
    }
  }
});

test('lightweight carries pre-review and final test repairs through to handoff in one review', async t => {
  const f = fixture(t, () => verdict([finding('a', 'bug')]), n =>
    n === 1 || n === 3 ? failing('Unit tests') : [{ name: 'Unit tests', exit: 0, output: 'ok' }]);
  configure(f.r, { preset: 'lightweight' });
  const checks = f.a.checks;
  let calls = 0;
  f.a.checks = async () => ++calls === 1 ? failing('Unit tests') : checks();
  await f.run();
  assert.equal(f.r.status, 'done', f.r.reason);
  assert.deepEqual([f.r.rounds, f.r.fixIterations, f.r.findings![0].attempts], [1, 4, 1]);
  assert.equal(f.r.findings![0].fixHead, f.r.head);
  assert.equal(f.r.findings![0].status, 'addressed');
  assert.equal(f.r.approval, undefined);
});

test('a failed browser check after clean review needs a passing rerun on the fixed commit', async t => {
  for (const rerun of [true, false]) {
    const f = fixture(t, () => verdict());
    configure(f.r, { preset: 'lightweight', 'browser-qa': true });
    f.a.checks = async () => {
      reserveBrowser(f.r);
      return f.r.browserIterations === 1 ? failing('Browser QA') :
        [{ name: rerun ? 'Browser QA' : 'Unit tests', exit: 0, output: 'ok' }];
    };
    await f.run();
    assert.equal(f.r.status, rerun ? 'done' : 'blocked', f.r.reason);
    assert.equal(f.r.rounds, 1);
    assert.equal(f.r.browserIterations, 2);
    assert.equal(f.r.fixIterations, 1);
    assert.equal(readyToPublish(f.r), rerun);
  }
});

test('final evidence is collected once after passing checks, preserving all required references', async t => {
  for (const name of ['Unit tests', 'Unavailable']) {
    const f = fixture(t, () => ({ ...verdict([finding('a', 'bug')]), acceptanceCriteria: [
      { id: 'access', outcome: 'Private', verification: [{ kind: 'check', name, assertion: 'Original requirement' }], gap: 'Additional test required' },
    ] }));
    configure(f.r, { preset: 'lightweight' });
    await f.run();
    assert.equal(f.r.status, name === 'Unit tests' ? 'done' : 'blocked', f.r.reason);
    assert.deepEqual(f.calls.filter(c => ['evidence', 'review'].includes(c)), ['review', 'evidence']);
    assert.equal(f.r.fixIterations, 1);
  }
});

test('persistent final validation failure stops at the first applicable cap', async t => {
  for (const cap of [1, 2, 5]) {
    const f = fixture(t, () => verdict([finding('a', 'bug')]));
    configure(f.r, { preset: 'lightweight', 'max-fixes': String(cap) });
    f.a.checks = async () => failing('Unit tests');
    await f.run();
    assert.equal(f.r.status, 'blocked');
    assert.equal(f.r.fixIterations, Math.min(cap, 1 + f.r.limits.checkFixes));
    assert.equal(f.r.rounds, 1);
    assert.ok(!f.calls.includes('publish'));
  }
});

test('an explicit continuation handles exhausted fixes and remaining coverage on the existing draft', async t => {
  for (const gaps of [true, false]) {
    const f = fixture(t, () => ({ ...verdict([finding('a', 'bug')]), acceptanceCriteria: gaps ? [
      { id: 'access', outcome: 'Private data stays private', verification: [], gap: 'Missing assertion' },
    ] : [] }));
    configure(f.r, { preset: 'lightweight', 'max-fixes': gaps ? '1' : '0',
      'max-browser-iterations': '1', 'browser-qa': !gaps });
    const collect = f.a.collectFixEvidence;
    f.a.collectFixEvidence = async () => ({ findingUpdates: [], coverage: [] });
    await f.run();
    const { branch, pr, rounds, fixIterations = 0 } = f.r;
    assert.equal(f.r.status, 'blocked');
    assert.equal(continuationPlan(f.r)?.remaining, 4);
    assert.equal(f.r.execution?.fixes, fixIterations);
    const plan = continueToHandoff(f.r);
    assert.equal(plan.fixes, fixIterations + 4);
    assert.equal(plan.browserIterations, gaps ? 1 : 3);
    assert.equal(f.r.execution?.browserQA, !gaps);
    assert.throws(() => continueToHandoff(f.r));
    f.a.collectFixEvidence = collect;
    f.r.status = 'ready';
    f.db.save(f.r, 'manual_retry', { previous: gaps ? 'checks' : 'implement' });
    await f.run();
    assert.equal(f.r.status, 'done', f.r.reason);
    assert.deepEqual([f.r.branch, f.r.pr, f.r.rounds], [branch, pr, rounds]);
    assert.equal(f.r.fixIterations, fixIterations + 1);
  }
});

test('current evidence reports outstanding proof and never clears conflicting coverage', async t => {
  const f = fixture(t, () => ({ ...verdict([finding('a', 'bug')]), acceptanceCriteria: [
    { id: 'access', outcome: 'Private', verification: [], gap: 'Old untested revision' },
  ] }));
  configure(f.r, { preset: 'lightweight', 'max-fixes': '1' });
  const collect = f.a.collectFixEvidence;
  f.a.collectFixEvidence = async () => ({ ...await collect(), unverified: [{ id: 'access', reason: 'Missing assertion' }] });
  await f.run();
  assert.equal(f.r.status, 'blocked');
  assert.match(f.r.reason, /Missing assertion/);
  assert.equal(f.r.review?.acceptanceCriteria?.[0].gap, 'Old untested revision');
});

test('directed fixture repair after the final review keeps the remaining budgets and must rerun QA', async t => {
  const f = fixture(t, () => verdict([finding('a', 'bug')]));
  configure(f.r, { preset: 'lightweight', 'browser-qa': true });
  f.r.session = 'saved';
  f.a.checks = async () => {
    reserveBrowser(f.r);
    return [{ name: 'Unit tests', exit: 0, output: 'ok' }, f.r.browserIterations === 1
      ? { name: 'Browser QA', exit: null, status: 'blocked', output: 'Fixture blocked' }
      : { name: 'Browser QA', exit: 0, output: 'ok' }];
  };
  await f.run();
  assert.equal(f.r.status, 'blocked');
  const { recordResponse } = await import('../src/human.ts');
  recordResponse(f.r, f.db, 'Fix fixture output', true);
  f.r.status = 'ready';
  await f.run();
  assert.equal(f.r.status, 'done', f.r.reason);
  assert.deepEqual([f.r.rounds, f.r.fixIterations, f.r.browserIterations, f.r.findings![0].attempts], [1, 2, 2, 1]);
});

test('a reporting requirement uses current observations and a continuation keeps any remaining allowance', async t => {
  const f = fixture(t, () => ({ ...verdict([finding('a', 'bug')]), acceptanceCriteria: [
    { id: 'access', outcome: 'Report observed behavior', verification: [], gap: 'Missing proof' },
  ] }));
  configure(f.r, { preset: 'lightweight', 'max-fixes': '3', 'max-browser-iterations': '1' });
  const collect = f.a.collectFixEvidence;
  f.a.collectFixEvidence = async () => ({ findingUpdates: [], coverage: [], unverified: [{ id: 'access', reason: 'Missing undo assertion' }] });
  await f.run();
  assert.equal(f.r.fixIterations, 2);
  assert.equal(continuationPlan(f.r)?.remaining, 1);
  continueToHandoff(f.r);
  assert.equal(f.r.execution?.fixes, 3);
  assert.match(f.r.feedback!, /Missing undo assertion/);
  f.a.collectFixEvidence = async () => {
    const data = await collect();
    data.coverage[0].report = 'Observed a denied request. Original cause unknown.';
    return data;
  };
  f.r.status = 'ready';
  f.db.save(f.r, 'manual_retry', {previous:'checks'});
  await f.run();
  assert.equal(f.r.status, 'done', f.r.reason);
  assert.match(body(f.r), /Original cause unknown/);
  assert.doesNotMatch(body({...f.r, head:'stale'}), /Original cause unknown/);
});

test('validation alone cannot clear an authorization blocker or pass the saved handoff gate', async t => {
  for (const mode of ['whitespace', 'validation', 'optional', 'empty Jest', 'browser label', 'tests and whitespace']) {
    const f = fixture(t, () => verdict([finding('policy.rb', 'Unauthorized read', { category: 'security' })]));
    f.r.p = { ...p, checks: [...p.checks,
      { name: 'Formatting', argv: ['git', 'diff', '--check', '{base}', '{head}'] },
      { name: 'Lint', kind: 'validation', argv: ['lint'] },
      { name: 'Optional', kind: 'optional', argv: ['audit'] },
      { name: 'Related', argv: ['yarn', 'test', '--passWithNoTests'] },
    ] };
    configure(f.r, { preset: 'lightweight' });
    const implement = f.a.implement;
    f.a.implement = async () => {
      await implement();
      const update = f.r.summary?.findingUpdates?.[0];
      if (update) update.checks = mode === 'tests and whitespace' ? ['Formatting', 'Related'] :
        [mode === 'validation' ? 'Lint' : mode === 'optional' ? 'Optional' :
          mode === 'empty Jest' ? 'Related' : mode === 'browser label' ? 'Browser QA' : 'Formatting'];
    };
    f.a.checks = async () => ['Formatting', 'Lint', 'Optional', 'Browser QA', 'Unit tests', 'Related'].map(name => ({
      name, exit: 0, output: name !== 'Related' ? 'ok' : mode === 'empty Jest' ? 'No tests found' : '\x1b[1mTests:  \x1b[32m12 passed, 12 total',
    }));
    await f.run();
    const valid = mode === 'tests and whitespace';
    assert.equal(f.r.status, valid ? 'done' : 'blocked', mode);
    assert.equal(f.calls.includes('publish'), valid, mode);
    assert.equal(f.r.findings![0].status, valid ? 'addressed' : 'unresolved', mode);
    if (valid) {
      f.r.findings![0].checks = ['Formatting'];
      assert.equal(readyToPublish(f.r), false);
    }
  }
});
