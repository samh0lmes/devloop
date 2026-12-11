import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  realpathSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { configSchema, example, resolveModels } from '../src/config.ts';
import { recordResponse } from '../src/human.ts';
import { actions } from '../src/actions.ts';
import { execute } from '../src/engine.ts';
import { Store, newRun } from '../src/state.ts';
async function pilot(t: TestContext, browserCase: 'pass' | 'fail' | 'missing') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'devloop-pilot-')));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const primary = join(dir, 'primary'),
    remote = join(dir, 'remote.git'),
    bin = join(dir, 'bin');
  mkdirSync(primary);
  mkdirSync(bin);
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const g = (args: string[]) =>
    execFileSync(
      realGit,
      ['-c', 'user.name=fixture', '-c', 'user.email=f@test.invalid', ...args],
      { cwd: primary, encoding: 'utf8' },
    ).trim();
  g(['init', '-q', '-b', 'main']);
  writeFileSync(join(primary, 'value'), '0');
  g(['add', '.']);
  g(['commit', '-qm', 'base']);
  g(['checkout', '-qb', 'contributor/demo-1']);
  writeFileSync(join(primary, 'value'), '1');
  g(['commit', '-qam', 'existing implementation']);
  const original = g(['rev-parse', 'HEAD']);
  g(['clone', '-q', '--bare', primary, remote]);
  g(['checkout', '-q', 'main']);
  const cfg = configSchema.parse(example),
    p = { ...cfg.projects.demo, repoPath: primary };
  p.github = {
    repo: 'fixture/main',
    account: 'fixture',
    tokenEnv: 'FIXTURE_GITHUB',
    workflow: 'lint_and_tests.yml',
    reviewer: 'contributor',
  };
  p.checks = [
    {
      name: 'real Node assertion',
      argv: [
        'node',
        '-e',
        "if(Number(require('fs').readFileSync('value','utf8'))<3)process.exit(1)",
      ],
    },
  ];
  const minimum = browserCase === 'fail' ? 4 : 3;
  const browserScenarios = [{
    id: 'value', steps: 'Read the rendered value', expected: 'The value is at least ' + minimum,
  }];
  p.browser = {
    labels: [],
    paths: [],
    start: [],
    flows: [['node', '-e', `
      const [scenario] = JSON.parse(process.env.DEVLOOP_QA_SCENARIOS);
      const value = Number(require('fs').readFileSync('value','utf8'));
      const status = value >= ${minimum} ? 'passed' : 'failed';
      if (${browserCase === 'missing'}) process.exit(0);
      console.log('DEVLOOP_QA ' + JSON.stringify({ id: scenario.id, status, observed: 'Fixture value ' + value }));
    `]],
  };
  g(['remote', 'add', 'origin', 'https://github.com/fixture/main.git']);
  const file = (name: string, source: string) =>
    writeFileSync(join(bin, name), '#!/usr/bin/env node\n' + source, {
      mode: 0o755,
    });
  const header = `const fs=require('fs'),cp=require('child_process');const args=process.argv.slice(2),root=${JSON.stringify(dir)},remote=root+'/remote.git';`;
  file(
    'git',
    header +
      `const v=cp.spawnSync(${JSON.stringify(realGit)},args.map(a=>a==='https://github.com/fixture/main.git'?remote:a),{stdio:'inherit'});process.exit(v.status??1);`,
  );
  file(
    'gh',
    header +
      `
 const pr=fs.existsSync(root+'/pr')?JSON.parse(fs.readFileSync(root+'/pr')):null;
 const save=()=>fs.writeFileSync(root+'/pr',JSON.stringify(pr));
 const sha=b=>cp.execFileSync(${JSON.stringify(realGit)},['--git-dir',remote,'rev-parse',b],{encoding:'utf8'}).trim();
 const count=f=>fs.existsSync(root+'/'+f)?fs.readFileSync(root+'/'+f,'utf8').length:0;
 const add=f=>fs.appendFileSync(root+'/'+f,'1');
 const runs=fs.existsSync(root+'/runs')?JSON.parse(fs.readFileSync(root+'/runs')):[];
 const last=runs.at(-1);
 if(args[0]==='api'){
   if(args.includes('user'))console.log('fixture');
   else if(args.some(x=>x.endsWith('/dispatches'))){
     if(!pr.isDraft)throw Error('Early handoff');const head=sha(pr.branch);
     const run={id:runs.length+1,head_sha:head,head_branch:pr.branch,event:'workflow_dispatch',path:'.github/workflows/lint_and_tests.yml',status:'completed',conclusion:runs.length||${browserCase !== 'pass'}?'success':'failure',html_url:'https://example.invalid/actions/'+head};
     runs.push(run);fs.writeFileSync(root+'/runs',JSON.stringify(runs));
     if(runs.length===1)process.exit(1); // Accepted dispatch, lost response.
     console.log(JSON.stringify({workflow_run_id:run.id}));
   }else if(args.some(x=>x.includes('/runs?branch=')))console.log(JSON.stringify({workflow_runs:[last]}));
   else if(args.some(x=>x.includes('/jobs?')))console.log(JSON.stringify({jobs:[{name:'lint',conclusion:'failure'}]}));
   else if(args.some(x=>x.includes('/actions/runs/')))console.log(JSON.stringify(last));
   else if(args.some(x=>x.includes('/reviews?')))console.log('');
   else if(args.some(x=>x.endsWith('/requested_reviewers'))){
     if(pr.isDraft||last.conclusion!=='success'||last.head_sha!==sha(pr.branch)||JSON.parse(fs.readFileSync(0)).reviewers[0]!=='contributor')throw Error('Early or wrong reviewer');
     add('notifications');pr.reviewRequests=[{login:'contributor'}];save();process.exit(1); // Accepted request, lost response.
   }else if(args.includes('PATCH')){pr.body=JSON.parse(fs.readFileSync(0)).body;save();}
   else process.exit(2);
 }else if(args[1]==='ready'){
   if(last.conclusion!=='success'||last.head_sha!==sha(pr.branch))throw Error('Early ready');pr.isDraft=false;save();
 }else if(args[1]==='create'){
   if(!args.includes('--draft'))throw Error('Expected draft');
   const branch=args[args.indexOf('--head')+1];add('publications');
   fs.writeFileSync(root+'/pr',JSON.stringify({number:1,url:'https://example.invalid/pr/1',body:fs.readFileSync(0,'utf8'),state:'OPEN',baseRefName:'main',branch,isCrossRepository:false,isDraft:true,author:{login:'fixture'},assignees:[],reviewRequests:[],latestReviews:[]}));
   process.exit(1);
 }else console.log(JSON.stringify(pr?[{...pr,headRefOid:sha(pr.branch)}]:[]));

 `,
  );
  file(
    'docker',
    header +
      `
 if(args[0]==='network'){console.log('bridge');process.exit(0);}
 if(args[0]==='ps'||args[0]==='rm')process.exit(0);
 const at=args.indexOf('--entrypoint'),ex=args[at+1],cmd=args.slice(at+3),cwd=args[args.indexOf('-w')+1];
 const mounts=args.filter(a=>a.startsWith('type=bind,'));
 if(mounts.some(a=>a.includes('/primary')||a.includes('state.sqlite')))throw Error('Isolation violation');
 if(args.includes('GH_TOKEN')||args.includes('DEMO_LINEAR_TOKEN'))throw Error('Leaked host credential');
 if(cmd.includes('catalog')){console.log(JSON.stringify({catalog:[{model:'gpt-6.2-sol',supportedReasoningEfforts:[{reasoningEffort:'medium'}]}]}));}
 else if(ex.endsWith('/.bin/codex') && cmd.includes('sandbox_mode=read-only')){process.exit(mounts.some(x=>x.endsWith('dst='+cwd+',readonly'))?0:1);}
 else if(cmd.includes('devloop-check')){process.exit(cp.spawnSync('/bin/sh',['-ec',cmd.at(-1)],{cwd,stdio:'inherit'}).status??1);}
 else if(cmd.includes('/opt/devloop/src/worker.ts')){
   const req=JSON.parse(fs.readFileSync(0,'utf8')),isReview=req.role==='review';
   fs.appendFileSync(root+'/calls',JSON.stringify({role:req.role,session:req.threadId,prompt:req.prompt,mounts})+'\\n');

   const emit=o=>console.log(JSON.stringify(o));
   const sessionDir=mounts.find(m=>m.includes(',dst=/codex')).split(',')[1].slice(4);
   const session=isReview?'review-'+sessionDir.split('/').at(-1):'implementation';
   if(isReview && req.threadId && req.threadId!==session)throw Error('Reviewer inherited an unrelated session');
   emit({session});
   const rollout=sessionDir+'/sessions/rollout.jsonl';
   fs.mkdirSync(sessionDir+'/sessions',{recursive:true});
   const n=fs.existsSync(rollout)?fs.readFileSync(rollout,'utf8').trim().split('\\n').length+1:1;
   const usage={input_tokens:4,cached_input_tokens:3,output_tokens:2};
   fs.appendFileSync(rollout,JSON.stringify({type:'token_usage_record',timestamp:new Date().toISOString(),payload:{thread_id:session,turn_id:'t'+n,response_id:'r'+n,model:req.model.model,usage}})+'\\n');
   emit({usage:{input_tokens:4*n,cached_input_tokens:3*n,output_tokens:2*n}});
   if(!isReview){
     const val=fs.readFileSync(cwd+'/value','utf8');if(!req.threadId && val!=='0')throw Error('Started from existing work instead of main');
     fs.writeFileSync(cwd+'/value',req.threadId?String(Number(val)+1):'2');
     emit({result:{summary:'Updated value',decisions:[],limitations:[],browserScenarios:${JSON.stringify(browserScenarios)}}});
   }else{
     const fail=fs.readFileSync(cwd+'/value','utf8')==='2';
     if(fail && !req.threadId) emit({result:{summary:'Need direction',humanQA:[],findings:[],humanInput:{kind:'product_decision',question:'Which threshold?',context:'There are two values',example:'Should a value of 2 pass?',recommendation:'Use 3, the minimum in the ticket.',reason:'The threshold determines correctness'}}});
     else emit({result:{summary:'Reviewed diff',humanQA:[],browserScenarios:${JSON.stringify(browserScenarios)},findings:fail?[{kind:'blocking',severity:'high',file:'value',line:1,explanation:'Expected 3',remediation:'Set 3'}]:[]}});
   }
 }else{
   const worker=${JSON.stringify(fileURLToPath(new URL('../src/browser-worker.ts', import.meta.url)))};
   const actual=cmd.map(arg=>arg==='/opt/devloop/src/browser-worker.ts'?worker:arg);
   process.exit(cp.spawnSync(ex,actual,{cwd,stdio:'inherit'}).status??1);
 }
 `,
  );
  const prev = process.env.PATH;
  process.env.PATH = bin + ':' + prev;
  for (const k of ['FIXTURE_GITHUB', p.linear.authEnv, 'DEMO_CODEX_KEY'])
    process.env[k] = 'fixture-only';
  t.after(() => {
    process.env.PATH = prev;
    for (const k of ['FIXTURE_GITHUB', p.linear.authEnv, 'DEMO_CODEX_KEY'])
      delete process.env[k];
  });
  t.mock.method(
    globalThis,
    'fetch',
    async (_: unknown, opts: { body: string }) => {
      const { query } = JSON.parse(opts.body);
      const page = { nodes: [], pageInfo: { hasNextPage: false } };
      const issue = {
        identifier: 'DEMO-1',
        team: { id: p.linear.teamIds[0] },
        title: 'Change value',
        url: 'https://example.invalid/t/1',
        description: 'Update file',
        branchName: 'contributor/demo-1',
        labels: page,
        documents: page,
        attachments: page,
        comments: page,
        relations: {
          ...page,
          nodes: [
            {
              type: 'blocks',
              relatedIssue: {
                identifier: 'DEMO-2',
                title: 'Fixture dependency',
                team: { id: p.linear.teamIds[0] },
                description: 'LINKED_BODY_ONLY',
                url: 'local',
              },
            },
          ],
        },
        inverseRelations: page,
      };
      assert.match(query, /organization/);
      return Response.json({
        data: { organization: { id: p.linear.workspaceId }, issue },
      });
    },
  );
  const r = newRun(dir, 'demo', 'DEMO-1', p, resolveModels(cfg, p, {}), {
      ...cfg.limits,
      infraRetries: 4,
    }),
    db = new Store(join(dir, 'demo'));
  t.after(() => db.db.close());
  r.decisions = [
    { at: 'now', response: 'Use the published date', stage: 'implement' },
  ];
  const sig = new AbortController().signal;
  await execute(r, actions(r, db, sig), db, sig);
  assert.equal(r.status, 'awaiting_human_input', r.reason);
  recordResponse(r, db, 'Three is the threshold.');
  await execute(r, actions(r, db, sig), db, sig);
  if (browserCase === 'missing') {
    assert.equal(r.status, 'blocked', r.reason);
    assert.match(r.reason, /Browser QA is unverified/);
    assert.equal(r.browserEvidence?.scenarios[0].status, 'unverified');
    assert.equal(JSON.parse(readFileSync(join(dir, 'pr'), 'utf8')).isDraft, true);
    return;
  }
  assert.equal(r.status, 'done', r.reason);
  assert.equal(r.base, g(['rev-parse', 'main']));
  assert.equal(r.reviewerRequested, 'contributor');
  assert.equal(readFileSync(join(dir, 'notifications'), 'utf8'), '1');
  assert.equal(r.ci?.head, r.head);
  assert.equal(r.ci?.conclusion, 'success');
  assert.equal(r.browserEvidence?.head, r.head);
  assert.equal(r.browserEvidence?.scenarios[0].observed, 'Fixture value 4');
  assert.match(JSON.parse(readFileSync(join(dir, 'pr'), 'utf8')).body, /All required browser scenarios passed/);
  if (browserCase === 'fail') {
    const failed = db.logs(r.key).map((row) => JSON.parse(String(row.payload)))
      .find((e) => e.event === 'checks' && e.results.some((c: { exit: number }) => c.exit === 1));
    assert.ok(failed);
    assert.notEqual(failed.head, r.head);
    assert.equal(db.completedReviews(r).at(-1)?.head, r.head);
  }
  assert.equal(r.rounds, 3);
  assert.equal(r.tokens, 42);
  assert.equal(r.pr, 'https://example.invalid/pr/1');
  assert.equal(readFileSync(join(dir, 'publications'), 'utf8'), '1');
  assert.equal(g(['rev-parse', 'contributor/demo-1']), original);
  assert.equal(readFileSync(join(primary, 'value'), 'utf8'), '0');
  const calls = readFileSync(join(dir, 'calls'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  const [clarification] = calls.splice(2, 1);
  assert.equal(clarification.role, 'review');
  assert.equal(clarification.session, 'review-review-2');
  assert.match(clarification.prompt, /Three is the threshold/);
  assert.doesNotMatch(clarification.prompt, /Update file/);
  assert.match(calls[2].prompt, /Three is the threshold/);
  assert.equal(calls[3].session, undefined);
  assert.deepEqual(
    calls.map((x) => x.role),
    [
      'implementation',
      'review',
      'implementation',
      'review',
      'implementation',
      'review',
    ],
  );
  assert.match(calls[0].prompt, /Use the published date/);
  assert.doesNotMatch(calls[2].prompt, /Use the published date/);
  assert.ok(
    calls
      .filter((c) => c.role === 'review')
      .every((c) => c.prompt.includes('Use the published date')),
  );
  assert.match(calls[0].prompt, /Update file/);
  assert.match(calls[0].prompt, /Fixture dependency/);
  assert.ok(calls.every((c) => !c.prompt.includes('LINKED_BODY_ONLY')));
  assert.equal(
    readFileSync(join(r.dir, 'ticket-context', 'related-1.txt'), 'utf8'),
    'LINKED_BODY_ONLY',
  );
  assert.match(calls[1].prompt, /Review the entire change/);
  assert.doesNotMatch(calls[1].prompt, /write ticket-specific assertions/);
  assert.doesNotMatch(calls[2].prompt, /Update file|Fixture dependency/);
  assert.match(calls[2].prompt, /Expected 3/);
  assert.match(calls[3].prompt, /previous findings/);
  assert.match(calls[3].prompt, /\n-2\n[\s\S]*\n\+3/);
  assert.doesNotMatch(calls[3].prompt, /\n-0\n/);
  assert.equal(calls[2].session, 'implementation');
  assert.notDeepEqual(calls[1].mounts, calls[3].mounts);
  assert.equal(r.approval, r.verified);
}

test('local pilot starts at base, fixes review and CI failures, recovers lost responses and requests review once',
  (t) => pilot(t, 'pass'));
test('pilot routes a failed browser scenario from a zero-exit flow through a fix and fresh review',
  (t) => pilot(t, 'fail'));
test('pilot holds a draft when a zero-exit flow supplies no scenario observation',
  (t) => pilot(t, 'missing'));
