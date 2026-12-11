import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('worker stops on a confirmed sandbox fault; a normal failed patch can continue', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'devloop-worker-')),
    app = fileURLToPath(new URL('../', import.meta.url));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true });
  mkdirSync(join(root, 'src'));
  for (const pkg of ['@openai', 'zod'])
    symlinkSync(
      realpathSync(join(app, 'node_modules', pkg)),
      join(root, 'node_modules', pkg),
    );
  for (const name of ['worker.ts', 'contract.ts'])
    cpSync(join(app, 'src', name), join(root, 'src', name));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(
    join(root, 'node_modules', '.bin', 'codex'),
    `#!/usr/bin/env node
if(process.argv.includes('sandbox'))process.exit(process.env.FIXTURE_PROBE==='broken'?1:0);
const emit=x=>console.log(JSON.stringify(x));
emit({type:'thread.started',thread_id:'fixture'});
emit({type:'item.completed',item:{type:'file_change',status:'failed',changes:[]}});
emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({humanInput:null,summary:'ok',decisions:[],limitations:[],dependencies:[],browserScenarios:[]})}});
emit({type:'turn.completed',usage:{input_tokens:2,cached_input_tokens:0,output_tokens:1}});
`,
    { mode: 0o755 },
  );
  function worker(probe: string) {
    return spawnSync(process.execPath, [join(root, 'src', 'worker.ts')], {
      cwd: root,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: root, FIXTURE_PROBE: probe },
      input: JSON.stringify({
        role: 'implementation',
        model: { model: 'fixture', effort: 'medium' },
        prompt: 'fixture',
      }),
    });
  }
  const failed = worker('broken');
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stdout, /infrastructure/);
  assert.doesNotMatch(failed.stdout, /"result"/);
  const ok = worker('ok');
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /"result"/);
});
