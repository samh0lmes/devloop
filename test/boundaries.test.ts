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
test('Linear unwraps nested MCP results and verifies the original team and issue', () => {
  const p = configSchema.parse(example).projects.demo;
  const teamId = 'demo-team';
  p.linear.teamIds = [teamId];
  const issue = { identifier: 'DEMO-1', title: 'Synthetic task', description: '', teamId,
    url: 'https://linear.app/example-workspace/issue/DEMO-1/synthetic-task',
    comments: [], labels: [], links: [], incomplete: null };
  const text = (value: unknown) => ({ type: 'text', text: JSON.stringify(value) });
  const envelope = (raw: unknown) => [{ ...text({ status: 'fulfilled', value: { content: [text(raw)] } }), type: 'input_text' }];
  const raw = { id: issue.identifier, teamId, url: issue.url };
  const linked = { id: 'DEMO-2', teamId, url: 'https://linear.app/example-workspace/issue/DEMO-2/linked-task' };
  const calls = new Map<string, unknown>([['get_issue', [envelope(raw), envelope(linked)]], ['list_comments', []]]);
  assert.equal(checkedTicket(p, 'DEMO-1', issue, calls).identifier, 'DEMO-1');
  for (const foreign of [
    { ...raw, id: 'DEMO-2' },
    { ...raw, teamId: 'another-team' },
    { ...raw, url: issue.url.replace('example-workspace', 'other-workspace') },
  ]) {
    calls.set('get_issue', envelope(foreign));
    assert.throws(() => checkedTicket(p, 'DEMO-1', issue, calls), /workspace or team/);
  }
  calls.set('get_issue', [text({ isError: true, content: [text(raw)] })]);
  assert.throws(() => checkedTicket(p, 'DEMO-1', issue, calls), /workspace or team/);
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

test('Linear entity intake verifies the selected issue and complete comment pages', () => {
  const project = configSchema.parse(example).projects.demo;
  project.linear.teamIds = ['team'];
  const issue = { identifier: 'DEMO-1', title: 'Test', description: '', teamId: 'team',
    url: 'https://linear.app/example-workspace/issue/DEMO-1/test',
    comments: [] as string[], labels: [], links: [], incomplete: null };
  const raw = { type: 'Issue', id: 'uuid', identifier: issue.identifier, url: issue.url, team: { id: 'team' } };
  const page = (offset: number, totalCount: number, ...items: string[]) => ({
    ...raw, comments: { page: { offset, count: items.length, totalCount, hasMore: offset + items.length < totalCount }, items: items.map(body => ({ body })) },
  });
  const read = (...entities: unknown[]) => checkedTicket(project, 'DEMO-1', issue,
    new Map([['RetrieveEntities', entities.map(entity => ({ entities: [entity] }))]]));
  const empty = page(0, 0);
  assert.equal(read(raw, empty).identifier, issue.identifier);
  assert.throws(() => read(raw), /comments/);
  assert.throws(() => read({ ...empty, team: { id: 'other' } }), /workspace or team/);
  assert.throws(() => read({ ...empty, trashed: true }), /workspace or team/);
  assert.throws(() => read({ ...empty, type: 'Document' }), /workspace or team/);
  assert.throws(() => read({ ...empty, url: issue.url.replace('example-workspace', 'foreign') }), /workspace or team/);
  const first = page(0, 2, 'one'), last = page(1, 2, 'two');
  assert.throws(() => read(first), /comments/);
  assert.throws(() => read(last, last), /comments/);
  assert.throws(() => read(first, { ...last, identifier: 'DEMO-2' }), /comments/);
  assert.throws(() => read(first, { ...last, id: 'different-uuid' }), /comments/);
  assert.deepEqual(read(last, first).comments, ['one', 'two']);

  const threaded = page(0, 1, 'parent');
  const reply = { body: 'reply' };
  const thread = (replies: unknown) => ({
    ...threaded, comments: { ...threaded.comments, items: [{ body: 'parent', replies }] },
  });
  assert.deepEqual(read(thread([reply])).comments, ['parent', 'reply']);
  const window = { offset: 0, count: 1, totalCount: 1, hasMore: false };
  assert.deepEqual(read(thread({ page: window, items: [reply] })).comments, ['parent', 'reply']);
  assert.throws(() => read(thread({ page: { ...window, totalCount: 2, hasMore: true }, items: [reply] })), /incomplete comment thread/);
  assert.throws(() => read(thread([{}])), /comment body/);
});
