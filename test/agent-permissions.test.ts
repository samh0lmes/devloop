import test from 'node:test';
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { claudeArgs } from '../src/agent.ts';
import { checkProviderAccess, configSchema, example, resolveModels } from '../src/config.ts';

const request = (role: 'implementation' | 'review') => {
  const cfg = configSchema.parse(example);
  return { model: resolveModels(cfg, cfg.projects.demo, {}).implementation, role, cwd: '/work/tree', prompt: '', schema: z.object({}), signal: AbortSignal.timeout(1000), timeout: 1000 };
};
const settings = (args: string[]) => JSON.parse(args[args.indexOf('--settings') + 1]).permissions.deny as string[];

test('Claude agents are denied the credential files and the Devloop config and state', () => {
  process.env.DEVLOOP_HOME = '/custom/devloop-home';
  try {
    const deny = settings(claudeArgs(request('implementation'), '{}'));
    for (const path of ['.ssh', '.aws', '.config', '.netrc', '.npmrc', '.gnupg'])
      assert.ok(deny.includes('Read(/' + join(homedir(), path) + ')'), path);
    for (const home of [join(homedir(), '.devloop'), '/custom/devloop-home'])
      for (const file of ['config.json*', '**/state.sqlite*'])
        assert.ok(deny.includes('Read(/' + home + '/' + file + ')'), home + file);
    // Run worktrees live under the Devloop home, so the home itself must stay readable.
    assert.ok(!deny.includes('Read(/' + join(homedir(), '.devloop') + '/**)'));
  } finally { delete process.env.DEVLOOP_HOME; }
});

test('Claude implementation arguments omit Bash and scope edit grants to the worktree', () => {
  const args = claudeArgs(request('implementation'), '{}');
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep,Edit,Write');
  const allowed = args[args.indexOf('--allowedTools') + 1].split(',');
  assert.ok(allowed.includes('Edit(//work/tree/**)') && allowed.includes('Write(//work/tree/**)'));
  assert.ok(allowed.every((tool: string) => !/^Bash/.test(tool)));
  const review = claudeArgs(request('review'), '{}');
  assert.equal(review[review.indexOf('--tools') + 1], 'Read,Glob,Grep');
});

test('Codex requires an explicit project acknowledgement including mixed-provider runs', () => {
  const cfg = configSchema.parse(example);
  const p = cfg.projects.demo;
  const models = resolveModels(cfg,p,{implementation:{provider:'claude'},review:{provider:'codex'}});
  assert.throws(() => checkProviderAccess(p,models), /acknowledgeCodexReads/);
  checkProviderAccess({...p,acknowledgeCodexReads:true},models);
  checkProviderAccess(p,resolveModels(cfg,p,{implementation:{provider:'claude'}}));
});

test('Claude intake uses only the configured Linear endpoint and approved read permissions', () => {
  const args = claudeArgs({...request('review'),role:'ticket',linearMcp:'linear'},'{}');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.equal(args[args.indexOf('--tools')+1],'');
  assert.deepEqual(args[args.indexOf('--allowedTools')+1].split(','),['get_issue','list_comments','get_team','list_teams','get_document','RetrieveEntities','DescribeEntityTypes'].map(name=>'mcp__linear__'+name));
});
