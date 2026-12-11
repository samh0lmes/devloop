import test from 'node:test';
import assert from 'node:assert/strict';
import { runNotice, sendMacNotification } from '../src/notify.ts';
import type { Run } from '../src/state.ts';
test('only questions, blocked/budget outcomes and a ready PR produce notifications', () => {
  const r = {
    key: 'DEMO-1',
    project: 'demo',
    stage: 'review',
    reason: 'limit reached',
  } as Run;
  for (const event of [
    'start',
    'review',
    'checks',
    'paused',
    'completed_stage',
    'budget_warning',
    'human_response',
    'done',
    'cancelled',
  ])
    assert.equal(runNotice(r, event), undefined);
  assert.match(runNotice(r, 'blocked')!.body, /limit reached/);
  r.failureKind = 'budget';
  assert.match(runNotice(r, 'paused')!.body, /review/);
  r.pendingInput = {
    kind: 'ambiguity',
    question: 'Which date?',
    context: 'Two dates',
    example: 'Issued June 1, due July 1.',
    recommendation: 'Use July 1 for the due-date filter.',
    reason: 'Changes results',
    stage: 'review',
  };
  const body = runNotice(r, 'awaiting_human_input')!.body;
  for (const field of [
    'question',
    'example',
    'reason',
    'recommendation',
  ] as const)
    assert.ok(body.includes(r.pendingInput[field]));
  r.pr = 'https://example.test/pr/1';
  assert.match(runNotice(r, 'done')!.body, /pr\/1/);
});
test('notification text is a literal argument; failure is nonfatal on macOS, other platforms skip', () => {
  const calls: unknown[][] = [];
  const fake = ((...args: unknown[]) => {
    calls.push(args);
    return { status: 1 };
  }) as unknown as Parameters<typeof sendMacNotification>[2];
  const notice = { title: 'Devloop', body: '" & do shell script "oops' };
  assert.equal(sendMacNotification(notice, 'linux', fake), undefined);
  assert.equal(calls.length, 0);
  assert.match(sendMacNotification(notice, 'darwin', fake)!, /exit 1/);
  const argv = calls[0][1] as string[];
  assert.ok(!argv[1].includes('oops'));
  assert.equal(argv.at(-1), notice.body);
});
