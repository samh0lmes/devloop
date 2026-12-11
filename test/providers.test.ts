import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { configSchema, example, resolveModels, validateModels } from '../src/config.ts';
import { newRun, Store } from '../src/state.ts';
import { recordClaudeResponse, usageReport } from '../src/usage.ts';

test('mixed providers resolve independently and round-trip with a run', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'devloop-provider-'));
  const cfg = configSchema.parse(example);
  const p = cfg.projects.demo;
  p.claude = { apiKeyEnv: 'DEMO_CLAUDE_KEY' };
  p.models = { review: { provider: 'claude', model: 'review-model' } };
  const models = resolveModels(cfg, p, {
    qa: { provider: 'claude', model: 'qa-model' },
    remediation: { model: 'astra', effort: 'high' },
  });
  assert.equal(models.implementation.provider, 'codex');
  assert.deepEqual(models.review, { provider: 'claude', model: 'review-model' });
  assert.deepEqual(models.remediation, { provider: 'codex', model: 'gpt-6.2-astra', effort: 'high' });
  validateModels(models, [models.implementation, models.remediation!].map((m) => ({
    model: m.model,
    supportedReasoningEfforts: [{ reasoningEffort: m.effort! }],
  })), true);
  assert.throws(() => resolveModels(cfg, p, { implementation: { provider: 'claude' } }), /Set a Claude Code model/);
  const db = new Store(join(root, 'demo'));
  t.after(() => {
    db.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const run = newRun(root, 'demo', 'DEMO-25', p, models, cfg.limits);
  run.stage = 'review';
  run.turns = 2;
  db.save(run, 'created');
  p.models.review!.model = 'new-default';
  assert.equal(db.load(run.key)?.models.review.model, 'review-model');
  const receipt = { input_tokens: 25, cached_input_tokens: 10, output_tokens: 5 };
  recordClaudeResponse(run, db, 'thread', 'msg-1', 'review-model', receipt);
  recordClaudeResponse(run, db, 'thread', 'msg-1', 'review-model', receipt);
  assert.equal(usageReport(run, db).total.grossTokens, 30);
  assert.equal(usageReport(run, db).byProvider[0].provider, 'claude');
});

test('Claude bridge resumes an explicit session and emits structured results and cache usage', (t) => {
  const path = mkdtempSync(join(tmpdir(), 'devloop-claude-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const fixture = `#!/usr/bin/env node
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
const option = (f) => args[args.indexOf(f) + 1];
assert.equal(option('--resume'), 'existing-session');
assert.equal(option('--model'), 'review-model');
assert.equal(option('--tools'), 'Read,Glob,Grep');
assert.equal(option('--permission-mode'), 'dontAsk');
assert.equal(process.env.ANTHROPIC_API_KEY, 'synthetic-fixture-key');
assert.equal(process.env.OPENAI_API_KEY, undefined);
const emit = (v) => console.log(JSON.stringify(v));
emit({type:'system',subtype:'init',session_id:'existing-session'});
emit({type:'assistant',message:{id:'msg-1',model:'review-model',usage:{
  input_tokens:8,cache_creation_input_tokens:4,cache_read_input_tokens:5,output_tokens:3
}}});
emit({type:'result',subtype:'success',is_error:false,structured_output:{
  summary:'Looks good', humanInput:null, findings:[], humanQA:[], browserScenarios:[]
}});
`;
  writeFileSync(join(path, 'claude'), fixture, { mode: 0o700 });
  const worker = fileURLToPath(new URL('../src/claude-worker.ts', import.meta.url));
  const env = { ...process.env, PATH: path + ':' + process.env.PATH,
    ANTHROPIC_API_KEY: 'synthetic-fixture-key', OPENAI_API_KEY: 'unrelated-fixture-key' };
  const run = (threadId: string) => spawnSync(process.execPath, [worker], {
    env,
    input: JSON.stringify({ role: 'review', model: { model: 'review-model' },
      threadId, prompt: 'Review this change.', maxTurns: 3 }),
    encoding: 'utf8',
  });
  const output = run('existing-session');
  assert.equal(output.status, 0, output.stdout + output.stderr);
  const [session, usage, result] = output.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(session.session, 'existing-session');
  assert.deepEqual(usage.usage, { input_tokens: 17, cached_input_tokens: 5, output_tokens: 3 });
  assert.equal(result.result.summary, 'Looks good');
  const incompatible = run('different-session');
  assert.equal(incompatible.status, 1);
  assert.match(incompatible.stdout, /infrastructure/);
  assert.doesNotMatch(incompatible.stdout + incompatible.stderr, /fixture-key/);
});
