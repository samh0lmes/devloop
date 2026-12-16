import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { configSchema, example, resolveModels } from '../src/config.ts';
import { Store, newRun } from '../src/state.ts';
import { addressReviews, queueReviews, reviewThreads, finishReviews } from '../src/reviews.ts';
import { bare, git, work } from '../src/git.ts';
import { publishDraft, requireActive } from '../src/github.ts';

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'devloop-thread-')));
  const cfg = configSchema.parse(example),
    p = cfg.projects.demo;
  const r = newRun(root, 'demo', 'DEMO-1', p, resolveModels(cfg, p, {}), cfg.limits);
  const db = new Store(join(root, 'demo'));
  const prior = process.env.PATH;
  t.after(() => {
    process.env.PATH = prior;
    db.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  r.p.manualQA = true;
  r.status = 'done';
  r.stage = 'done';
  r.pr = 'https://github.com/example-org/example-app/pull/1';
  r.head = r.publishedHead = r.manualApproval = r.approval = r.verified = 'original';
  const pull = {
    state: 'OPEN',
    headRefOid: r.head,
    isDraft: false,
    reviewThreads: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: 'thread',
          path: 'file',
          line: 1,
          isResolved: false,
          comments: { nodes: [{ id: 'comment', viewerDidAuthor: false, body: 'Please fix.' }] },
        },
      ],
    },
  };
  const log = join(root, 'log');
  writeFileSync(
    join(root, 'gh'),
    `#!/usr/bin/env node
const fs=require('node:fs'), args=process.argv.join(' '), log=${JSON.stringify(log)};
const write=name=>fs.appendFileSync(log,name+'\\n');
if(args.includes('addPullRequestReviewThreadReply')){
 write('reply');console.log(JSON.stringify({data:{addPullRequestReviewThreadReply:{comment:{id:'reply'}}}}));
} else if(args.includes('resolveReviewThread')) {write('resolve');console.log('{}');}
else if(args.includes('node(id:')) console.log(JSON.stringify({data:{node:{pullRequest:{state:'OPEN',headRefOid:'fixed'},comments:{nodes:[{id:'reply'}]}}}}));
else console.log(JSON.stringify({data:{repository:{pullRequest:${JSON.stringify({ ...pull, headRefOid: 'fixed' })}}}}));
`,
    { mode: 0o700 },
  );
  process.env.PATH = root + ':' + prior;
  const signal = AbortSignal.timeout(15000);
  function verified() {
    queueReviews(r, reviewThreads(pull));
    r.head = r.verified = r.approval = r.checksHead = r.manualApproval = 'fixed';
    r.checks = [{ name: 'lint', exit: 0, output: '' }];
    r.review = { verifiedComments: ['comment'], summary: 'verified', findings: [], humanQA: [] };
    db.save(r, 'fixture');
  }
  return { root, r, db, pull, log, signal, verified };
}

test('an unexpected clean local commit stops review processing without moving HEAD', async (t) => {
  const { r, db, signal } = fixture(t);
  await git(['init', '--bare', bare(r)], signal);
  await git(['--git-dir', bare(r), 'worktree', 'add', '--orphan', '-b', r.branch, work(r)], signal);
  await git(
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '--allow-empty',
      '-m',
      'developer',
    ],
    signal,
    work(r),
  );
  const head = await git(['rev-parse', 'HEAD'], signal, work(r));
  await assert.rejects(addressReviews(r, db, signal), /revision or files changed/);
  assert.equal(await git(['rev-parse', 'HEAD'], signal, work(r)), head);
});

test('remote drift stops intake, new comments invalidate gates and stable IDs deduplicate', (t) => {
  const { r, pull } = fixture(t);
  assert.throws(() => queueReviews(r, reviewThreads({ ...pull, headRefOid: 'other' })), /Reconcile/);
  assert.equal(r.manualApproval, 'original');
  assert.ok(queueReviews(r, reviewThreads(pull)));
  assert.equal(r.stage, 'implement');
  assert.equal(r.manualApproval, undefined);
  assert.equal(r.approval, undefined);
  assert.equal(r.verified, undefined);
  assert.equal(reviewThreads(pull, r.processedComments).threads.length, 0);
  pull.reviewThreads.nodes[0].comments.nodes[0].id = 'new';
  assert.equal(reviewThreads(pull, r.processedComments).threads.length, 1);
});

test('incomplete, failed or waived verification and stale manual QA withhold replies', async (t) => {
  const { r, db, verified, log, signal } = fixture(t);
  verified();
  for (const exit of [null, 1]) {
    r.checks = [{ name: 'tests', exit, output: '' }];
    await assert.rejects(finishReviews(r, signal, db), /complete verification/);
  }
  r.checks = [{ name: 'tests', exit: 0, output: '' }];
  r.manualApproval = 'original';
  await assert.rejects(finishReviews(r, signal, db), /complete verification/);
  r.manualApproval = r.head;
  r.browserWaived = { at: 'now' };
  await finishReviews(r, signal, db);
  assert.equal(r.pendingReviews, undefined);
  assert.equal(existsSync(log), false);
});

test('cancellation stops publication, replies and resolution after a reply', async (t) => {
  const { r, db, verified, log, signal } = fixture(t);
  verified();
  const cancelled = t.mock.method(db, 'cancelled', () => true);
  assert.throws(() => requireActive(r, signal, db), /interrupted/);
  await assert.rejects(finishReviews(r, signal, db), /interrupted/);
  assert.equal(existsSync(log), false);
  cancelled.mock.mockImplementation(() => existsSync(log));
  await assert.rejects(finishReviews(r, signal, db), /interrupted/);
  assert.equal(readFileSync(log, 'utf8'), 'reply\n');
});

test('only independently confirmed fixes on the verified revision receive a reply and resolution', async (t) => {
  const { r, db, verified, log, signal } = fixture(t);
  verified();
  await finishReviews(r, signal, db);
  assert.equal(readFileSync(log, 'utf8'), 'reply\nresolve\n');
  assert.equal(r.pendingReviews, undefined);
});

test('draft synchronization checks cancellation and the remote branch immediately before pushing', async (t) => {
  const { root, r, db, signal, log, verified } = fixture(t);
  verified();
  r.p.repoPath = root;
  await git(['init', '--bare', bare(r)], signal);
  await git(['--git-dir', bare(r), 'worktree', 'add', '--orphan', '-b', r.branch, work(r)], signal);
  await git(
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '--allow-empty',
      '-m',
      'fix',
    ],
    signal,
    work(r),
  );
  r.head = await git(['rev-parse', 'HEAD'], signal, work(r));
  const pr = {
    state: 'OPEN',
    isDraft: true,
    headRefOid: 'original',
    baseRefName: r.p.base,
    body: '<!-- devloop-run:' + r.id + ' -->',
    url: r.pr,
    number: 1,
    isCrossRepository: false,
  };
  writeFileSync(
    join(root, 'gh'),
    `#!/usr/bin/env node
console.log(process.argv.includes('user') ? ${JSON.stringify(r.p.github.account)} : JSON.stringify([${JSON.stringify(pr)}]));
`,
  );
  const ref = join(root, 'ref');
  writeFileSync(
    join(root, 'git'),
    `#!/usr/bin/env node
const fs=require('node:fs'),a=process.argv;
if (a.includes('get-url')) console.log('https://github.com/${r.p.github.repo}.git');
else if (a.includes('ls-remote')) console.log(fs.readFileSync(${JSON.stringify(ref)},'utf8')+'\\trefs/heads/${r.branch}');
else if (a.includes('push')) fs.writeFileSync(${JSON.stringify(log)},'pushed');
else if (a.includes('rev-parse')) console.log('${r.head}');
else if (a.includes('symbolic-ref')) console.log('${r.branch}');
else if (!a.includes('status') && !a.includes('check-ref-format')) process.exit(1);
`,
    { mode: 0o700 },
  );
  writeFileSync(ref, 'diverged');
  await assert.rejects(publishDraft(r, signal, db), /Remote branch changed/);
  writeFileSync(ref, 'original');
  t.mock.method(db, 'cancelled', () => true);
  await assert.rejects(publishDraft(r, signal, db), /interrupted/);
  assert.equal(existsSync(log), false);
});
