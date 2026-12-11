import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchTicket } from '../src/linear.ts';
import { example, configSchema } from '../src/config.ts';
import { review, humanQuestion } from '../src/contract.ts';
import { command } from '../src/proc.ts';

test('Linear rejects a matching ticket key from a different workspace before consuming its context', async (t) => {
  const p = configSchema.parse(example).projects.demo;
  p.linear.authEnv = 'DEVLOOP_TEST_WRONG_WORKSPACE';
  process.env[p.linear.authEnv] = 'fixture';
  t.after(() => {
    delete process.env[p.linear.authEnv];
  });
  const transport = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      data: {
        organization: { id: 'wrong-workspace' },
        issue: { identifier: 'DEMO-1', team: { id: p.linear.teamIds[0] } },
      },
    }),
  );
  await assert.rejects(
    () => fetchTicket(p, 'DEMO-1', new AbortController().signal),
    /workspace/,
  );
  assert.equal(transport.mock.callCount(), 1);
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
