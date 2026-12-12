import assert from 'node:assert/strict';
import { z } from 'zod';
import { runAgent } from '../src/agent.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configSchema, example, resolveModels, validateModels } from '../src/config.ts';
import { newRun, Store } from '../src/state.ts';
import { recordClaudeResponse, usageReport } from '../src/usage.ts';

test('mixed providers resolve independently and round-trip with a run', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'devloop-provider-'));
  const cfg = configSchema.parse(example);
  const p = cfg.projects.demo;
  p.claude = { apiKeyEnv: 'DEMO_CLAUDE_KEY' };
  p.models = { implementation: { model: 'sol', effort: 'medium' }, review: { provider: 'claude', model: 'review-model' } };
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
  assert.equal(resolveModels(cfg, p, { implementation: { provider: 'claude' } }).implementation.model, 'default');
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

test('Claude streams usage, resumes the exact local session, and receives no API keys', async (t) => {
  const path = mkdtempSync(join(tmpdir(), 'devloop-claude-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const id = 'd4915165-f085-4c40-afe6-3a98d2f490fd';
  const fixture = `#!/usr/bin/env node
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
const option = (f) => args[args.indexOf(f) + 1];
assert.equal(option('--resume'), '${id}');
assert.equal(option('--model'), 'review-model');
assert.equal(option('--tools'), 'Read,Glob,Grep');
assert.equal(option('--permission-mode'), 'dontAsk');
assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
assert.equal(process.env.OPENAI_API_KEY, undefined);
const emit = (v) => console.log(JSON.stringify(v));
emit({type:'system',subtype:'init',session_id:'${id}'});
emit({type:'assistant',message:{id:'msg-1',model:'review-model',usage:{
  input_tokens:8,cache_creation_input_tokens:4,cache_read_input_tokens:5,output_tokens:3
}}});
emit({type:'result',subtype:'success',is_error:false,structured_output:{summary:'Looks good'}});
`;
  writeFileSync(join(path, 'claude'), fixture, { mode: 0o700 });
  const prior = process.env.PATH;
  process.env.PATH = path + ':' + prior;
  const oldKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'fixture-key';
  t.after(() => {
    process.env.PATH = prior;
    if (oldKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = oldKey;
  });
  const events: unknown[] = [];
  const result = await runAgent({
    role: 'review', model: { provider: 'claude', model: 'review-model' }, cwd: path, session: id,
    schema: z.strictObject({ summary: z.string() }), prompt: 'Review', signal: AbortSignal.timeout(5000),
    timeout: 5000, onSession: (session) => events.push(session), usage: (receipt) => events.push(receipt),
  });
  assert.deepEqual(events, [id, { input_tokens: 17, cached_input_tokens: 5, output_tokens: 3 }]);
  assert.deepEqual(result.value, { summary: 'Looks good' });
});
