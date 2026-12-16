import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { configSchema, example, resolveModels } from '../src/config.ts';
import { Store, newRun } from '../src/state.ts';
import { work, bare } from '../src/git.ts';

test('detached worker publishes live usage, warns at 80%, kills a still-running agent at the selected limit', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'devloop-live-')));
  const cfg = configSchema.parse(example),
    p = cfg.projects.demo;
  p.limits = { outputTokens: 99 };
  cfg.projects.demo.acknowledgeCodexReads = true;
  writeFileSync(join(root, 'config.json'), JSON.stringify(cfg));
  const r = newRun(root, 'demo', 'DEMO-22', p, resolveModels(cfg, p, {}), {
    ...cfg.limits,
    ...p.limits,
  });
  r.stage = 'implement';
  r.ticket = {
    identifier: r.key,
    title: 'Fixture',
    description: 'Update value',
    labels: [],
    comments: [],
    url: 'local',
    links: [],
  };
  mkdirSync(work(r), { recursive: true });
  mkdirSync(bare(r));
  writeFileSync(join(work(r), '.git'), 'fixture');
  const db = new Store(join(root, 'demo'));
  db.save(r, 'created');
  const env = {
    ...process.env,
    DEVLOOP_HOME: root,
    CODEX_HOME: join(root, 'codex-profile'),
    PATH: root + ':' + process.env.PATH,
  };
  const cli = (...args: string[]) =>
    execFileSync(
      process.execPath,
      [fileURLToPath(new URL('../src/cli.ts', import.meta.url)), ...args],
      { env, encoding: 'utf8', timeout: 8000 },
    );
  t.after(() => {
    db.cancel(r.key);
    db.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(join(root, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(
    join(root, 'codex'),
    `#!/usr/bin/env node
const fs=require('node:fs'),args=process.argv.slice(2);
if(args[0]==='mcp'){console.log('[]');process.exit();}
const dir=process.env.CODEX_HOME+'/sessions/2026/12/11';fs.mkdirSync(dir,{recursive:true});
const id='69ede890-999a-4f02-8b56-f3e92e9d7e46';
console.log(JSON.stringify({type:'thread.started',thread_id:id}));
const append=(response,output)=>fs.appendFileSync(dir+'/rollout-fixture-'+id+'.jsonl',JSON.stringify({timestamp:new Date().toISOString(),type:'token_usage_record',payload:{thread_id:id,turn_id:'turn',response_id:response,model:'recorded-model',usage:{input_tokens:100,cached_input_tokens:90,output_tokens:output}}})+'\\n');
append('1',8);
const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(join(root, 'go'))})){append('2',2);clearInterval(timer);}},30);
setTimeout(()=>process.exit(9),12000);
`,
    { mode: 0o755 },
  );
  assert.match(
    cli('resume', r.key, '--limit', 'outputTokens=10'),
    /started in the background/,
  );
  async function until(check: () => boolean) {
    for (let n = 0; n < 100; n++) {
      if (check()) return;
      await wait(50);
    }
    assert.fail('Timed out waiting for controller: ' + db.load(r.key)?.reason);
  }
  await until(() => db.load(r.key)?.warnings?.outputTokens === 10);
  const live = JSON.parse(cli('usage', r.key));
  assert.equal(live.status, 'running');
  assert.equal(live.usage.total.responses, 1);
  assert.equal(live.usage.total.output, 8);
  assert.equal(live.primaryBudget.used, 18);
  writeFileSync(join(root, 'go'), '');
  await until(() => db.load(r.key)?.status === 'paused');
  const paused = JSON.parse(cli('status', r.key));
  assert.equal(paused.failureKind, 'budget');
  assert.deepEqual(paused.limitStop, {
    metric: 'outputTokens',
    used: 10,
    limit: 10,
    stage: 'implement',
  });
  assert.equal(paused.usage.total.responses, 2);
  assert.equal(paused.usage.total.grossTokens, 210);
  assert.equal(paused.usage.byModel[0].model, 'recorded-model');
  assert.equal(
    db
      .logs(r.key)
      .filter(
        (x) => JSON.parse(String(x.payload)).event === 'reserve_agent_turn',
      ).length,
    1,
  );
  // Resume under a nearly exhausted execution clock. Duplicate response replay
  // still leaves two response rows while the running process is interrupted.
  const timed = db.load(r.key)!;
  timed.activeMs = 59000;
  db.save(timed, 'time_fixture');
  cli('resume', r.key, '--limit', 'minutes=1', '--limit', 'outputTokens=99');
  await until(() => db.load(r.key)?.limitStop?.metric === 'minutes');
  const clock = JSON.parse(cli('status', r.key));
  assert.equal(clock.status, 'paused');
  assert.equal(clock.warnings.minutes, 1);
  assert.equal(clock.usage.total.responses, 2);
});
