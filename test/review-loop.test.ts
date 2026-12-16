import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema, example, resolveModels } from '../src/config.ts';
import { Store, newRun, type Check } from '../src/state.ts';
import type { Run } from '../src/state.ts';
import { execute } from '../src/engine.ts';
import type { Review } from '../src/contract.ts';
import { reconcile } from '../src/findings.ts';
import { runMetrics, turnKind } from '../src/metrics.ts';
import { guidance, scopedPaths } from '../src/review-guidance.ts';
import { body } from '../src/pr-description.ts';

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
    async implement() { calls.push('impl:' + (r.fixKind ?? 'initial')); },
    async snapshot() { r.head = 'sha' + r.turns; },
    async draft() { return 'https://example.invalid/pr/1'; },
    async precheck() { calls.push('precheck'); return prechecked++, prechecks(prechecked, r); },
    async review() { calls.push('review'); return reviews(r.rounds, r); },
    async checks() { calls.push('checks'); return [{ name: 'test', exit: 0, output: 'ok' }]; },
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
  assert.equal(tracked.status, 'resolved');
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
  assert.deepEqual([first.status, regression.status, regression.firstRound], ['resolved', 'resolved', 2]);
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

test('an unresolved blocker at the review limit pauses with the blocker preserved and never completes', async (t) => {
  const f = fixture(t, (round) => verdict([finding('f' + round + '.ts', 'Distinct blocker ' + round)],
    round > 1 ? [{ id: 'F' + (round - 1), status: 'resolved', evidence: 'fixed' }] : []));
  await f.run();
  assert.equal(f.r.status, 'paused');
  assert.equal(f.r.limitStop?.metric, 'reviews');
  assert.equal(f.r.rounds, 3);
  // The last review's blocker is not remediated because no review round remains to verify it.
  assert.equal(f.calls.filter((c) => c === 'impl:review').length, 2);
  assert.deepEqual(f.r.findings!.filter(({ status }) => status === 'open').map(({ file }) => file), ['f3.ts']);
  assert.doesNotMatch(body(f.r), /Unresolved review blocker — f3\.ts/);
  assert.ok(!f.calls.includes('publish'));
});

test('a blocker that survives repeated remediation escalates to the developer', async (t) => {
  const f = fixture(t, (round) => verdict([finding('a.ts', 'Still broken', round > 1 ? { id: 'F1' } : {})]));
  await f.run();
  assert.equal(f.r.status, 'blocked');
  assert.equal(f.r.failureKind, 'implementation');
  assert.match(f.r.reason, /did not resolve F1/);
  assert.equal(f.r.findings![0].attempts, 2);
  assert.ok(!f.calls.includes('publish'));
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

test('a blocker the reviewer omits stays open and gets one focused verification retry, not remediation', async (t) => {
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
  assert.deepEqual([tracked.status, tracked.attempts, tracked.unverified], ['resolved', 1, 1]);
  assert.equal(f.r.verificationRetries, 0);
});

test('a blocker still without a disposition after the retry pauses for a human, not for more remediation', async (t) => {
  const f = fixture(t, (round) => round === 1 ? verdict([finding('a.ts', 'Drops legacy turns')]) : verdict());
  await f.run();
  assert.equal(f.r.status, 'blocked');
  assert.equal(f.r.failureKind, 'decision');
  assert.match(f.r.reason, /no disposition for F1/);
  assert.equal(f.r.findings![0].status, 'open');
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
  assert.deepEqual([r.findings![0].status, r.unverified, stats.omitted], ['open', ['F1'], 1]);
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
