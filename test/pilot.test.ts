import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  realpathSync,
  readdirSync,
  lstatSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { configSchema, example, resolveModels } from '../src/config.ts';
import { saveFeedbackImage } from '../src/feedback-image.ts';
import { recordResponse } from '../src/human.ts';
import { actions } from '../src/actions.ts';
import { execute } from '../src/engine.ts';
import { Store, newRun } from '../src/state.ts';
import { chromeInstalled, form, loginServer } from './login-server.ts';
import { agentBrowserTools } from '../src/external-browser.ts';
const SENTINEL = 'SENTINEL-pw-9d41e07b';
const SESSION = 'SESSION-cookie-4b7d90e1';
async function pilot(t: TestContext, browserCase: 'pass' | 'fail' | 'missing' | 'external' | 'bounded', manualQA = false) {
  let site: Awaited<ReturnType<typeof loginServer>> | undefined;
  if (browserCase === 'external') {
    if (!chromeInstalled) return t.skip('Google Chrome is not installed');
    site = await loginServer({ email: 'qa@example.test', password: SENTINEL }, SESSION);
    t.after(() => site!.close());
  }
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
    p = { ...cfg.projects.demo, repoPath: primary, manualQA };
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
      // These cases exercise failures that surface after review; a failure before it is fixed first.
      beforeReview: false,
    },
  ];
  if (browserCase === 'pass') p.checks.push({
    name: 'Dashboard reconciliation', argv: ['node', '-e', 'process.exit(99)'],
  });
  const minimum = browserCase === 'fail' ? 4 : 3;
  const browserScenarios = [{
    id: 'value', steps: 'Read the rendered value', expected: 'The value is at least ' + minimum,
  }];
  const criterion = { id: 'rendered-value', outcome: 'The browser shows a value of at least ' + minimum };
  const reviewedCriterion = { ...criterion, gap: null, verification: [
    { kind: 'browser', name: 'value', assertion: 'The rendered value is at least ' + minimum },
  ] };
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
  if (browserCase === 'external') p.browser = {
    labels: [], paths: [], start: [], flows: [],
    external: {
      remoteRevision: ['git', '--git-dir', remote, 'rev-parse', '{branch}'],
      url: site!.origin, ready: { checkRun: 'Preview deploy', path: '/up', timeoutSeconds: 60 }, prepare: [],
      login: { syntheticAccount: true, email: 'LEAK_EMAIL', password: 'LEAK_PASSWORD', form, defaults: { email: 'qa@example.test', password: SENTINEL } },
    },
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
 const stacked={url:'https://example.invalid/pr/2',title:'DEMO-2 Polish the UI',branch:'contributor/demo-2',
   body:'Stacked on #1. DEMO-1 tracks the underlying change.'};
 if(args[0]==='api'){
   if(args.includes('user'))console.log('fixture');
   else if(args.includes('repos/fixture/main/pulls?state=open&per_page=100')){
     console.log(JSON.stringify(stacked));
     console.log(JSON.stringify({url:'https://example.invalid/pr/10',title:'DEMO-10 Different issue',branch:'contributor/demo-10'}));
     if(pr)console.log(JSON.stringify({url:pr.url,title:${browserCase === 'pass' ? "'Change value'" : "'[DEMO-1] Change value'"},
       branch:${browserCase === 'pass' ? 'pr.branch' : "'contributor/change-value'"}}));
   }
   else if(args.some(x=>x.endsWith('/check-runs'))){
     if(!args.some(x=>x.includes('/commits/'+sha(pr.branch)+'/check-runs')))throw Error('Wrong preview revision');
     console.log(JSON.stringify([{name:'Preview deploy',status:'completed',conclusion:'success'}]));
   }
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
   const body=fs.readFileSync(0,'utf8');
   if(!body.includes('Independent review and verification are pending.')||body.includes('Tested revision'))
     throw Error('Draft must describe pending verification');
   fs.writeFileSync(root+'/pr',JSON.stringify({number:1,url:'https://example.invalid/pr/1',body,state:'OPEN',baseRefName:'main',branch,isCrossRepository:false,isDraft:true,author:{login:'fixture'},assignees:[],reviewRequests:[],latestReviews:[]}));
   process.exit(1);
 }else if(args.includes('--search')){
   console.log(JSON.stringify([stacked]));
 }else if(!pr){
   console.log('[]');
 }else{
   const actual=sha(pr.branch);
   const stale=${browserCase === 'pass'}&&last&&last.head_sha!==actual&&!count('stale-pr-response');
   if(stale)add('stale-pr-response');
   console.log(JSON.stringify([{...pr,headRefOid:stale?last.head_sha:actual}]));
 }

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
   const worker=${JSON.stringify(fileURLToPath(new URL('../src/browser-worker.ts', import.meta.url)))};
   const actual=cmd.map(arg=>arg==='/opt/devloop/src/browser-worker.ts'?worker:arg);
   process.exit(cp.spawnSync(ex,actual,{cwd,stdio:'inherit'}).status??1);
 `,
  );
  file('claude', header + `
 const prompt=fs.readFileSync(0,'utf8');
 const mcpPath=args[args.indexOf('--mcp-config')+1],mcp=fs.readFileSync(mcpPath,'utf8');
 const state=JSON.parse(mcp).mcpServers.playwright.args,stateFile=state[state.indexOf('--storage-state')+1];
 const stateText=fs.existsSync(stateFile)?fs.readFileSync(stateFile,'utf8'):'';
 fs.appendFileSync(root+'/claude-calls',JSON.stringify({args,env:process.env,prompt,mcp,stateFile,stateMode:fs.existsSync(stateFile)?(fs.statSync(stateFile).mode&0o777).toString(8):null,signedIn:stateText.includes(${JSON.stringify(SESSION)})})+'\\n');
 console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,structured_output:{status:'passed',observed:'Signed in and read the value'}}));
 `);
  file('codex', header + `
 const cwd=process.cwd();
 if (args.includes('--version')) { console.log('codex fixture'); process.exit(); }
 if (args[0]==='login') process.exit(0);
 if (args[0]==='mcp') { console.log(JSON.stringify([{name:'linear',enabled:true}])); process.exit(); }
 const prompt=fs.readFileSync(0,'utf8'), isTicket=prompt.startsWith('Read Linear ticket '),
   isReview=!isTicket && args.includes('sandbox_mode=read-only');
 const role=isTicket?'ticket':isReview?'review':'implementation';
 const prior=args.includes('resume')?args[args.indexOf('resume')+1]:undefined;
 const session=prior??require('crypto').randomUUID();
 const emit=o=>console.log(JSON.stringify(o));
 emit({type:'thread.started',thread_id:session});
 const sessionDir=process.env.CODEX_HOME+'/sessions/2026/12/11';
 fs.mkdirSync(sessionDir,{recursive:true});
 const rollout=sessionDir+'/rollout-fixture-'+session+'.jsonl';
 const n=fs.existsSync(rollout)?fs.readFileSync(rollout,'utf8').trim().split('\\n').length+1:1;
 const usage={input_tokens:4,cached_input_tokens:3,output_tokens:2};
 fs.appendFileSync(rollout,JSON.stringify({type:'token_usage_record',timestamp:new Date().toISOString(),payload:{thread_id:session,turn_id:'t'+n,response_id:'r'+n,model:'fixture',usage}})+'\\n');
 let result;
 if(isTicket) {
   if (${browserCase === 'pass'}) {
     if (!args.includes('features.apps=false') || !args.some(arg => arg.startsWith('mcp_servers.linear.enabled_tools=') && arg.includes('RetrieveEntities')))
       throw Error('Missing Linear intake configuration');
     emit({type:'item.completed',item:{type:'mcp_tool_call',status:'completed',server:'linear',tool:'RetrieveEntities',
       result:{structured_content:{entities:[{id:'uuid',type:'Issue',identifier:'DEMO-1',url:'https://linear.app/example-workspace/issue/DEMO-1/change-value',
         comments:{page:{offset:0,count:0,totalCount:0,hasMore:false},items:[]}}]}}}});
   } else for (const tool of ['get_issue','list_comments'])
     emit({type:'item.completed',item:{type:'mcp_tool_call',status:'completed',server:'linear',tool,
       result:{structured_content:tool==='get_issue'?{id:'DEMO-1',url:'https://linear.app/example-workspace/issue/DEMO-1/change-value'}:[]}}});
   result={identifier:'DEMO-1',teamId:null,title:'Change value',description:'Update file',
     url:'https://linear.app/example-workspace/issue/DEMO-1/change-value',labels:[],comments:[],incomplete:null,
     links:[{relation:'blocks',identifier:'DEMO-2',title:'Fixture dependency',description:'LINKED_BODY_ONLY',url:'local'}]};
 } else {
   const image=args.includes('--image')?args[args.indexOf('--image')+1]:undefined;
   if(image&&!fs.existsSync(image))throw Error('Missing feedback attachment');
   fs.appendFileSync(root+'/calls',JSON.stringify({role,session:prior,issuedSession:session,prompt,image})+'\\n');
   if(!isReview){
     const val=fs.readFileSync(cwd+'/value','utf8');if(!prior && val!=='0')throw Error('Started from existing work instead of main');
     fs.writeFileSync(cwd+'/value',prior?String(Number(val)+1):'2');
     result={summary:'Updated value',findingUpdates:prior?[{id:'F1',status:'addressed',evidence:'Value now meets the threshold of three',checks:['real Node assertion']}]:[],acceptanceCriteria:${JSON.stringify([criterion])},decisions:[],limitations:[],humanInput:null,dependencies:[],fileOps:[],browserScenarios:${JSON.stringify(browserScenarios)}};
   }else{
     const pr=JSON.parse(fs.readFileSync(root+'/pr','utf8'));
     const published=cp.execFileSync('git',['--git-dir='+remote,'rev-parse','refs/heads/'+pr.branch],{encoding:'utf8'}).trim();
     const reviewed=cp.execFileSync('git',['rev-parse','HEAD'],{cwd,encoding:'utf8'}).trim();
     if(!pr.isDraft||published!==reviewed||!pr.body.includes(reviewed)||pr.body.includes('Tested revision'))
       throw Error('Review started without a matching unverified draft');
     const fail=fs.readFileSync(cwd+'/value','utf8')==='2';
     const question={kind:'product_decision',question:'Which threshold?',context:'There are two values',example:'Should a value of 2 pass?',recommendation:'Use 3, the minimum in the ticket.',reason:'The threshold determines correctness'};
     result={summary:fail&&!prior?'Need direction':'Reviewed diff',humanQA:[],manualQA:[],acceptanceCriteria:${JSON.stringify([reviewedCriterion])},browserScenarios:${JSON.stringify(browserScenarios)},humanInput:fail&&!prior?question:null,
       findings:fail&&prior?[{kind:'blocking',severity:'high',file:'value',line:1,explanation:'Expected 3',remediation:'Set 3'}]:[],
       // A verification review gives every outstanding blocker an explicit disposition.
       resolved:fail?[]:[...prompt.matchAll(/"id":"(F\\d+)","status":"(?:open|addressed)"/g)].map(m=>({id:m[1],status:'resolved',evidence:'The fix diff corrects it'}))};
   }
 }
 emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(result)}});
 emit({type:'turn.completed',usage:{input_tokens:4*n,cached_input_tokens:3*n,output_tokens:2*n}});
 `);
  const prev = process.env.PATH;
  const previousCodex = process.env.CODEX_HOME;
  process.env.PATH = bin + ':' + prev;
  process.env.CODEX_HOME = join(dir, 'codex');
  process.env.FIXTURE_GITHUB = 'fixture-only';
  t.after(() => {
    process.env.PATH = prev;
    if (previousCodex === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodex;
    delete process.env.FIXTURE_GITHUB;
  });
  const r = newRun(dir, 'demo', 'DEMO-1', p, resolveModels(cfg, p, browserCase === 'external' ? { qa: { provider: 'claude' } } : {}), {
      ...cfg.limits,
      reviews: browserCase === 'bounded' ? 1 : manualQA ? 6 : cfg.limits.reviews,
      infraRetries: 4,
    }),
    db = new Store(join(dir, 'demo'));
  t.after(() => db.db.close());
  r.decisions = [
    { at: 'now', response: 'Use the published date', stage: 'implement' },
  ];
  if (browserCase === 'pass') {
    p.checks.push({ name: 'Native runner check', argv: ['node', '--version'] });
    r.dependencies = [{
      key: 'DEMO-2', scope: 'verification', description: 'DEMO-2 supplies dashboard totals.',
      checks: ['check:Dashboard reconciliation'], blocksProgress: false,
    }, {
      key: 'native', scope: 'verification', verificationMode: 'runner',
      description: 'The agent environment lacks native tools.',
      checks: ['check:Native runner check'], blocksProgress: false,
    }];
  }
  if (browserCase === 'external') {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ projects: { demo: { browser: { external: { login: { defaults: { email: 'qa@example.test', password: SENTINEL } } } } } } }));
    process.env.DEVLOOP_HOME = dir;
    t.after(() => { delete process.env.DEVLOOP_HOME; });
  }
  const sig = new AbortController().signal;
  await execute(r, actions(r, db, sig), db, sig);
  assert.equal(r.status, 'awaiting_human_input', r.reason);
  assert.equal(r.publishedHead, r.head);
  assert.equal(r.pr, 'https://example.invalid/pr/1');
  const initial = JSON.parse(readFileSync(join(dir, 'pr'), 'utf8'));
  assert.equal(initial.isDraft, true);
  assert.match(initial.body, /Independent review and verification are pending/);
  await assert.rejects(actions(r, db, sig).fetch(), /Existing ticket PR: https:\/\/example\.invalid\/pr\/1/);
  initial.body += '\n\nHuman triage notes';
  writeFileSync(join(dir, 'pr'), JSON.stringify(initial));
  recordResponse(r, db, 'Three is the threshold.');
  await execute(r, actions(r, db, sig), db, sig);
  if (browserCase === 'missing') {
    assert.equal(r.status, 'blocked', r.reason);
    assert.match(r.reason, /rendered-value \(unverified\)/);
    assert.equal(r.browserEvidence?.scenarios[0].status, 'unverified');
    assert.equal(JSON.parse(readFileSync(join(dir, 'pr'), 'utf8')).isDraft, true);
    return;
  }
  if (manualQA) {
    assert.equal(r.status, 'awaiting_manual_qa', r.reason);
    assert.equal(JSON.parse(readFileSync(join(dir, 'pr'), 'utf8')).isDraft, true);
    assert.equal(existsSync(join(dir, 'notifications')), false);
    const head = r.head;
    const usageBefore = r.tokens;
    const session = r.session;
    const branch = r.branch;
    const oldWork = r.dir;
    const saved = db.load(r.key)!;
    assert.equal(saved.status, 'awaiting_manual_qa');
    recordResponse(saved, db, 'After manual QA, increase the fixture value.', true);
    const image = join(dir, 'qa-note.png');
    writeFileSync(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBKsAAAAASUVORK5CYII=', 'base64'));
    const savedImage = saveFeedbackImage(image, saved.dir);
    saved.feedbackImage = savedImage;
    db.save(saved, 'manual_feedback');
    await execute(saved, actions(saved, db, sig), db, sig);
    assert.equal(saved.status, 'awaiting_manual_qa', saved.reason);
    assert.notEqual(saved.head, head);
    assert.equal(saved.session, session);
    const followups = readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').map(value => JSON.parse(value));
    assert.ok(followups.some(call => call.image === savedImage && call.session === session));
    assert.equal(saved.feedbackImage, undefined);
    assert.equal(saved.branch, branch);
    assert.equal(saved.dir, oldWork);
    assert.equal(saved.pr, r.pr);
    assert.equal(saved.browserEvidence?.head, saved.head);
    assert.ok(saved.tokens > usageBefore);
    assert.equal(JSON.parse(readFileSync(join(dir, 'pr'), 'utf8')).isDraft, true);
    assert.equal(readFileSync(join(dir, 'publications'), 'utf8'), '1');
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ ...cfg, projects: { demo: p } }), { mode: 0o600 });
    execFileSync(process.execPath, [fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'approve', saved.key, '--project', 'demo'],
      { env: { ...process.env, DEVLOOP_HOME: dir } });
    const approved = db.load(saved.key)!;
    assert.equal(approved.status, 'done', approved.reason);
    assert.equal(approved.manualApproval, saved.head);
    assert.equal(JSON.parse(readFileSync(join(dir, 'pr'), 'utf8')).isDraft, false);
    assert.equal(readFileSync(join(dir, 'notifications'), 'utf8'), '1');
    return;
  }
  assert.equal(r.status, 'done', r.reason);
  assert.equal(r.base, g(['rev-parse', 'main']));
  assert.equal(r.reviewerRequested, 'contributor');
  assert.equal(readFileSync(join(dir, 'notifications'), 'utf8'), '1');
  assert.equal(r.ci?.head, r.head);
  assert.equal(r.ci?.conclusion, 'success');
  assert.equal(r.browserEvidence?.head, r.head);
  if (browserCase === 'external') {
    assert.equal(r.browserEvidence?.scenarios[0].observed, 'Signed in and read the value');
    const calls = readFileSync(join(dir, 'claude-calls'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(calls.length >= 1);
    for (const call of calls) {
      // The agent gets a browser that is already signed in, and neither the password nor the session value.
      for (const secret of [SENTINEL, SESSION]) assert.ok(!JSON.stringify(call).includes(secret), 'secret reached the agent process');
      assert.equal(call.signedIn, true);
      assert.equal(call.stateMode, '600');
      assert.match(call.prompt, /already signed in/);
      assert.deepEqual(call.args[call.args.indexOf('--allowedTools') + 1].split(','), agentBrowserTools);
      assert.ok(!call.args.join(' ').match(/evaluate|network|console|run_code|file_upload/));
      assert.equal(existsSync(call.stateFile), false, 'session file left behind');
    }
    const leaks: string[] = [];
    const scan = (path: string) => {
      for (const name of readdirSync(path)) {
        if (['primary', 'remote.git', 'bin', 'claude-calls', 'codex', 'config.json'].includes(name) || name.startsWith('state.sqlite')) continue;
        const full = join(path, name);
        if (lstatSync(full).isDirectory()) scan(full);
        else if ([SENTINEL, SESSION].some((secret) => readFileSync(full).includes(secret))) leaks.push(full);
      }
    };
    scan(dir);
    assert.deepEqual(leaks, [], 'sentinel found in files');
    const events = db.db.prepare('SELECT payload FROM events').all().map((row) => String(row.payload));
    assert.equal(events.filter((payload) => [SENTINEL, SESSION].some((secret) => payload.includes(secret))).length, 0, 'secret found in events');
    assert.equal(db.db.prepare('SELECT count(*) AS n FROM runs WHERE data LIKE ?').get('%' + SENTINEL + '%')?.n, 0, 'sentinel found in run snapshot');
    assert.ok(![SENTINEL, SESSION].some((secret) => JSON.parse(readFileSync(join(dir, 'pr'), 'utf8')).body.includes(secret)));
    return;
  }
  if (browserCase === 'bounded') {
    assert.equal(r.rounds, 1);
    assert.equal(r.fixIterations, 1);
    assert.equal(r.findings?.[0].status, 'addressed');
    assert.equal(r.approval, undefined);
    assert.equal(r.verified, r.head);
    const pr = JSON.parse(readFileSync(join(dir, 'pr'), 'utf8'));
    assert.equal(pr.isDraft, false);
    assert.match(pr.body, /Final fixes validated without a further independent review/);
    assert.doesNotMatch(pr.body, /Static review/);
    return;
  }
  assert.equal(r.browserEvidence?.scenarios[0].observed, 'Fixture value 4');
  const final = JSON.parse(readFileSync(join(dir, 'pr'), 'utf8'));
  assert.match(final.body, /Passed: \d+ passed/);
  assert.match(final.body, /Human triage notes/);
  assert.doesNotMatch(final.body, /Independent review and verification are pending/);
  assert.equal(r.publishedHead, r.verified);
  if (browserCase === 'pass') {
    const summary = JSON.parse(readFileSync(join(dir, 'pr'), 'utf8')).body;
    assert.equal(readFileSync(join(dir, 'stale-pr-response'), 'utf8'), '1');
    assert.doesNotMatch(summary, /Known issues|Merge blocker|devloop-section:issues/);
    assert.match(summary, /Dashboard reconciliation — skipped/);
    assert.match(summary, /Native runner check — passed/);
    assert.doesNotMatch(summary, /agent environment lacks native tools/);
  }
  if (browserCase === 'fail') {
    const failed = db.logs(r.key).map((row) => JSON.parse(String(row.payload)))
      .find((e) => e.event === 'checks' && e.results.some((c: { exit: number }) => c.exit === 1));
    assert.ok(failed);
    assert.notEqual(failed.head, r.head);
    assert.equal(db.completedReviews(r).at(-1)?.head, r.head);
  }
  assert.equal(r.rounds, 3);
  assert.equal(r.tokens, 48);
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
  assert.equal(clarification.session, calls[1].issuedSession);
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
  assert.match(calls[3].prompt, /verification round/);
  assert.match(calls[3].prompt, /\n-2\n[\s\S]*\n\+3/);
  assert.doesNotMatch(calls[3].prompt, /\n-0\n/);
  assert.equal(calls[2].session, calls[0].issuedSession);
  assert.notEqual(calls[1].issuedSession, calls[3].issuedSession);
  assert.equal(r.approval, r.verified);
}

test('local pilot starts at base, fixes review and CI failures, recovers lost responses and requests review once',
  (t) => pilot(t, 'pass'));
test('pilot routes a failed browser scenario from a zero-exit flow through a fix and fresh review',
  (t) => pilot(t, 'fail'));
test('pilot holds a draft when a zero-exit flow supplies no scenario observation',
  (t) => pilot(t, 'missing'));

test('external browser QA never persists the login password in files, events or the PR description',
  (t) => pilot(t, 'external'));
test('manual QA feedback resumes the same agent, branch and draft before approval',
  (t) => pilot(t, 'fail', true));
test('one review and a validated fix reach PR handoff without independent approval of the fix', t => pilot(t, 'bounded'));
