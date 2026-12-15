import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { rerunBrowserQA } from '../src/browser-rerun.ts';
import { configSchema, example, resolveModels } from '../src/config.ts';
import { newRun, Store } from '../src/state.ts';
import { work } from '../src/git.ts';

test('browser rerun verifies the open PR head while preserving a paused workflow', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'devloop-browser-rerun-')));
  const repo = join(root, 'app');
  const previousPath = process.env.PATH;
  const db = new Store(join(root, 'demo'));
  t.after(() => {
    process.env.PATH = previousPath;
    db.db.close();
    rmSync(root, { force: true, recursive: true });
  });
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c',
    'user.email=test@example.test', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('remote', 'add', 'origin', 'https://github.com/example-org/example-app.git');
  writeFileSync(join(repo, 'revision.txt'), 'PR base');
  writeFileSync(join(repo, '.gitignore'), '/dependencies/\n');
  writeFileSync(join(repo, 'lockfile'), 'Pinned dependency versions');
  git('add', '.gitignore', 'revision.txt', 'lockfile');
  git('commit', '-qm', 'Base');
  const base = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'revision.txt'), 'Published PR head');
  git('commit', '-qam', 'Current PR head');
  const head = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'revision.txt'), 'Uncommitted local changes');
  const cfg = configSchema.parse(example);
  const project = cfg.projects.demo;
  project.repoPath = repo;
  project.setup = [['install-dependencies']];
  project.checkEnv = { DATABASE_URL: 'DEVLOOP_TEST_UNSET_REGULAR_DATABASE_URL' };
  project.browser = {
    paths: [], labels: [], start: [], flows: [['node', 'flow.cjs']],
    isolated: {
      services: [{ image: 'postgres:16', port: 5432 }],
      setupCache: { directories: ['dependencies'], inputs: ['lockfile'] },
    },
  };
  const run = newRun(root, 'demo', 'DEMO-1', project, resolveModels(cfg, project, {}), cfg.limits);
  run.base = run.head = run.approval = base;
  run.status = 'awaiting_human_input';
  run.stage = 'implement';
  run.pr = 'https://github.com/example-org/example-app/pull/1';
  run.ticket = { identifier: run.key, title: 'Verify the PR', description: '', links: [], comments: [], url: '', labels: [] };
  run.review = {
    summary: 'Reviewed', findings: [], humanQA: [],
    browserScenarios: [{ id: 'dashboard', steps: 'Open the dashboard.', expected: 'The dashboard is visible.' }],
  };
  db.save(run, 'test_fixture');
  const pr = { url: run.pr, state: 'OPEN', isCrossRepository: false, baseRefName: project.base, headRefOid: head,
    body: '<!-- devloop-run:' + run.id + ' -->' };
  writeFileSync(join(root, 'gh'), '#!/usr/bin/env node\nconsole.log(' + JSON.stringify(JSON.stringify([pr])) + ');\n', { mode: 0o755 });
  writeFileSync(join(root, 'docker'), `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'network') console.log('bridge');
if (args.includes('/opt/devloop/src/browser-worker.ts')) {
  const cwd = args[args.indexOf('-w') + 1];
  if (require('node:fs').readFileSync(cwd + '/revision.txt', 'utf8') !== 'Published PR head') process.exit(5);
  console.log('DEVLOOP_QA ' + JSON.stringify({
    id: 'dashboard', status: 'passed', observed: 'Dashboard was visible on the published PR head.',
  }));
}
`, { mode: 0o755 });
  process.env.PATH = root + ':' + previousPath;

  const result = await rerunBrowserQA(run, db, project, AbortSignal.timeout(10000));
  assert.equal(result.passed, true);
  assert.equal(result.evidence.head, head);
  assert.equal(result.source, 'pull-request');
  assert.ok(existsSync(join(result.artifacts!, 'verification.json')));
  const saved = db.load(run.key)!;
  assert.equal(saved.head, base);
  assert.equal(saved.approval, base);
  assert.equal(saved.status, 'awaiting_human_input');
  assert.equal(saved.browserEvidence, undefined);
  assert.equal(saved.browserRerun?.evidence.head, head);
  assert.equal(readFileSync(join(repo, 'revision.txt'), 'utf8'), 'Uncommitted local changes');

  execFileSync('git', ['clone', '--quiet', '--', repo, work(run)]);
  mkdirSync(join(work(run), 'dependencies'));
  writeFileSync(join(work(run), 'dependencies', 'installed'), 'Cached dependency');
  db.save(run, 'completed_stage', { previous: 'setup' });
  const reused = await rerunBrowserQA(run, db, project, AbortSignal.timeout(10000));
  assert.equal(reused.passed, true);
  assert.match(readFileSync(join(dirname(reused.artifacts!), '..', 'setup.log'), 'utf8'), /Reused DevLoop setup/);

  writeFileSync(join(work(run), 'lockfile'), 'Different dependency versions');
  const refreshed = await rerunBrowserQA(run, db, project, AbortSignal.timeout(10000));
  assert.equal(refreshed.passed, true);
  assert.equal(existsSync(join(dirname(refreshed.artifacts!), '..', 'setup.log')), false);
});
