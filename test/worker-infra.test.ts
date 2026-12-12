import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { runAgent, agentStatus } from '../src/agent.ts';

test('Codex lifecycle handles parallel sessions, cancellation, missing capabilities and failed auth', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'devloop-cli-runner-'));
  const dirs = ['first', 'second'].map((name) => join(root, name));
  for (const path of dirs) mkdirSync(path);
  const prior = process.env.PATH;
  process.env.PATH = root + ':' + prior;
  t.after(() => {
    process.env.PATH = prior;
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(join(root, 'codex'), `#!/usr/bin/env node
const fs = require('fs');
const { randomUUID } = require('crypto');
const args = process.argv.slice(2);
const emit = (event) => console.log(JSON.stringify(event));
if (args[0] === '--version') { console.log('codex fixture'); process.exit(); }
if (args[0] === 'login') process.exit(1);
if (args[0] === 'mcp') { console.log('[]'); process.exit(); }
const id = args.includes('resume') ? args[args.indexOf('resume') + 1] : randomUUID();
const prompt = fs.readFileSync(0, 'utf8');
if (prompt === 'auth') { console.error('401 unauthorized credential fixture-secret'); process.exit(1); }
emit({ type: 'thread.started', thread_id: id });
if (prompt === 'cancel') setInterval(() => {}, 1000);
else {
  const value = { cwd: process.cwd(), prompt };
  emit({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(value) } });
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: {
    input_tokens: 3, cached_input_tokens: 1, output_tokens: 2
  } }));
}
`, { mode: 0o700 });
  const input = {
    model: { model: 'default' }, role: 'review' as const, cwd: dirs[0],
    schema: z.strictObject({ cwd: z.string(), prompt: z.string() }),
    prompt: 'test', signal: AbortSignal.timeout(10000), timeout: 9000,
  };
  assert.equal((await agentStatus('codex', root, input.signal)).authenticated, false);
  await assert.rejects(runAgent({ ...input, linearMcp: 'linear' }), /not enabled/);
  await assert.rejects(runAgent({ ...input, prompt: 'auth' }), (error: Error) =>
    /authentication or access failed/.test(error.message) && !error.message.includes('fixture-secret'));
  const abort = new AbortController();
  const [a, b] = await Promise.all(dirs.map((cwd) => runAgent({ ...input, cwd, prompt: cwd })));
  assert.notEqual(a.session, b.session);
  assert.deepEqual(a.value, { cwd: realpathSync(dirs[0]), prompt: dirs[0] });
  assert.deepEqual(b.value, { cwd: realpathSync(dirs[1]), prompt: dirs[1] });
  const resumed = await runAgent({ ...input, session: a.session });
  assert.equal(resumed.session, a.session);
  await assert.rejects(runAgent({ ...input, prompt: 'cancel', signal: abort.signal,
    onSession() { abort.abort(); },
  }), /Interrupted/);
});
