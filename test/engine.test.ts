import { verificationId } from '../src/decisions.ts';
import { acceptanceBlocker, acceptanceVerification, checksComplete, coverageFinding, deferrableCriteria, deferVerification } from '../src/acceptance.ts';
import { reconcile as reconcileFindings } from '../src/findings.ts';
import { body } from '../src/pr-description.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  configSchema,
  example,
  resolveModels,
  selectProject,
  validateModels,
} from '../src/config.ts';
import { Store, newRun } from '../src/state.ts';
import { execute } from '../src/engine.ts';
import { Human } from '../src/contract.ts';
import type { Review } from '../src/contract.ts';
import { awaitInput, decisionContext, recordResponse } from '../src/human.ts';
import { browserApplies, qaPrompt } from '../src/actions.ts';
const root = () => mkdtempSync(join(tmpdir(), 'devloop-test-'));
const cfg = configSchema.parse(example),
  p = cfg.projects.demo,
  models = resolveModels(cfg, p, {});
const ok: Review = { summary: 'No blockers', findings: [], humanQA: [] };
const block: Review = {
  ...ok,
  findings: [
    {
      kind: 'blocking',
      severity: 'high',
      file: 'a.ts',
      line: 2,
      explanation: 'API fails',
      remediation: 'Handle missing records',
    },
  ],
};
const distinctBlocker = (n: number): Review => ({
  ...ok,
  findings: [{ ...block.findings[0], file: 'file' + n + '.ts', explanation: 'Distinct problem number ' + n }],
});
function fixture(t: any, key = 'DEMO-1') {
  const path = root(),
    db = new Store(join(path, 'demo')),
    r = newRun(path, 'demo', key, p, models, cfg.limits);
  const calls: string[] = [];
  const a = {
    async preflight() {},
    async fetch() {},
    async prepare() {
      r.base = 'base';
    },
    async setup() {},
    async checkImplementationRunner() {},
    async checkReviewRunner() {},
    async implement() {
      calls.push('impl');
    },
    async snapshot() {
      r.head = 'sha' + r.turns;
    },
    async collectFixEvidence() { throw Error('Unexpected evidence collection'); },
    async review() {
      calls.push('review');
      return ok;
    },
    async precheck() {
      return [] as { name: string; exit: number | null; output: string }[];
    },
    async checks(): Promise<NonNullable<typeof r.checks>> {
      calls.push('checks');
      return [{ name: 'test', exit: 0, output: 'ok' }];
    },
    async teardown() {},
    async ci(): Promise<string | undefined> {
      return undefined;
    },
    async handoff() {
      calls.push('handoff');
    },
    async draft() {
      return 'https://example.invalid/pr/1';
    },
    async publish() {
      calls.push('publish');
      return 'https://example.invalid/pr/1';
    },
    async refreshPR(snapshot: typeof r) {
      calls.push('refresh:' + snapshot.status + ':' + snapshot.rounds);
    },
    async recover() {
      calls.push('recover');
    },
  };
  t.after(() => {
    db.db.close();
    rmSync(path, { recursive: true, force: true });
  });
  return {
    r,
    db,
    a,
    calls,
    path,
    run: () => execute(r, a, db, new AbortController().signal),
  };
}
const refundCriterion = { id: 'refund', outcome: 'A completed refund reduces the settled balance.' };
const refundCheck = { kind: 'check' as const, name: 'Unit tests', assertion: 'The settled balance decreases by the refund amount.' };

test('review treats an unmapped acceptance criterion as an actionable test finding', async (t) => {
  const { r, a, run, calls } = fixture(t);
  r.summary = { summary: 'Changed the refund flow', decisions: [], limitations: [], acceptanceCriteria: [refundCriterion] };
  r.limits = { ...r.limits, reviews: 1 };
  a.review = async () => ({ ...ok, findings: [], acceptanceCriteria: [] });
  await run();
  assert.equal(r.status, 'blocked');
  assert.equal(r.approval, undefined);
  assert.equal(r.findings?.[0].category, 'test');
  assert.equal(r.findings?.[0].status, 'unresolved');
  assert.match(r.findings?.[0].remediation ?? '', /Missing reviewed criterion refund/);
  assert.ok(calls.includes('checks') && !calls.includes('publish'));
});

test('a passing unrelated command cannot clear a material verification gap', async (t) => {
  const { r, a, run, calls } = fixture(t);
  a.review = async () => ({ ...ok, findings: [], acceptanceCriteria: [
    { ...refundCriterion, verification: [], gap: 'The repository has no disposable provider sandbox for completed refunds.' },
  ] });
  await run();
  assert.equal(r.status, 'blocked');
  assert.equal(r.stage, 'checks');
  assert.equal(r.verified, undefined);
  assert.match(r.reason ?? '', /refund \(unverified\).*disposable provider sandbox/);
  assert.ok(!calls.includes('publish') && !calls.includes('handoff'));
});

test('verified acceptance still waits for the existing manual approval gate', async (t) => {
  const { r, a, run, calls } = fixture(t);
  r.p = { ...r.p, manualQA: true };
  a.review = async () => ({ ...ok, findings: [], acceptanceCriteria: [
    { ...refundCriterion, verification: [refundCheck], gap: null },
  ] });
  a.checks = async () => [{ name: 'Unit tests', exit: 0, output: 'Passed' }];
  await run();
  assert.equal(r.checksHead, r.head);
  assert.equal(r.verified, r.head);
  assert.equal(r.status, 'awaiting_manual_qa');
  assert.equal(r.manualApproval, undefined);
  assert.ok(calls.includes('handoff'));
});

test('a browser failure at the review limit refreshes the published draft with completed review evidence', async (t) => {
  const { r, a, run, calls } = fixture(t);
  r.limits = { ...r.limits, reviews: 1 };
  const draft = a.draft;
  a.draft = async () => {
    r.publishedHead = r.head;
    return draft();
  };
  a.checks = async () => [{ name: 'Browser QA', exit: 1, output: 'Browser assertion failed' }];
  await run();
  assert.equal(r.status, 'blocked');
  assert.match(r.reason, /Required validation failed: Browser QA/);
  assert.equal(r.limitStop, undefined);
  assert.equal(r.reviewedHead, r.head);
  assert.ok(calls.includes('refresh:blocked:1'));
});

test('blocked browser verification retries on the reviewed revision before publishing or starting CI', async (t) => {
  const { r, db, a, run, calls } = fixture(t);
  const checks: NonNullable<typeof r.checks> = [{ name: 'test', exit: 0, output: 'ok' }];
  a.checks = async () => {
    calls.push('checks');
    return [...checks, { name: 'Browser QA', exit: null, status: 'blocked', output: 'Browser fixture unavailable' }];
  };
  a.ci = async () => {
    calls.push('ci');
    return undefined;
  };
  await run();
  assert.equal(r.status, 'blocked');
  assert.equal(r.stage, 'checks');
  assert.equal(r.approval, r.head);
  assert.equal(r.verified, undefined);
  assert.match(r.reason, /Browser QA is unverified/);
  assert.ok(!calls.includes('ci') && !calls.includes('publish'));
  assert.ok(db.stageResult(r, 'checks'));

  r.status = 'ready';
  db.save(r, 'manual_retry', { previous: 'checks' });
  assert.equal(db.stageResult(r, 'checks'), undefined);
  a.checks = async () => {
    calls.push('checks');
    return [...checks, { name: 'Browser QA', exit: 0, output: 'Scenario passed' }];
  };
  await run();
  assert.equal(r.status, 'done');
  assert.equal(r.verified, r.head);
  assert.deepEqual(calls.filter((call) => ['checks', 'review', 'publish', 'ci'].includes(call)),
    ['review', 'checks', 'checks', 'publish', 'ci']);
});

test('global, project and CLI models compose independently; unsupported effort or alias fails', () => {
  const project = {
    ...p,
    models: {
      implementation: { effort: 'low' as const },
      review: { model: 'sol' },
    },
  };
  const m = resolveModels(cfg, project, {
    implementation: { model: 'astra', effort: 'high' },
  });
  assert.deepEqual(m.implementation, {
    provider: 'codex',
    model: 'gpt-6.2-astra',
    effort: 'high',
  });
  assert.deepEqual(m.review, { ...models.review, model: 'gpt-6.2-sol' });
  const catalog = Object.values(m).map((v) => ({
    model: v.model,
    supportedReasoningEfforts: [{ reasoningEffort: v.effort ?? 'medium' }],
  }));
  validateModels(m, catalog);
  assert.throws(
    () =>
      validateModels(
        m,
        catalog.filter((c) => !c.model.endsWith('astra')),
      ),
    /Unavailable/,
  );
  assert.throws(
    () =>
      validateModels({ ...m, review: { ...m.review, effort: 'max' } }, catalog),
    /Unavailable/,
  );
});
test('project resolution rejects ambiguous, mismatched and unsafe IDs; state is isolated', (t) => {
  const f = fixture(t);
  const dual = { ...cfg, projects: { first: p, second: p } };
  assert.throws(() => selectProject(dual, 'DEMO-1'));
  assert.equal(selectProject(dual, 'DEMO-1', 'second')[0], 'second');
  assert.throws(() => selectProject(dual, 'XX-1', 'second'));
  assert.throws(() => selectProject(dual, '../DEMO-1'));
  f.db.save(f.r, 'created');
  const second = new Store(join(f.path, 'second'));
  assert.equal(second.load('DEMO-1'), undefined);
  second.db.close();
  const unlock = f.db.lock();
  assert.throws(() => f.db.lock());
  unlock();
  f.db.lock()();
});
test('optional feedback does not trigger fixes and completed runs are idempotent', async (t) => {
  const f = fixture(t);
  f.a.review = async () => ({
    ...block,
    findings: block.findings.map((x) => ({ ...x, kind: 'optional' })),
  });
  await f.run();
  await f.run();
  assert.equal(f.r.status, 'done');
  assert.equal(f.r.rounds, 1);
  assert.equal(f.r.verified, f.r.head);
  assert.equal(f.calls.filter((x) => x === 'publish').length, 1);
});
test('test failures invalidate review and require a fresh review of the fixed revision', async (t) => {
  const f = fixture(t);
  let checks = 0;
  f.a.checks = async () => [
    { name: 'test', exit: checks++ === 0 ? 1 : 0, output: 'assertion' },
  ];
  f.a.implement = async () => {
    assert.equal(f.r.approval, undefined);
  };
  await f.run();
  assert.equal(f.r.rounds, 2);
  assert.equal(f.r.status, 'done');
  const events = f.db
    .logs(f.r.key)
    .map((e) => JSON.parse(String(e.payload)))
    .filter((e) => e.event === 'review');
  assert.notEqual(events[0].head, events[1].head);
});
test('a recorded browser failure on resume reaches implementation before checks rerun', async (t) => {
  const f = fixture(t);
  Object.assign(f.r, { stage: 'checks', inflight: true, base: 'base', head: 'old', approval: 'old' });
  f.db.save(f.r, 'checks', {
    base: 'base', head: 'old', results: [{ name: 'Browser QA', exit: 1, output: 'Expected Invoice 42' }],
  });
  const resumed = f.db.load(f.r.key)!;
  f.a.implement = async () => {
    assert.match(resumed.feedback!, /Invoice 42/);
    assert.equal(resumed.approval, undefined);
    f.calls.push('fix');
  };
  f.a.snapshot = async () => { resumed.head = 'fixed'; };
  await execute(resumed, f.a, f.db, new AbortController().signal);
  assert.deepEqual(f.calls, ['recover', 'fix', 'review', 'checks', 'publish', 'handoff']);
  assert.equal(resumed.verified, 'fixed');
});
test('a fix without a new snapshot parks once with the findings intact', async (t) => {
  const f = fixture(t);
  f.a.snapshot = async () => { f.r.head ??= 'unchanged'; };
  f.a.checks = async () => [{ name: 'Browser QA', exit: 1, output: 'Wrong invoice' }];
  await f.run();
  assert.equal(f.r.status, 'awaiting_human_input');
  assert.equal(f.r.stage, 'implement');
  assert.deepEqual(f.calls, ['impl', 'review', 'impl']);
  const saved = f.db.load(f.r.key)!;
  assert.match(saved.pendingInput!.context, /Wrong invoice/);
  assert.equal(saved.approval, undefined);
  assert.equal(saved.rounds, 1);
});
test('a saved implementation result resumes at snapshot without another launch', async (t) => {
  const f = fixture(t);
  Object.assign(f.r, { stage: 'implement', inflight: true, turns: 1, base: 'base', head: 'base' });
  f.db.save(f.r, 'implementation_result', { base: 'base', head: 'base', decisionCount: 0 });
  await f.run();
  assert.deepEqual(f.calls, ['recover', 'review', 'checks', 'publish', 'handoff']);
  assert.equal(f.r.turns, 2);
});
test('a verdict from a prior visit to review cannot approve the current visit', async (t) => {
  const f = fixture(t);
  Object.assign(f.r, { stage: 'review', inflight: true, base: 'base', head: 'same' });
  f.db.save(f.r, 'review', { base: 'base', head: 'same', result: ok });
  f.db.save(f.r, 'completed_stage', { previous: 'snapshot', head: 'same' });
  await f.run();
  assert.deepEqual(f.calls, ['recover', 'review', 'checks', 'publish', 'handoff']);
});
test('a fix review keeps prior required browser scenarios when the decisions are unchanged', async (t) => {
  const f = fixture(t);
  const filters = { id: 'filter', steps: 'Select Paid', expected: 'Only paid invoices appear' };
  const paging = { id: 'page', steps: 'Choose page 2', expected: 'Rows 21 through 40 appear' };
  f.a.review = async () => f.r.rounds === 1
    ? { ...block, browserScenarios: [filters, paging] }
    : { ...ok, browserScenarios: [filters], resolved: [{ id: 'F1', status: 'resolved' as const, evidence: 'fixed' }] };
  await f.run();
  assert.equal(f.r.status, 'done');
  assert.deepEqual(f.r.review?.browserScenarios, [filters, paging]);
});
test('three rounds permit three fixes and missing final evidence blocks publication', async (t) => {
  const f = fixture(t);
  const drafts: string[] = [];
  f.a.draft = async () => {
    drafts.push(f.r.head!);
    return 'https://example.invalid/pr/1';
  };
  f.a.review = async () => {
    assert.equal(drafts.at(-1), f.r.head);
    return { ...distinctBlocker(f.r.rounds), resolved: f.r.rounds > 1 ? [{ id: 'F' + (f.r.rounds - 1), status: 'resolved' as const, evidence: 'fixed' }] : [] };
  };
  await f.run();
  assert.equal(f.r.status, 'blocked');
  assert.match(f.r.reason, /Missing fix evidence.*F3/);
  assert.equal(f.r.limitStop, undefined);
  assert.equal(f.r.rounds, 3);
  assert.equal(f.r.turns, 7);
  assert.equal(f.r.pr, 'https://example.invalid/pr/1');
  assert.equal(new Set(drafts).size, 4);
  assert.ok(!f.calls.includes('publish'));
  assert.ok(!f.calls.includes('handoff'));
});
test('infrastructure retries are bounded and never become implementation feedback', async (t) => {
  const f = fixture(t);
  f.r.limits = { ...f.r.limits, infraRetries: 1 };
  f.a.checks = async () => {
    throw Error('runner offline');
  };
  await f.run();
  assert.equal(f.r.retries, 1);
  assert.equal(f.r.status, 'blocked');
  assert.equal(f.r.rounds, 1);
  assert.match(f.r.reason, /Infrastructure/);
});
test('interrupted stage resumes from SQLite and keeps implementation session', async (t) => {
  const f = fixture(t);
  const ctrl = new AbortController();
  f.r.session = 'thread-A';
  f.a.review = async () => {
    ctrl.abort();
    throw Error('interrupted');
  };
  await execute(f.r, f.a, f.db, ctrl.signal);
  assert.equal(f.r.status, 'paused');
  const saved = f.db.load(f.r.key)!;
  f.a.review = async () => ok;
  await execute(saved, f.a, f.db, new AbortController().signal);
  assert.equal(saved.session, 'thread-A');
  assert.equal(saved.status, 'done');
  assert.equal(saved.rounds, 1);
  assert.ok(f.calls.includes('recover'));
  assert.equal(f.calls.filter((x) => x === 'impl').length, 1);
});
test('stage cannot publish stale evidence', async (t) => {
  const f = fixture(t);
  Object.assign(f.r, {
    stage: 'publish',
    head: 'b',
    verified: 'a',
    approval: 'a',
  });
  await f.run();
  assert.equal(f.r.status, 'blocked');
  assert.equal(f.r.pr, undefined);
});
test('budget, explicit human decisions and cancellation stop further work', async (t) => {
  for (const kind of ['tokens', 'time', 'human', 'cancel']) {
    const f = fixture(t);
    if (kind === 'tokens')
      f.db.db
        .prepare('INSERT INTO responses VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(
          f.r.id,
          's',
          'a',
          't',
          'implement',
          'm',
          1,
          f.r.limits.tokens,
          f.r.limits.tokens,
          0,
        );
    if (kind === 'time') f.r.activeMs = f.r.limits.minutes * 60000;
    if (kind === 'human')
      f.a.fetch = async () => {
        throw new Human('wrong tenant');
      };
    if (kind === 'cancel') {
      f.db.save(f.r, 'created');
      f.db.cancel(f.r.key);
    }
    await f.run();
    assert.equal(
      f.r.status,
      kind === 'cancel' ? 'cancelled' : kind === 'human' ? 'blocked' : 'paused',
    );
    assert.equal(f.r.turns, 0);
    assert.equal(f.r.pr, undefined);
  }
});
test('explicit ticket browser requirement or configured file paths trigger draft handoff', (t) => {
  const { r } = fixture(t);
  r.ticket = {
    identifier: 'DEMO-1',
    title: 'Index',
    description: 'Requires end-to-end browser QA',
    url: 'url',
    comments: [],
    labels: [],
    links: [],
  };
  assert.equal(browserApplies(r, []), true);
  r.ticket.description = 'Screenshots required on the PR';
  assert.equal(browserApplies(r, []), false);
  r.ticket.description = 'Change';
  assert.equal(browserApplies(r, ['app/javascript/x.ts']), true);
  assert.equal(browserApplies(r, ['lib/x.rb']), false);
});

test('an unusable shell blocks before reserving or invoking an implementation turn', async (t) => {
  const { r, db, a, calls } = fixture(t);
  r.stage = 'implement';
  r.limits = { ...r.limits, infraRetries: 3 };
  a.checkImplementationRunner = async () => {
    throw Error('Implementation shell check: worktree write denied');
  };
  await execute(r, a, db, new AbortController().signal);
  assert.equal(r.failureKind, 'infrastructure');
  assert.equal(r.retries, 0);
  assert.equal(r.status, 'blocked');
  assert.equal(r.turns, 0);
  assert.equal(r.tokens, 0);
  assert.equal(calls.includes('impl'), false);
});

test('time budget reports warning and metric and excludes time paused between activations', async (t) => {
  const f = fixture(t);
  f.r.limits.minutes = 1;
  f.r.activeMs = 50000;
  const ctrl = new AbortController();
  f.a.fetch = async () => {
    ctrl.abort();
    throw Error('paused');
  };
  await execute(f.r, f.a, f.db, ctrl.signal);
  assert.equal(f.r.status, 'paused');
  assert.ok(f.r.activeMs < 60000 && f.r.activeMs >= 50000);
  assert.ok(f.r.warnings?.minutes);
  f.r.deadline = 1; // old deadline expired during human review
  f.a.fetch = async () => {};
  await f.run();
  assert.equal(f.r.status, 'done');
  assert.ok(f.r.activeMs < 60000);
});

test('legacy review reservations retain all usage but retry the second logical review on the fixed head', async (t) => {
  const f = fixture(t);
  Object.assign(f.r, {
    stage: 'review',
    status: 'paused',
    inflight: true,
    rounds: 3,
    turns: 7,
    base: 'base',
    head: 'fixed',
    session: 'impl',
    activeMs: 100,
    tokens: 0,
  });
  f.db.save(f.r, 'review', {
    base: 'base',
    head: 'first',
    round: 1,
    result: block,
  });
  await f.run();
  assert.equal(f.r.status, 'done', f.r.reason);
  assert.equal(f.r.turns, 8);
  assert.equal(f.r.rounds, 2);
  assert.equal(f.r.approval, 'fixed');
  assert.deepEqual(f.calls.slice(0, 3), ['recover', 'review', 'checks']);
  assert.ok(!f.calls.includes('impl'));
});
test('a saved external dependency verdict cannot start fixes or approve the revision', async (t) => {
  const f = fixture(t);
  Object.assign(f.r, {
    stage: 'review',
    base: 'base',
    head: 'fixed',
    rounds: 2,
  });
  const dependency = {
    ...block,
    findings: block.findings.map((x) => ({
      ...x,
      kind: 'dependency' as const,
      explanation: 'DEMO-2 owns payments',
    })),
  };
  f.db.save(f.r, 'review', { base: 'base', head: 'fixed', result: dependency });
  await f.run();
  assert.deepEqual(f.calls, []);
  assert.equal(f.r.status, 'awaiting_human_input');
  assert.match(f.r.pendingInput!.example, /DEMO-2/);
  assert.match(f.r.pendingInput!.recommendation, /continue independent checks/);
  assert.equal(f.r.approval, undefined);
});

const question = {
  kind: 'product_decision' as const,
  question: 'Which installment must be overdue?',
  example:
    'A September deposit is overdue; a second installment is due in October. Should the October filter include this invoice?',
  recommendation:
    'Use the exhibit’s opening date so results match the selected range.',
  context: 'The date window may contain a different installment.',
  reason: 'Both interpretations change the search results.',
};
test('a question parks implementation and an answer resumes its existing session before first snapshot', async (t) => {
  const f = fixture(t);
  let n = 0;
  f.a.implement = async () => {
    n++;
    if (n === 1) f.r.session = 'original';
    else assert.equal(f.r.session, 'original');
    f.r.summary = {
      summary: 'partial',
      decisions: [],
      limitations: [],
      humanInput: n === 1 ? question : null,
    };
  };
  await f.run();
  assert.equal(n, 1);
  assert.equal(f.r.status, 'awaiting_human_input');
  assert.equal(f.r.head, undefined);
  await f.run();
  assert.equal(n, 1);
  recordResponse(f.r, f.db, 'Use the same installment.');
  assert.equal(
    f.db.load(f.r.key)!.decisions![0].question!.question,
    question.question,
  );
  await f.run();
  assert.equal(n, 2);
  assert.equal(f.r.status, 'done');
  assert.equal(f.r.rounds, 1);
});
test('unanswered reviewer clarification is neither a verdict nor an approval; no implementation is replayed', async (t) => {
  const f = fixture(t);
  f.a.review = async () => ({ ...ok, humanInput: question });
  await f.run();
  assert.equal(f.r.stage, 'review');
  assert.equal(f.r.status, 'awaiting_human_input');
  assert.equal(f.db.completedReviews(f.r).length, 0);
  assert.equal(f.r.approval, undefined);
  recordResponse(f.r, f.db, 'Use the exhibit’s opening date.');
  f.a.review = async () => ok;
  await f.run();
  assert.equal(f.r.rounds, 1);
  assert.equal(f.calls.filter((c) => c === 'impl').length, 1);
  assert.equal(f.db.completedReviews(f.r)[0].decisionCount, 1);
});
test('a legacy implement pause with two verdicts resumes fixes on the saved commit and honors the real turn limit', async (t) => {
  const f = fixture(t);
  f.r.limits = { ...f.r.limits, agentTurns: 8 };
  Object.assign(f.r, {
    stage: 'implement',
    status: 'paused',
    base: 'base',
    head: 'fixed',
    rounds: 3,
    turns: 8,
    session: 'original',
    feedback: 'unresolved findings',
  });
  for (const head of ['first', 'fixed']) {
    f.r.stage = 'review';
    f.db.save(f.r, 'review', { head, base: 'base', result: block });
  }
  f.r.stage = 'implement';
  recordResponse(f.r, f.db, 'Defer the external payment actions.');
  await f.run();
  assert.equal(f.r.limitStop?.metric, 'agentTurns');
  assert.equal(f.r.rounds, 2);
  assert.equal(f.r.turns, 8);
  assert.equal(f.r.head, 'fixed');
  assert.deepEqual(f.calls, []);
  f.r.limits = { ...f.r.limits, agentTurns: 10 };
  await f.run();
  assert.equal(f.r.status, 'done', f.r.reason);
  assert.deepEqual(f.calls.slice(0, 2), ['recover', 'impl']);
  assert.equal(f.r.session, 'original');
  assert.equal(f.r.rounds, 3);
});

const verificationQuestion = {
  ...question,
  kind: 'dependency' as const,
  question: 'Should we defer the dashboard checks?',
  context: 'DEMO-2 must provide the dashboard Received link. Navigation and total reconciliation are deferred until then.',
  reason: 'The affected behavior cannot be verified until the prerequisite is available.',
};
const sameVerification = 'Dashboard navigation and total reconciliation cannot be verified until DEMO-2 provides the Received link.';
const verificationReport = {
  key: 'DEMO-2-dashboard',
  scope: 'verification' as const,
  description: sameVerification,
  checks: ['dashboard_received_navigation'],
  blocksProgress: false,
};

test('recovers a saved implementation result across restart and accepts the same deferred finding in review', async (t) => {
  const f = fixture(t);
  Object.assign(f.r, { stage: 'implement', base: 'base', head: 'base', turns: 1, session: 'original',
    summary: { summary: 'Completed independent changes', decisions: [], limitations: [],
      dependencies: [sameVerification], humanInput: null } });
  f.db.save(f.r, 'implementation_result', { base: 'base', head: 'base', decisionCount: 0 });
  awaitInput(f.r, verificationQuestion);
  recordResponse(f.r, f.db, 'Defer the dashboard checks and proceed independently.');
  awaitInput(f.r, { ...verificationQuestion, context: sameVerification });
  f.db.save(f.r, 'awaiting_human_input');
  const restarted = new Store(join(f.path, 'demo'));
  t.after(() => restarted.db.close());
  Object.assign(f.r, restarted.load(f.r.key));
  f.a.review = async () => {
    f.calls.push('review');
    assert.match(decisionContext(f.r), /Defer the dashboard checks/);
    return { ...ok, humanInput: { ...verificationQuestion, question: 'Can the link and total wait?', context: sameVerification },
      findings: [{ ...block.findings[0], kind: 'dependency', explanation: sameVerification, prerequisite: verificationReport }] };
  };
  f.a.checks = async () => {
    assert.match(qaPrompt(f.r), /defer-verification/);
    return [{ name: 'Independent checks', output: 'ok', exit: 0 }];
  };
  await execute(f.r, f.a, restarted, new AbortController().signal);
  assert.equal(f.r.status, 'done', f.r.reason);
  assert.equal(f.calls.includes('impl'), false);
  assert.equal(f.r.session, 'original');
  assert.equal(f.r.decisions?.[0].resolution, 'defer-verification');
  assert.equal(restarted.completedReviews(f.r).length, 1);
  assert.ok(restarted.logs(f.r.key).some((row) => JSON.parse(String(row.payload)).event === 'resolved_decision_reused'));
});

test('verification and out-of-scope dependencies are recorded without pausing independent work', async (t) => {
  const f = fixture(t);
  f.a.implement = async () => {
    f.r.summary = { summary: 'Transactions work complete', decisions: [], limitations: [],
      dependencies: [verificationReport, { ...verificationReport, key: 'DEMO-3', scope: 'out-of-scope', description: 'New receipt design' },
        { ...verificationReport, key: 'DEMO-4', scope: 'implementation', description: 'Optional connector available later' }] };
  };
  f.a.review = async () => ({
    ...ok, findings: [{ ...block.findings[0], kind: 'dependency', explanation: sameVerification,
      prerequisite: verificationReport }],
  });
  await f.run();
  assert.equal(f.r.status, 'done', f.r.reason);
  assert.equal(f.r.decisions, undefined);
  assert.deepEqual(f.r.dependencies?.map(({ scope }) => scope), ['verification', 'out-of-scope', 'implementation']);
  assert.ok(f.calls.includes('publish'));
});

test('paraphrasing an answered decision with a different key stops safely without another prompt or retry', async (t) => {
  const f = fixture(t);
  const topic = {
    ...question, decisionKey: 'overdue-installment', question: 'Which installment must be overdue?',
    context: 'The selected invoice date window may contain a different installment.',
  };
  f.a.review = async () => ({ ...ok, humanInput: topic });
  await f.run();
  recordResponse(f.r, f.db, 'Use the installment in the date window.');
  f.a.review = async () => ({ ...ok, humanInput: { ...topic, decisionKey: 'invoice-due-date-choice',
    question: 'Which overdue installment belongs in the invoice filter?',
    context: 'The invoice date window could contain a different installment.' } });
  await f.run();
  assert.equal(f.r.status, 'blocked');
  assert.equal(f.r.failureKind, 'orchestration');
  assert.equal(f.r.pendingInput, undefined);
  assert.equal(f.r.retries, 0);
  assert.match(f.r.reason, /already answered/);
  assert.equal(f.calls.includes('publish'), false);
});

test('concrete materially changed evidence can reopen an answered decision', async (t) => {
  const f = fixture(t);
  const topic = { ...question, decisionKey: 'overdue-installment' };
  f.a.review = async () => ({ ...ok, humanInput: topic });
  await f.run();
  recordResponse(f.r, f.db, 'Use the same installment.');
  const newEvidence = 'Imported invoices lack installment identities, and foreign adjustments can have conflicting payer IDs.';
  f.a.review = async () => ({ ...ok, humanInput: { ...topic, newEvidence } });
  await f.run();
  assert.equal(f.r.status, 'awaiting_human_input');
  assert.equal(f.r.pendingInput?.newEvidence, newEvidence);
  assert.equal(f.r.approval, undefined);
});

test('an unchanged implementation that repeats a deferred prerequisite stops at the checkpoint', async (t) => {
  const f = fixture(t);
  Object.assign(f.r, { stage: 'implement', base: 'base', head: 'snapshot-1' });
  f.a.implement = async () => {
    f.calls.push('impl');
    f.r.summary = { summary: 'Still waiting', limitations: [], decisions: [], dependencies: [verificationReport] };
  };
  f.a.snapshot = async () => {};
  await f.run();
  assert.equal(f.r.status, 'blocked');
  assert.equal(f.r.failureKind, 'orchestration');
  assert.match(f.r.reason, /produced no new revision/);
  assert.equal(f.r.pendingInput, undefined);
  assert.deepEqual(f.calls, ['impl']);
});

test('an agreed implementation prerequisite reports the work still needed instead of asking again', async (t) => {
  const f = fixture(t);
  const description = 'Rebase onto the base branch containing DEMO-2 refund schema and services.';
  const dependency = { key: 'demo-2-rebase', scope: 'implementation' as const, description, checks: [], blocksProgress: true };
  f.r.stage = 'implement';
  f.a.implement = async () => {
    f.r.summary = { summary: 'Partial implementation', decisions: [], limitations: [], dependencies: [dependency] };
  };
  await f.run();
  assert.equal(f.r.status, 'awaiting_human_input');
  recordResponse(f.r, f.db, 'Use the updated base branch.');
  await f.run();
  assert.equal(f.r.status, 'blocked');
  assert.equal(f.r.pendingInput, undefined);
  assert.match(f.r.reason, /DEMO-2 refund schema/);
  assert.match(f.r.reason, /Use the updated base branch/);
});

test('manual QA feedback can run while a second ticket keeps its own execution checkpoint', async (t) => {
  const first = fixture(t, 'DEMO-42');
  const second = fixture(t, 'DEMO-43');
  first.r.p = { ...first.r.p, manualQA: true };
  second.r.p = { ...second.r.p, manualQA: true };
  let enter!: () => void;
  let release!: () => void;
  const secondEntered = new Promise<void>((resolve) => { enter = resolve; });
  const secondRelease = new Promise<void>((resolve) => { release = resolve; });
  second.a.implement = async () => {
    enter();
    await secondRelease;
  };
  const background = second.run();
  try {
    await secondEntered;
    await first.run();
    const reviewed = first.r.head;
    assert.equal(first.r.status, 'awaiting_manual_qa');
    assert.equal(second.db.load(second.r.key)?.status, 'running');
    recordResponse(first.r, first.db, 'Display the loan date in the exhibit details.', true);
    await first.run();
    assert.equal(first.r.status, 'awaiting_manual_qa');
    assert.notEqual(first.r.head, reviewed);
    assert.equal(second.db.load(second.r.key)?.stage, 'implement');
  } finally {
    release();
    await background;
  }
  assert.equal(second.r.status, 'awaiting_manual_qa');
});

test('commits adopted from the pull request branch are reviewed and tested before CI and handoff', async (t) => {
  const f = fixture(t);
  let adopted = false;
  f.a.publish = async () => {
    f.calls.push('publish');
    if (!adopted) {
      adopted = true;
      f.r.head = 'adopted';
      f.r.approval = undefined;
      f.r.verified = undefined;
    }
    return 'https://example.invalid/pr/1';
  };
  await f.run();
  assert.deepEqual(f.calls.filter((call) => ['review', 'checks', 'publish', 'handoff'].includes(call)),
    ['review', 'checks', 'publish', 'review', 'checks', 'publish', 'handoff']);
  assert.equal(f.r.approval, 'adopted');
  assert.equal(f.r.verified, 'adopted');
});

test('a run blocked at handoff on an unreviewed head resumes through review', async (t) => {
  const f = fixture(t);
  f.r.stage = 'handoff';
  f.r.head = 'moved';
  f.r.pr = 'https://example.invalid/pr/1';
  f.r.approval = 'old';
  f.r.verified = 'old';
  await f.run();
  assert.ok(f.calls.indexOf('review') >= 0 && f.calls.indexOf('review') < f.calls.indexOf('handoff'));
});

function unavailableReview() {
  return { ...ok, findings: [], acceptanceCriteria: [
    { ...refundCriterion, verification: [{ ...refundCheck, name: 'spec/refund_spec.rb' }], gap: 'No spec runner.' },
    { id: 'provider', outcome: 'Refund completes.', verification: [], gap: 'Provider sandbox unavailable.' },
  ] };
}

test('only explicit deferral retries configured checks and requires manual QA with gaps disclosed', async t => {
  const { r, a, run, db, calls } = fixture(t);
  a.review = async () => unavailableReview();
  a.draft = async () => { r.publishedHead = r.head; return 'https://example.invalid/pr/1'; };
  await run();
  assert.equal(r.stage, 'checks');
  assert.equal(r.status, 'blocked');
  assert.ok(r.head);
  assert.equal(r.verified, undefined);
  assert.deepEqual(deferrableCriteria(r, db), ['refund', 'provider']);
  assert.throws(() => deferVerification(r, db, 'stale'), /No eligible/);
  assert.equal(r.verificationDeferral, undefined);
  deferVerification(r, db, r.head);
  r.status = 'ready';
  db.save(r, 'manual_retry', { previous: 'checks' });
  await run();
  assert.equal(r.status, 'awaiting_manual_qa', r.reason);
  assert.equal(r.manualApproval, undefined);
  assert.equal(r.verified, undefined);
  assert.ok(checksComplete(r));
  assert.equal(calls.filter(c => c === 'checks').length, 2);
  assert.equal(calls.filter(c => c === 'impl').length, 1);
  assert.deepEqual(acceptanceVerification(r)?.criteria.map(c => c.status), ['unverified', 'unverified']);
  assert.match(body(r), /Deferred to manual QA/);
  assert.match(body(r), /No spec runner/);
  r.head = 'new';
  assert.equal(checksComplete(r), false);
  assert.match(acceptanceBlocker(r) ?? '', /refund/);
});

test('legacy mapping-only blocker can be deferred without hiding review or configured check failures', async t => {
  const { r, a, run, db, calls } = fixture(t);
  r.base = 'base';
  r.head = r.publishedHead = 'draft';
  r.pr = 'https://example.invalid/pr/1';
  r.stage = 'review';
  r.review = unavailableReview();
  const generated = coverageFinding(r, [], true);
  assert.ok(generated);
  r.review.findings.push(generated);
  reconcileFindings(r, r.review, 1);
  db.save(r, 'review', { head: r.head, base: r.base, result: r.review });
  r.stage = 'implement';
  r.fixKind = 'review';
  r.status = 'blocked';
  assert.deepEqual(deferrableCriteria(r, db), ['refund', 'provider']);
  const tracked = r.findings?.[0];
  assert.ok(tracked);
  r.findings = [tracked, { ...tracked, id: 'F2', file: 'source.ts' }];
  assert.deepEqual(deferrableCriteria(r, db), []);
  r.findings = [tracked];
  deferVerification(r, db, r.head);
  assert.equal(tracked.status, 'deferred');
  a.checks = async () => [{ name: 'Unit tests', exit: null, status: 'blocked', output: 'Offline' },
    { name: 'Lint', exit: 0, output: 'ok' }];
  r.status = 'ready';
  await run();
  assert.equal(r.status, 'blocked');
  assert.equal(checksComplete(r), false);
  assert.ok(!calls.includes('publish') && !calls.includes('handoff') && !calls.includes('impl'));
  r.checks = [{ name: 'Unit tests', exit: 1, output: 'Failure' }];
  assert.equal(checksComplete(r), false);
});

test('deferral excludes browser gaps and configured checks', async t => {
  const { r, a, run, db } = fixture(t);
  a.draft = async () => { r.publishedHead = r.head; return 'https://example.invalid/pr/1'; };
  a.review = async () => ({ ...ok, findings: [], acceptanceCriteria: [
    { ...refundCriterion, verification: [refundCheck], gap: 'Missing assertion' },
    { id: 'browser', outcome: 'Browser', verification: [{ ...refundCheck, kind: 'browser', name: 'flow' }], gap: 'No browser' },
  ], browserScenarios: [{ id: 'flow', steps: 'Pay', expected: 'Paid' }] });
  await run();
  assert.equal(r.stage, 'checks');
  assert.deepEqual(deferrableCriteria(r, db), []);
});

function confirmedFixture(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  const { r, a } = f;
  r.head = r.publishedHead = r.approval = 'reviewed';
  r.stage = 'checks';
  r.rounds = 4;
  r.pr = 'https://example.invalid/pr/1';
  r.dependencies = [
    { key: 'migration', scope: 'verification', checks: [], blocksProgress: false, description: 'Migration complete.' },
    { key: 'missing-runner', scope: 'verification', checks: ['check:spec/refund_spec.rb'], blocksProgress: false,
      verificationMode: 'runner', description: 'Specs unavailable.' },
  ];
  r.decisions = r.dependencies.map(d => ({ stage: 'implement', head: r.head, at: new Date().toISOString(),
    response: 'Confirmed', verification: { id: verificationId(r, 3, d), yes: true } }));
  r.review = { ...ok, acceptanceCriteria: [
    { ...refundCriterion, verification: [refundCheck], gap: 'Unexecuted (spec/refund_spec.rb).' },
    { id: 'balance', outcome: 'Balance changes.', verification: [], gap: 'Dependency missing-runner.' },
  ] };
  a.checks = async () => [{ name: refundCheck.name, exit: 0, output: 'ok' }];
  return f;
}

test('human reports allow draft handoff after mapped checks pass without certifying the revision', async t => {
  const { r, run, calls } = confirmedFixture(t);
  await run();
  assert.equal(r.status, 'awaiting_manual_qa', r.reason);
  assert.equal(r.verified, undefined);
  assert.equal(r.manualApproval, undefined);
  assert.ok(checksComplete(r));
  assert.match(body(r), /Developer confirmed/);
  assert.ok(!calls.includes('impl'));
  r.head = 'another';
  assert.ok(acceptanceBlocker(r));
});

test('human reports never clear a blocked configured check', async t => {
  const { r, a, run, calls } = confirmedFixture(t);
  a.checks = async () => [{ name: refundCheck.name, exit: null, status: 'blocked', output: 'missing setup' }];
  await run();
  assert.equal(r.status, 'blocked');
  assert.match(r.reason, /Unit tests/);
  assert.ok(!calls.includes('publish'));
});

test('unrelated gaps, changed prerequisites and negative answers still block', async t => {
  for (const change of ['unrelated', 'changed', 'negative']) {
    const { r, run, calls } = confirmedFixture(t);
    if (change === 'unrelated') r.review!.acceptanceCriteria![0].gap = 'Other service unavailable.';
    if (change === 'changed') r.dependencies![0].description = 'Different requirement.';
    if (change === 'negative') r.decisions![0].verification!.yes = false;
    await run();
    assert.equal(r.status, 'blocked', change);
    assert.ok(!calls.includes('publish'));
  }
});
