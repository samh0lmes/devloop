import { resolveExecution } from '../src/execution.ts';
import { repeatedDependency } from '../src/decisions.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  mkdtempSync, mkdirSync, realpathSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { dashboardServer } from '../src/dashboard.ts';
import { configSchema, resolveModels } from '../src/config.ts';
import { newRun, Store } from '../src/state.ts';
import { awaitInput } from '../src/human.ts';

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'devloop-ui-')));
  const config = JSON.parse(
    readFileSync(
      new URL('../examples/config.example.json', import.meta.url),
      'utf8',
    ),
  );
  const p = config.projects.demo;
  config.models.implementation.provider = 'codex';
  p.acknowledgeCodexReads = true;
  p.repoPath = join(root, 'absent');
  p.instructions = 'private project instructions';
  p.github.account = 'account-private';
  p.claude = { apiKeyEnv: 'DEMO_CLAUDE_KEY' };
  config.projects.other = {
    ...p,
    network: 'devloop-other',
    linear: { ...p.linear, prefixes: ['OTHER'] },
  };
  writeFileSync(join(root, 'config.json'), JSON.stringify(config));
  const cfg = configSchema.parse(config),
    project = cfg.projects.demo;
  const db = new Store(join(root, 'demo'));
  const r = newRun(
    root,
    'demo',
    'DEMO-1712',
    project,
    resolveModels(cfg, project, {}),
    cfg.limits,
  );
  r.stage = 'implement';
  r.head = '57a321f';
  r.turns = 8;
  r.session = 'saved-session';
  r.ticket = {
    identifier: r.key,
    title: 'Museum exhibit inventory',
    description: '',
    url: '',
    comments: [],
    labels: [],
    links: [],
  };
  awaitInput(r, {
    kind: 'product_decision',
    question: 'Which exhibits should appear?',
    context: 'Some exhibits are on loan.',
    example: 'An exhibit on loan can still appear under Archived.',
    reason: 'The choice affects the inventory results.',
    recommendation: 'Include exhibits on display.',
  });
  db.save(r, 'fixture');
  const done = {
    ...r,
    id: 'finished-id',
    key: 'DEMO-100',
    status: 'done' as const,
    stage: 'done' as const,
    pendingInput: undefined,
    pr: 'https://github.com/example-org/example-app/pull/123',
  };
  db.save(done, 'fixture');
  const server = dashboardServer(root);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const url = 'http://127.0.0.1:' + addr.port;
  const list = async () => (await (await fetch(url + '/api/runs')).json()).runs;
  const post = (data: unknown, origin = url) =>
    fetch(url + '/api/control', {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'application/json',
        'x-devloop-control': '1',
      },
      body: JSON.stringify(data),
    });
  return {
    root,
    db,
    r,
    url,
    list,
    post,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
test('dashboard serves a verified screenshot from a browser rerun', async () => {
  const f = await fixture();
  try {
    const directory = join(f.r.dir, 'artifacts', 'browser-rerun-example', 'artifacts', 'qa-example');
    const file = 'dashboard.png';
    const pixels = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+bIm8AAAAASUVORK5CYII=', 'base64');
    mkdirSync(join(directory, 'screenshots'), { recursive: true });
    writeFileSync(join(directory, 'screenshots', file), pixels);
    f.r.qaArtifacts = {
      directory, head: f.r.head!, issues: [],
      images: [{ file, scenario: 'dashboard', label: 'Dashboard', digest: createHash('sha256').update(pixels).digest('hex') }],
    };
    f.db.save(f.r, 'browser_qa_rerun');
    const result = await fetch(f.url + '/api/workspace-image?project=demo&ticket=DEMO-1712&file=' + file);
    assert.equal(result.status, 200);
    assert.deepEqual(Buffer.from(await result.arrayBuffer()), pixels);
    writeFileSync(join(directory, 'screenshots', file), 'changed');
    assert.equal((await fetch(f.url + '/api/workspace-image?project=demo&ticket=DEMO-1712&file=' + file)).status, 400);
  } finally {
    await f.close();
  }
});

test('dashboard reads saved state without mutation; controls use project-specific CLI and stale-decision guards', async () => {
  const f = await fixture();
  try {
    const before = JSON.stringify(f.db.load('DEMO-1712'));
    const r = (await f.list()).find(
      (r: { ticket: string }) => r.ticket === 'DEMO-1712',
    );
    const details = await (
      await fetch(f.url + '/api/detail?ticket=DEMO-1712&project=demo')
    ).json();
    assert.equal(details.logs.length, 1);
    assert.equal(details.detail.agentTurns.used, 8);
    assert.equal(JSON.stringify(f.db.load('DEMO-1712')), before);
    assert.equal(existsSync(join(f.root, 'other', 'state.sqlite')), false);
    assert.doesNotMatch(
      JSON.stringify([r, details]),
      /private project instructions|account-private/,
    );
    const cmd = {
      project: r.project,
      ticket: r.ticket,
      version: r.version,
      action: 'respond',
      response: 'Include exhibits on display.',
    };
    assert.equal((await f.post(cmd, 'https://unrelated.example')).status, 403);
    assert.equal((await f.post({ ...cmd, project: 'other' })).status, 400);
    assert.equal((await f.post(cmd)).status, 200);
    assert.equal((await f.post(cmd)).status, 400);
    const saved = f.db.load(r.ticket)!;
    assert.equal(saved.status, 'paused');
    assert.equal(saved.turns, 8);
    assert.equal(saved.session, 'saved-session');
    assert.equal(saved.head, '57a321f');
    assert.equal(saved.decisions?.length, 1);
    const current = async () =>
      (await f.list()).find((i: { ticket: string }) => i.ticket === r.ticket);
    assert.equal(
      (
        await f.post({
          ...cmd,
          action: 'budget',
          limits: { agentTurns: 10 },
          version: (await current()).version,
        })
      ).status,
      200,
    );
    assert.equal(f.db.load(r.ticket)!.limits.agentTurns, 10);
    assert.equal(f.db.load(r.ticket)!.status, 'paused');
    assert.equal(
      (
        await f.post({
          ...cmd,
          action: 'budget',
          limits: { agentTurns: -1 },
          version: (await current()).version,
        })
      ).status,
      400,
    );
    const start = await f.post({
      action: 'run',
      project: 'demo',
      ticket: 'DEMO-555',
      model: 'astra',
      reviewEffort: 'high',
    });
    assert.equal(start.status, 200, await start.text());
    for (let i = 0; i < 100 && f.db.load('DEMO-555')?.status !== 'blocked'; i++)
      await delay(100);
    const newr = f.db.load('DEMO-555')!;
    assert.equal(newr.status, 'blocked');
    assert.equal(newr.models.implementation.model, 'gpt-6.2-astra');
    assert.equal(newr.models.review.effort, 'high');
    assert.equal(newr.turns, 0);
    const cancel = await f.post({
      ...cmd,
      version: (await current()).version,
      action: 'cancel',
    });
    assert.equal(cancel.status, 200, await cancel.text());
    assert.equal(f.db.load(r.ticket)!.status, 'cancelled');
  } finally {
    await f.close();
  }
});
test(
  'browser keeps attention and typed decisions across polls and exposes real controls at mobile size',
  { skip: !process.env.DEVLOOP_TEST_CHROMIUM },
  async () => {
    const f = await fixture();
    const browser = await chromium.launch({
      executablePath: process.env.DEVLOOP_TEST_CHROMIUM,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    });
    try {
      const page = await browser.newPage({
        viewport: { width: 390, height: 844 },
      });
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(f.url);
      const answer = page.getByRole('textbox', {
        name: 'Instructions for DEMO-1712',
      });
      await answer.fill('Include exhibits on display.');
      assert.equal(await page.title(), '(1) Devloop');
      await page.waitForResponse((resp) => resp.url().endsWith('/api/runs'));
      assert.match(await answer.inputValue(), /exhibits/);
      assert.equal(
        await page.getByText('Open PR ↗').getAttribute('href'),
        'https://github.com/example-org/example-app/pull/123',
      );
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        true,
      );
      // An already-running dashboard can serve updated assets with the previous API shape.
      await page.route('**/api/detail?*', async (route) => {
        const response = await route.fetch();
        const payload = await response.json();
        delete payload.detail.usage.byProvider;
        await route.fulfill({ response, json: payload });
      });
      await page.getByRole('button', { name: 'Budgets & details' }).click();
      await page.getByRole('heading', { name: 'Execution log' }).waitFor();
      await page.getByText('Execution budgets').click();
      await page.getByLabel('Agent launches', { exact: true }).fill('10');
      await page.getByText('Save budget changes').click();
      await page.getByText('Budgets saved.').waitFor();
      await page.getByRole('button', { name: 'Close dialog' }).click();
      assert.match(await answer.inputValue(), /exhibits/);
      await page.getByRole('button', { name: 'Save decision' }).click();
      await page.getByText('Answer saved;', { exact: false }).waitFor();
      assert.equal(f.db.load('DEMO-1712')?.turns, 8);
      assert.equal(f.db.load('DEMO-1712')?.limits.agentTurns, 10);
      await page.getByText('Additional instructions', { exact: true }).click();
      assert.equal(await answer.inputValue(), '');
      await page.getByText('New run', { exact: false }).first().click();
      await page.getByLabel('Project', { exact: true }).selectOption('other');
      assert.equal(
        await page.getByLabel('Linear ticket').getAttribute('placeholder'),
        'OTHER-123',
      );
      const providerSelect = page.getByLabel('Review provider');
      const reviewProvider = await providerSelect.locator('option[value=claude]').count() ? 'claude' : 'codex';
      await providerSelect.selectOption(reviewProvider);
      await page.getByLabel('Review model').fill('review-model');
      assert.equal(await page.getByLabel('Review model').inputValue(), 'review-model');
      await page.getByText(/Review (Claude Code|Codex) review-model/).waitFor();
      await page.getByLabel('Linear ticket').fill('OTHER-5');
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      await page.getByRole('button', { name: 'Copy run command' }).click();
      await page.getByText('Run command copied.').waitFor();
      assert.match(await page.evaluate(() => navigator.clipboard.readText()),
        new RegExp('devloop run --project other OTHER-5 .*--review-provider ' + reviewProvider + ' --review-model review-model'));
      await page.getByLabel('Input', { exact: true }).selectOption('Task description');
      await page.getByLabel('Task description').fill('Update the exhibit filter.');
      await page.getByRole('button', { name: 'Copy run command' }).click();
      await page.getByText('Run command copied.').waitFor();
      assert.match(await page.evaluate(() => navigator.clipboard.readText()), /--task=Update the exhibit filter/);
      await page.getByRole('button', { name: 'Close dialog' }).click();
      await page.route('**/api/runs', async (route) => {
        const response = await route.fetch();
        const payload = await response.json();
        delete payload.taskRuns;
        for (const project of payload.projects) {
          delete project.providers;
          delete project.models.remediation;
        }
        await route.fulfill({ response, json: payload });
      });
      await page.reload();
      await page.getByText('New run', { exact: false }).first().click();
      await page.getByLabel('Linear ticket').fill('DEMO-123');
      await page.getByRole('button', { name: 'Start run' }).waitFor();
      assert.equal(await page.getByLabel('Input', { exact: true }).count(), 0);
      assert.equal(await page.getByLabel('Remediation provider').count(), 0);
      await page.getByLabel('Implementation model').fill('sol');
      await page.getByLabel('Review model').fill('astra');
      await page.route('**/api/control', (route) =>
        route.fulfill({ json: { message: 'Test submission accepted.' } }));
      const submitted = page.waitForRequest('**/api/control');
      await page.getByRole('button', { name: 'Start run' }).click();
      assert.deepEqual((await submitted).postDataJSON(), {
        action: 'run', project: 'demo', ticket: 'DEMO-123', model: 'sol', reviewModel: 'astra', limits: {},
      });
      await page.getByText('Test submission accepted.').waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
      await f.close();
    }
  },
);

test('dashboard cancellation and confirmed deletion remove a saved run and its logs', async () => {
  const f = await fixture();
  try {
    const saved = f.r;
    const control = async (action: string, confirmed?: boolean) => {
      const listed = (await f.list()).find((r: { ticket: string }) => r.ticket === saved.key);
      return f.post({ action, confirmed, project: saved.project, ticket: saved.key, version: listed.version });
    };
    assert.equal((await control('delete')).status, 400);
    const cancelled = await control('cancel');
    assert.equal(cancelled.status, 200, await cancelled.text());
    assert.equal(f.db.load(saved.key)?.status, 'cancelled');
    const deleted = await control('delete', true);
    assert.equal(deleted.status, 200, await deleted.text());
    assert.equal(f.db.load(saved.key), undefined);
    assert.deepEqual(f.db.logs(saved.key), []);
    assert.equal((await f.list()).some((r: { ticket: string }) => r.ticket === saved.key), false);
  } finally {
    await f.close();
  }
});

test('configured credential values are redacted in saved events and the dashboard', async () => {
  const f = await fixture();
  const token = 'synthetic-credential-value';
  const ref = 'DEVLOOP_TEST_REDACTION';
  process.env[ref] = token;
  try {
    f.r.p.claude = { apiKeyEnv: ref };
    f.r.reason = 'Provider returned ' + token;
    f.db.save(f.r, 'fixture_error', { diagnostic: f.r.reason });
    assert.doesNotMatch(JSON.stringify(f.db.logs(f.r.key)), new RegExp(token));
    const detail = await fetch(f.url + '/api/detail?ticket=' + f.r.key + '&project=' + f.r.project);
    const body = await detail.text();
    assert.equal(detail.status, 200);
    assert.doesNotMatch(body, new RegExp(token));
    assert.match(body, /\[redacted\]/);
  } finally {
    delete process.env[ref];
    await f.close();
  }
});

test('dashboard summarizes saved review findings against the current revision', async (t) => {
  const f = await fixture();
  try {
    const r = f.r;
    r.base = 'base-revision';
    r.stage = 'review';
    r.rounds = 3;
    const finding = (kind: 'blocking' | 'optional' | 'dependency', explanation: string) => ({
      kind, severity: 'medium' as const, file: 'src/exhibits.ts', line: 28,
      explanation, remediation: 'Update the exhibit inventory.',
    });
    const result = {
      summary: 'The inventory has one accounting issue and possible cleanup.',
      findings: [
        finding('optional', 'A duplicated label can be simplified.'),
        finding('dependency', 'A representative fixture is still needed.'),
        finding('blocking', 'Loaned exhibits are counted twice.'),
      ],
      humanQA: [],
    };
    r.execution = resolveExecution(r.p, {}, r.limits.reviews);
    r.findings = (['addressed', 'verified', 'unresolved'] as const).map((status, i) => ({
      ...finding('blocking', 'Reported issue ' + i), id: 'F' + (i + 1), status,
      firstRound: 1, lastRound: 3, seen: 1, attempts: 1, rationale: 'Evidence ' + i,
    }));
    f.db.save(r, 'review', { head: r.head, base: r.base, round: r.rounds, result });
    delete r.pendingInput;
    r.stage = 'implement';
    r.status = 'paused';
    r.failureKind = 'budget';
    r.reason = 'reviews limit reached (3 / 3)';
    f.db.save(r, 'paused');

    const url = f.url + '/api/detail?ticket=' + r.key + '&project=' + r.project;
    const listed = (await f.list()).find((row: { ticket: string }) => row.ticket === r.key);
    assert.equal(listed.latestReview.round, 3);
    assert.equal(listed.resumeAdvice.title, 'Continue if the review blocker is actionable');
    assert.match(listed.resumeAdvice.detail, /Allow one more review round/);
    assert.equal(listed.latestReview.current, true);
    assert.deepEqual(listed.latestReview.counts, { blocking: 1, dependency: 1, optional: 1 });
    const detail = await (await fetch(url)).json();
    assert.deepEqual(detail.latestReview.findings, result.findings);

    await t.test('shows Blocker, Cleanup and Dependency labels in the browser', {
      skip: !process.env.DEVLOOP_TEST_CHROMIUM,
    }, async () => {
      const browser = await chromium.launch({ executablePath: process.env.DEVLOOP_TEST_CHROMIUM });
      try {
        const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
        await page.goto(f.url);
        await page.getByText('Review and finding details', { exact: true }).click();
        await page.getByText('1 blocker', { exact: true }).waitFor();
        await page.getByText('Continue if the review blocker is actionable', { exact: true }).waitFor();
        await page.getByText('1 cleanup item', { exact: true }).waitFor();
        // Check a dashboard that was started before the review API was added.
        await page.route(/\/api\/detail\?/, async (route) => {
          const response = await route.fetch();
          const legacy = await response.json();
          delete legacy.latestReview;
          await route.fulfill({ response, json: legacy });
        });
        await page.getByRole('button', { name: 'Budgets & details' }).click();
        const panel = page.getByRole('dialog');
        for (const label of ['F1 · addressed', 'F2 · independently verified', 'F3 · unresolved'])
          await panel.getByText(label, { exact: true }).waitFor();
        for (const label of ['Blocker', 'Cleanup', 'Dependency'])
          await panel.getByText(label, { exact: true }).waitFor();
        await panel.getByText('Loaned exhibits are counted twice.', { exact: true }).waitFor();
        await panel.getByText('A duplicated label can be simplified.', { exact: true }).waitFor();
      } finally {
        await browser.close();
      }
    });

    r.ci = {
      head: r.head!, workflow: 'verify.yml', conclusion: 'failure',
      url: 'https://github.com/example-org/example-app/actions/runs/123',
    };
    f.db.save(r, 'paused');
    const ci = (await f.list()).find((row: { ticket: string }) => row.ticket === r.key);
    assert.equal(ci.resumeAdvice.title, 'Check the failing CI first');
    assert.equal(ci.resumeAdvice.ciURL, r.ci.url);

    r.head = 'new-revision';
    f.db.save(r, 'start');
    const newer = await (await fetch(url)).json();
    assert.equal(newer.latestReview.current, false);
    assert.equal(newer.latestReview.head, '57a321f');
    const stale = (await f.list()).find((row: { ticket: string }) => row.ticket === r.key);
    assert.equal(stale.resumeAdvice.title, 'Continue only with a clear next step');
    assert.equal(stale.resumeAdvice.ciURL, undefined);

    r.review = { ...result, findings: [finding('optional', 'A duplicated label can be simplified.')] };
    r.stage = 'review';
    f.db.save(r, 'review', { head: r.head, base: r.base, round: r.rounds, result: r.review });
    r.stage = 'implement';
    f.db.save(r, 'paused');
    const cleanup = (await f.list()).find((row: { ticket: string }) => row.ticket === r.key);
    assert.equal(cleanup.resumeAdvice.title, 'Check verification before adding a review round');

    r.status = 'blocked';
    r.reason = 'Browser QA is unverified for this revision.';
    for (const stage of ['checks', 'handoff'] as const) {
      r.stage = stage;
      f.db.save(r, 'blocked');
      const blocked = (await f.list()).find((row: { ticket: string }) => row.ticket === r.key);
      assert.equal(blocked.resumeAdvice.title, 'Fix browser QA before retrying');
      assert.match(blocked.resumeAdvice.detail, /retry browser verification/);
    }
  } finally {
    await f.close();
  }
});

test('review attempt stop offers a single extra fix instead of a generic retry', async () => {
  const f = await fixture();
  try {
    const r = f.r;
    delete r.pendingInput;
    r.status = 'blocked';
    r.stage = 'review';
    r.failureKind = 'implementation';
    r.reason = 'Remediation did not resolve F1 (a.ts).';
    r.limits.findingAttempts = 2;
    r.findings = [{
      id: 'F1', file: 'a.ts', kind: 'blocking', severity: 'high', line: 1,
      explanation: 'Still broken', remediation: 'Fix it', status: 'unresolved',
      decisionBrief: { impact: 'A refund can stay reserved if the worker stops early.', recommendation: 'Release it after verifying the refund was never sent.' },
      attempts: 2, firstRound: 1, lastRound: 3, seen: 3,
    }];
    f.db.save(r, 'blocked');

    const current = async () => (await f.list()).find((row: { ticket: string }) => row.ticket === r.key);
    const run = await current();
    assert.equal(run.resumeAdvice.title, 'A refund can stay reserved if the worker stops early.');
    assert.equal(run.reason, undefined);
    assert.deepEqual(run.findingAttemptStop.retry, { findingAttempts: 3 });
    assert.equal((await f.post({ project: r.project, ticket: r.key, version: run.version, action: 'retry-findings' })).status, 400);

    if (process.env.DEVLOOP_TEST_CHROMIUM) {
      const browser = await chromium.launch({ executablePath: process.env.DEVLOOP_TEST_CHROMIUM });
      try {
        const page = await browser.newPage();
        await page.route('**/api/control', route => route.fulfill({ json: { message: 'Queued' } }));
        await page.goto(f.url);
        const retry = page.getByRole('button', { name: 'Continue', exact: true });
        await page.getByText('A refund can stay reserved if the worker stops early.', { exact: true }).waitFor();
        await page.getByText('Suggested fix:', { exact: true }).waitFor();
        assert.equal(await page.getByText('Remediation did not resolve F1 (a.ts).', { exact: true }).count(), 0);
        const direction = page.getByRole('textbox', { name: 'What should Devloop do?' });
        await direction.fill('Check with the provider before releasing a reservation.');
        await retry.waitFor();
        assert.equal(await page.getByRole('button', { name: 'Retry this step' }).count(), 0);
        const request = page.waitForRequest('**/api/control');
        await retry.click();
        assert.deepEqual((await request).postDataJSON(), {
          project: r.project, ticket: r.key, version: run.version, action: 'retry-findings', confirmed: true, response: 'Check with the provider before releasing a reservation.',
        });
      } finally {
        await browser.close();
      }
    }

    r.limits.findingAttempts = r.findings[0].attempts = 5;
    f.db.save(r, 'blocked');
    const capped = (await current()).findingAttemptStop;
    assert.equal(capped.limit, 5);
    assert.equal(capped.retry, undefined);
  } finally {
    await f.close();
  }
});

test(
  'budget stop is editable on the run card across polls, and saving preserves the checkpoint',
  { skip: !process.env.DEVLOOP_TEST_CHROMIUM },
  async () => {
    const f = await fixture();
    const browser = await chromium.launch({
      executablePath: process.env.DEVLOOP_TEST_CHROMIUM,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    });
    try {
      const r = f.r;
      delete r.pendingInput;
      r.status = 'paused';
      r.failureKind = 'budget';
      r.reason = 'uncachedPlusOutput limit reached (846011 / 650000)';
      r.limits.uncachedPlusOutput = 650000;
      r.limitStop = {
        metric: 'uncachedPlusOutput',
        used: 846011,
        limit: 650000,
        stage: r.stage,
      };
      f.db.save(r, 'fixture');
      const page = await browser.newPage();
      await page.goto(f.url);
      const input = page.getByLabel('Uncached input + output limit', {
        exact: true,
      });
      const save = page
        .locator('form')
        .filter({ has: input })
        .getByRole('button', { name: 'Save limit' });
      assert.equal(await input.inputValue(), '650000');
      await input.fill('846011');
      assert.equal(await save.isDisabled(), true);
      await input.fill('1000000');
      const row = (await f.list()).find((run: { ticket: string }) => run.ticket === r.key);
      assert.deepEqual(row.budgetResume, { uncachedPlusOutput: 911011 });
      await page.getByText('Uncached input + output limit will rise to 911,011.').waitFor();
      const mockResume = (route: import('playwright-core').Route) => route.fulfill({ json: { message: 'Queued' } });
      await page.route('**/api/control', mockResume);
      const resume = page.waitForRequest('**/api/control');
      await page.getByRole('button', { name: 'Raise limit and resume' }).click();
      assert.deepEqual((await resume).postDataJSON(), {
        action: 'resume', project: r.project, ticket: r.key, version: row.version,
        limits: { uncachedPlusOutput: 911011 },
      });
      await page.getByText('Queued', { exact: true }).waitFor();
      await page.unroute('**/api/control', mockResume);
      await page.waitForResponse((resp) => resp.url().endsWith('/api/runs'));
      assert.equal(await input.inputValue(), '1000000');
      await save.click();
      await page
        .getByText('Limit saved for DEMO-1712. Resume when ready.')
        .waitFor();
      const saved = f.db.load(r.key)!;
      assert.deepEqual(saved, {
        ...r,
        limits: { ...r.limits, uncachedPlusOutput: 1000000 },
      });
      await page.reload();
      await page.getByText('Limit updated. Resume when ready.').waitFor();
      assert.equal(await input.inputValue(), '1000000');
    } finally {
      await browser.close();
      await f.close();
    }
  },
);

test('manual QA card opens workspace details and submits scoped feedback', {
  skip: !process.env.DEVLOOP_TEST_CHROMIUM,
}, async () => {
  const f = await fixture();
  const browser = await chromium.launch({ executablePath: process.env.DEVLOOP_TEST_CHROMIUM });
  try {
    const r = f.r;
    delete r.pendingInput;
    r.status = 'awaiting_manual_qa';
    r.stage = 'handoff';
    r.pr = 'https://github.com/example-org/example-app/pull/42';
    r.head = r.checksHead = 'reviewed-revision';
    r.checks = [{ name: 'Request tests', exit: 0, output: 'Passed' }];
    r.review = {
      summary: 'Reviewed.', findings: [], humanQA: [],
      acceptanceCriteria: [{
        id: 'loan-access', outcome: 'Only curators can read loan details.', gap: null,
        verification: [{ kind: 'check', name: 'Request tests', assertion: 'Visitors receive a 403 response.' }],
      }],
      manualQA: [
        { id: 'copy', kind: 'product', action: 'Review the loan date copy.', expected: 'The terminology is clear.' },
        { id: 'access', kind: 'functional-exception', criterionId: 'loan-access', action: 'Manually repeat the permission check.', expected: 'Visitors cannot read the loan.', reason: 'A fixture exception.' },
      ],
    };
    r.p.development = { port: 3000, readyPath: '/health', start: ['node', 'server.js'] };
    const path = join(r.dir, 'work');
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, '.git'), 'private fixture metadata');
    f.db.save(r, 'awaiting_manual_qa');
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    let sent: Record<string, unknown> | undefined;
    await page.route('**/api/control', async (route) => {
      sent = route.request().postDataJSON();
      await route.fulfill({ json: { message: 'Feedback queued.' } });
    });
    await page.goto(f.url);
    await page.getByText('Awaiting manual QA', { exact: true }).waitFor();
    assert.equal(await page.locator('#count-pr').textContent(), '2');
    assert.equal(await page.locator('#attention, #active, #history').getByText('Museum exhibit inventory').count(), 0);
    await page.locator('#prs article').filter({ hasText: r.key }).getByText('Museum exhibit inventory', { exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('heading', { name: 'Workspace' }).waitFor();
    await dialog.getByText(path, { exact: false }).waitFor();
    assert.equal(await dialog.getByRole('button', { name: 'Open App' }).isDisabled(), true);
    assert.equal(await dialog.getByRole('button', { name: 'Start environment' }).isEnabled(), true);
    await dialog.getByRole('heading', { name: 'Acceptance verification' }).waitFor();
    await dialog.getByText('Revision reviewed-revision', { exact: true }).waitFor();
    await dialog.getByText('Request tests · passed — Visitors receive a 403 response.', { exact: true }).waitFor();
    await dialog.getByText('Review the loan date copy. Look for The terminology is clear.', { exact: true }).waitFor();
    assert.equal(await dialog.getByText('Manually repeat the permission check.', { exact: false }).count(), 0);
    assert.ok(await dialog.getByRole('button', { name: 'Approve revision' }).isEnabled());
    await dialog.getByLabel('Implementation feedback').fill('Show the loan date.');
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBKsAAAAASUVORK5CYII=', 'base64');
    await dialog.getByLabel('Attach a screenshot for Codex', { exact: false }).setInputFiles({
      name: 'test.png', mimeType: 'image/png', buffer: image,
    });
    await dialog.getByRole('button', { name: 'Send feedback & resume' }).click();
    await page.getByText('Feedback queued.').waitFor();
    assert.equal(sent?.image, image.toString('base64'));
    assert.deepEqual({ action: sent?.action, ticket: sent?.ticket, response: sent?.response, edits: sent?.edits, resume: sent?.resume },
      { action: 'respond', ticket: r.key, response: 'Show the loan date.', edits: true, resume: true });
  } finally {
    await browser.close();
    await f.close();
  }
});

test('completion clears review without approval, publication or losing deferred checks', async () => {
  const f = await fixture();
  try {
    const r = f.r;
    delete r.pendingInput;
    r.status = 'blocked';
    r.pr = 'https://github.com/example-org/example-app/pull/42';
    f.db.save(r, 'blocked');
    const complete = async (confirmed: boolean) => {
      const run = (await f.list()).find((item: { ticket: string }) => item.ticket === r.key);
      return f.post({ project: r.project, ticket: r.key, action: 'complete', version: run.version, confirmed });
    };
    assert.equal((await complete(true)).status, 400);
    r.status = 'awaiting_manual_qa';
    r.stage = 'handoff';
    r.verificationDeferral = { head: r.head!, criteria: ['access'], at: new Date().toISOString(), checksCompleted: true };
    f.db.save(r, 'awaiting_manual_qa');
    assert.equal((await complete(false)).status, 400);
    const result = await complete(true);
    assert.equal(result.status, 200, await result.text());
    const saved = f.db.load(r.key)!;
    assert.equal(saved.status, 'completed');
    assert.equal(saved.stage, 'done');
    assert.equal(saved.manualApproval, undefined);
    assert.equal(saved.verified, undefined);
    assert.equal(saved.pr, r.pr);
    assert.deepEqual(saved.verificationDeferral, r.verificationDeferral);
    assert.equal(f.db.cancel(r.key), false);
    assert.equal((await complete(true)).status, 400);
  } finally {
    await f.close();
  }
});

test('a repeated verification dependency gets separate revision-bound answers before re-review', async () => {
  const f = await fixture();
  try {
    const r = f.r;
    delete r.pendingInput;
    r.status = 'blocked';
    r.stage = 'implement';
    r.publishedHead = r.head;
    r.reason = repeatedDependency;
    r.dependencies = [
      { key: 'history', scope: 'verification', description: 'The backfill finished in every environment.', checks: [], blocksProgress: false, verificationMode: 'deferred' },
      { key: 'suite', scope: 'verification', description: 'RSpec unavailable.', checks: ['check:spec/report_spec.rb'], blocksProgress: false, verificationMode: 'runner' },
    ];
    f.db.save(r, 'blocked');
    const current = async () => (await f.list()).find((item: { ticket: string }) => item.ticket === r.key);
    const first = await current();
    const [backfill, suite] = first.verificationQuestions;
    assert.match(backfill.question, /backfill/);
    assert.match(suite.question, /RSpec/);
    assert.deepEqual(suite.checks, ['spec/report_spec.rb']);
    const answer = (version: string, id: string, value: string) => f.post({
      action: 'answer-verification', project: r.project, ticket: r.key, version, answer: id + ':' + value,
    });
    assert.equal((await answer(first.version, backfill.id, 'yes')).status, 200);
    assert.equal((await answer(first.version, suite.id, 'yes')).status, 400);
    assert.equal((await answer((await current()).version, suite.id, 'no')).status, 200);
    const partial = await current();
    assert.equal(partial.status, 'blocked');
    assert.deepEqual(partial.verificationQuestions.map((q: { answer: boolean }) => q.answer), [true, false]);
    assert.equal((await answer(partial.version, suite.id, 'yes')).status, 200);
    const saved = f.db.load(r.key)!;
    assert.equal(saved.status, 'paused');
    assert.equal(saved.stage, 'setup');
    assert.equal(saved.reviewAfterSetup, true);
    assert.equal(saved.approval, undefined);
    assert.equal(saved.verified, undefined);
    assert.equal(saved.turns, r.turns);
  } finally {
    await f.close();
  }
});

test('dashboard resolves project presets and rejects invalid workflow overrides before launching', async () => {
  const f = await fixture();
  try {
    const file = join(f.root, 'config.json');
    const cfg = JSON.parse(readFileSync(file, 'utf8'));
    cfg.projects.demo.execution = { preset: 'high-assurance', fixes: 3 };
    delete cfg.projects.demo.browser;
    writeFileSync(file, JSON.stringify(cfg));
    const project = (await (await fetch(f.url + '/api/runs')).json()).projects[0];
    assert.equal(project.preset, 'high-assurance');
    assert.equal(project.presets.lightweight.fixes, 3);
    assert.equal(project.presets['high-assurance'].browserQA, false);
    const start = { action: 'run', project: 'demo', ticket: 'DEMO-600' };
    for (const execution of [{ reviews: 0 }, { preset: 'invalid' }, { browserIterations: -1 }, { tests: 'false' }])
      assert.equal((await f.post({ ...start, execution })).status, 400);
    assert.ok(!f.db.load(start.ticket));
  } finally {
    await f.close();
  }
});

test('new run previews and submits the same overrides as the copied command and shows saved execution details',
  { skip: !process.env.DEVLOOP_TEST_CHROMIUM }, async () => {
    const f = await fixture();
    const browser = await chromium.launch({ executablePath: process.env.DEVLOOP_TEST_CHROMIUM });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(7500);
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      await page.goto(f.url);
      await page.getByRole('button', { name: /New run/ }).click();
      const preset = page.getByLabel('Execution preset');
      assert.equal(await preset.inputValue(), 'standard');
      await preset.selectOption('lightweight');
      const plan = page.locator('.execution');
      assert.match(await plan.innerText(), /1 review max.*Browser QA off.*Relevant tests/);
      assert.ok(await page.getByLabel('Browser QA provider').isHidden());
      await page.getByText('Workflow overrides').click();
      const qa = page.getByLabel('Browser QA', { exact: true });
      await qa.selectOption('true');
      assert.ok(await page.getByLabel('Browser QA provider').isVisible());
      await page.getByLabel('Maximum browser iterations').fill('2');
      await page.getByLabel('Maximum fix iterations').fill('0');
      await page.getByLabel('Maximum review rounds').fill('2');
      await page.getByLabel('Test scope').selectOption('all');
      await page.getByLabel('Automated tests').selectOption('false');
      assert.ok(await page.getByLabel('Test scope').isDisabled());
      await page.getByLabel('Optional validation').selectOption('false');
      await preset.selectOption('high-assurance');
      assert.match(await plan.innerText(), /2 reviews max.*0 fixes max.*Tests off/);
      await page.getByRole('button', { name: 'Reset overrides' }).click();
      assert.match(await plan.innerText(), /5 reviews max.*5 fixes max.*All tests/);
      await preset.selectOption('lightweight');
      await page.getByLabel('Maximum fix iterations').fill('0');
      await page.getByLabel('Optional validation').selectOption('false');
      await page.getByLabel('Linear ticket').fill('DEMO-610');
      await page.getByRole('button', { name: 'Copy run command' }).click();
      await page.getByText('Run command copied.').waitFor();
      const command = await page.evaluate(() => navigator.clipboard.readText());
      assert.match(command, /--preset lightweight --max-fixes 0 --no-optional-validation/);
      assert.doesNotMatch(command, /--limit reviews|--qa-provider/);
      // The fixture has no repository. The real CLI stops at preflight.
      await page.getByRole('button', { name: 'Start run' }).click();
      await page.getByText('DEMO-610', { exact: true }).first().click();
      await page.getByRole('heading', { name: 'Execution · Lightweight' }).waitFor();
      assert.match(await plan.innerText(), /0 fixes max/);
      assert.match(await plan.innerText(), /Skipped.*browser QA/);
      assert.match(await plan.innerText(), /0 browser runs/);
      assert.equal(f.db.load('DEMO-610')?.execution?.optionalValidation, false);
    } finally {
      await browser.close();
      await f.close();
    }
  });

test('dashboard offers revision-bound revalidation and one explicit extra fix only on eligible blocks', async () => {
  const f = await fixture();
  const browser = process.env.DEVLOOP_TEST_CHROMIUM && await chromium.launch({ executablePath: process.env.DEVLOOP_TEST_CHROMIUM });
  try {
    const { r } = f;
    delete r.pendingInput;
    r.execution = resolveExecution(r.p, { preset: 'lightweight', fixes: 1 }, 1);
    r.limits.reviews = r.rounds = r.fixIterations = 1;
    r.status = 'blocked';
    r.failureKind = 'implementation';
    r.remediating = r.inflight = true;
    r.findings = [{ kind: 'blocking', severity: 'high', file: 'a', line: 2, explanation: 'bug',
      remediation: 'fix', id: 'F1', status: 'unresolved', rationale: 'Missing navigation assertion', firstRound: 1, lastRound: 1, seen: 1, attempts: 1 }];
    for (const mode of ['implement', 'checks', 'both'] as const) {
      const stage = mode === 'both' ? 'checks' : mode;
      if (mode === 'both') {
        r.limits.findingAttempts = 1;
        r.checksHead = r.head;
        r.checks = [{ name: 'Unit tests', exit: 1, output: 'Failed' }];
      }
      r.stage = stage;
      if (stage === 'checks') r.finalFixHead = r.head;
      f.db.save(r, 'blocked');
      const row = (await f.list()).find((x: {ticket: string}) => x.ticket === r.key);
      const extend = mode !== 'checks';
      assert.equal(row.continuation?.remaining, extend ? 4 : undefined);
      if (extend) assert.equal((await f.post({ project: r.project, ticket: r.key, version: row.version,
        action: 'continue-to-handoff' })).ok, false);
      if (mode === 'both') {
        assert.equal(row.recovery.attempts, 1);
        assert.equal((await f.post({ project: r.project, ticket: r.key, version: row.version,
          action: 'extend-fixes' })).ok, false);
      }
      assert.equal(row.recovery.action, extend ? 'extend-fixes' : 'revalidate-fixes');
      assert.equal((await f.post({ project: r.project, ticket: r.key, version: row.version,
        action: extend ? 'revalidate-fixes' : 'extend-fixes' })).ok, false);
      if (browser) {
        const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
        await page.route('**/api/control', route => route.fulfill({ json: { message: 'Queued' } }));
        await page.goto(f.url);
        const card = page.locator('#attention article').filter({ hasText: r.key });
        const primary = card.locator('button.primary');
        assert.equal(await primary.count(), 1);
        assert.equal(await primary.innerText(), extend ? 'Continue fixing' : 'Retry verification');
        const history = card.locator('details').filter({ hasText: 'Review and finding details' });
        assert.equal(await history.evaluate((element: HTMLDetailsElement) => element.open), false);
        if (!extend) await card.getByText('The fix still needs verification', { exact: true }).waitFor();

        const request = page.waitForRequest('**/api/control');
        await primary.click();
        assert.deepEqual((await request).postDataJSON(), {
          action: extend ? 'continue-to-handoff' : 'revalidate-fixes',
          project: r.project, ticket: r.key, version: row.version,
          ...(extend && { confirmed: true }),
        });
        await page.getByText('Queued', { exact: true }).waitFor();

        await history.locator('summary').click();
        await history.getByText('Missing navigation assertion').first().waitFor({ timeout: 4000 });
        if (extend) {
          const recovery = page.waitForRequest('**/api/control');
          await card.getByRole('button', { name: mode === 'both' ? 'Raise both limits & resume' : 'Allow one more fix & resume', exact: true }).click();
          assert.deepEqual((await recovery).postDataJSON(), {
            action: row.recovery.action, project: r.project, ticket: r.key, version: row.version,
            ...(mode === 'both' && { confirmed: true }),
          });
        }
        await page.close();
      }
    }
  } finally {
    if (browser) await browser.close();
    await f.close();
  }
});
