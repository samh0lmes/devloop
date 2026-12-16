import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { configSchema, example, resolveModels } from '../src/config.ts';
import { newRun } from '../src/state.ts';
import { handoff } from '../src/github.ts';
import { assessBrowserEvidence } from '../src/browser-evidence.ts';
test('handoff gates on current QA and CI, then assigns the PR when the reviewer is the author', async (t) => {
  const cfg = configSchema.parse(example),
    p = cfg.projects.demo;
  p.github = {
    repo: 'demo/demo',
    account: 'bot',
    reviewer: 'contributor',
    tokenEnv: 'DEVLOOP_MOCK_TOKEN',
  };
  const dir = mkdtempSync(join(tmpdir(), 'devloop-gate-'));
  const r = newRun(
    dir,
    'demo',
    'DEMO-4',
    p,
    resolveModels(cfg, p, {}),
    cfg.limits,
  );
  const plan = [{ id: 'details', steps: 'Open invoice 42', expected: 'Invoice 42 is shown' }];
  Object.assign(r, {
    pr: 'https://example.invalid/pr',
    head: 'current',
    approval: 'current',
    verified: 'current',
    browserNeeded: true,
    ticket: { url: 'issue' },
    summary: { summary: 'change', decisions: [], limitations: [] },
    checks: [],
    review: { summary: 'good', findings: [], humanQA: [], browserScenarios: plan },
  });
  const pr = {
    url: r.pr,
    number: 4,
    baseRefName: p.base,
    headRefOid: r.head,
    state: 'OPEN',
    body: '<!-- devloop-run:' + r.id + ' -->',
    isDraft: true,
    reviewRequests: [],
  };
  const data = join(dir, 'pr.json');
  writeFileSync(data, JSON.stringify(pr));
  writeFileSync(
    join(dir, 'gh'),
    `#!/usr/bin/env node
 const args=process.argv.slice(2), fs=require('fs'), path=${JSON.stringify(data)};
 const pr=JSON.parse(fs.readFileSync(path));
 if(args.includes('user'))console.log('bot');
 else if(args.includes('list'))console.log(JSON.stringify([pr]));
 else if(args.includes('PATCH'))process.exit(0);
 else if(args.includes('ready'))fs.writeFileSync(path,JSON.stringify({...pr,isDraft:false}));
 else if(args.some(x=>x.endsWith('/assignees'))){
   if(pr.isDraft)throw Error('Early handoff');
   console.log(JSON.parse(fs.readFileSync(0)).assignees[0]);
 }
 else throw Error('Unexpected request: '+args.join(' '));
 `,
    { mode: 0o755 },
  );
  const prior = process.env.PATH;
  process.env.PATH = dir + ':' + prior;
  process.env.DEVLOOP_MOCK_TOKEN = 'fixture';
  t.after(() => {
    process.env.PATH = prior;
    delete process.env.DEVLOOP_MOCK_TOKEN;
    rmSync(dir, { recursive: true, force: true });
  });
  const check = () => handoff(r, new AbortController().signal);
  await assert.rejects(check, /Browser QA is unverified/);
  r.browserEvidence = assessBrowserEvidence(r.head!, plan, '');
  await assert.rejects(check, /Browser QA is unverified/);
  assert.equal(JSON.parse(readFileSync(data, 'utf8')).isDraft, true);
  r.browserEvidence = assessBrowserEvidence(r.head!, plan, 'DEVLOOP_QA {"id":"details","status":"passed","observed":"Heading Invoice 42 appeared"}');
  p.github.workflow = 'ci.yml';
  await assert.rejects(check, /workflow has not passed/);
  writeFileSync(data, JSON.stringify({ ...pr, headRefOid: 'different' }));
  await assert.rejects(check, /PR head/);
  writeFileSync(data, JSON.stringify(pr));
  delete p.github.workflow;
  r.checks = [{ name: 'RSpec', exit: null, status: 'blocked', output: 'Missing test database.' }];
  await assert.rejects(check, /Configured verification is blocked/);
  assert.equal(JSON.parse(readFileSync(data, 'utf8')).isDraft, true);
  r.checks = [];
  r.review!.acceptanceCriteria = [{
    id: 'invoice-access', outcome: 'Members can only see authorized invoices.',
    gap: 'No independent authorization evidence.', verification: [],
  }];
  await assert.rejects(check, /invoice-access \(unverified\)/);
  assert.equal(JSON.parse(readFileSync(data, 'utf8')).isDraft, true);
  delete r.review!.acceptanceCriteria;
  p.github.reviewer = 'bot';
  await check();
  assert.equal(r.reviewerRequested, undefined);
  assert.equal(r.assignedTo, 'bot');
});
