import test from 'node:test';
import assert from 'node:assert/strict';
import { checkedTicket } from '../src/linear.ts';
import { example, configSchema } from '../src/config.ts';
import { review, humanQuestion } from '../src/contract.ts';
import { command } from '../src/proc.ts';

test('Linear requires successful tool calls and verifies workspace identity', () => {
  const p = configSchema.parse(example).projects.demo;
  const issue = { identifier: 'DEMO-1', title: 'Synthetic task', description: '', teamId: null,
    url: 'https://linear.app/other-workspace/issue/DEMO-1/synthetic-task',
    comments: [], labels: [], links: [], incomplete: null };
  const calls = new Map<string, unknown>([['get_issue', issue], ['list_comments', []]]);
  assert.throws(() => checkedTicket(p, 'DEMO-1', issue, new Map([['get_issue', issue]])), /issue and comments/);
  assert.throws(() => checkedTicket(p, 'DEMO-1', issue, calls), /workspace/);
  const correct = { ...issue, url: issue.url.replace('other-workspace', 'example-workspace') };
  assert.throws(() => checkedTicket(p, 'DEMO-1', correct, calls), /workspace/);
  calls.set('get_issue', { id: 'DEMO-1', url: correct.url });
  assert.equal(checkedTicket(p, 'DEMO-1', correct, calls).identifier, 'DEMO-1');
});
test('malformed or incomplete review cannot accidentally approve a revision', () => {
  assert.equal(review.safeParse({ summary: 'Looks good.' }).success, false);
  assert.equal(
    review.safeParse({
      summary: 'Audit',
      humanQA: [],
      findings: [
        { kind: 'blocking', severity: 'high', explanation: 'Check scope' },
      ],
    }).success,
    false,
  );
});
test('new questions require an example, concrete impact and recommendation', () => {
  const q = {
    kind: 'product_decision',
    question: 'Filter by which due date?',
    context: 'An invoice has two installments.',
    example:
      'The unpaid deposit was due in March; a second installment is due in April. Should it appear under April overdue?',
    reason: 'Including it would show a March debt in April results.',
    recommendation: 'Use the exhibit’s opening date.',
  };
  assert.ok(humanQuestion.safeParse(q).success);
  for (const key of ['example', 'reason', 'recommendation']) {
    assert.equal(
      humanQuestion.safeParse({ ...q, [key]: undefined }).success,
      false,
    );
    assert.equal(humanQuestion.safeParse({ ...q, [key]: ' ' }).success, false);
  }
});
test('stalled children and oversized output are bounded', async () => {
  await assert.rejects(
    () =>
      command(process.execPath, ['-e', 'setInterval(()=>{},2000)'], {
        ms: 100,
      }),
    /timed out/,
  );
  await assert.rejects(
    () =>
      command(
        process.execPath,
        ['-e', 'process.stdout.write("x".repeat(4096))'],
        { limit: 100 },
      ),
    /output limit/,
  );
});
