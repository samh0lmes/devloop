import { randomUUID } from 'node:crypto';
import { constants, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { reserveBrowser } from './execution.ts';
import { actions, browserRedactor } from './actions.ts';
import { assessBrowserEvidence, browserQAPassed, deferredBrowserScenarios } from './browser-evidence.ts';
import type { Project } from './config.ts';
import { prepareNetwork } from './container.ts';
import { Human } from './contract.ts';
import { bare, checkRepo, ghEnv, git, hostEnv, remoteArgs, work } from './git.ts';
import { pullHead } from './github.ts';
import { withLease } from './leases.ts';
import { command } from './proc.ts';
import type { Run, Store } from './state.ts';

async function hasCommit(repository: string, head: string, signal: AbortSignal) {
  const result = await command('git', ['-C', repository, 'cat-file', '-e', head + '^{commit}'],
    { env: hostEnv(), signal });
  return result.code === 0;
}

async function reuseSetup(r: Run, qa: Run, db: Store, signal: AbortSignal) {
  const cache = qa.p.browser?.isolated?.setupCache;
  if (!cache || r.p.image !== qa.p.image || JSON.stringify(r.p.setup) !== JSON.stringify(qa.p.setup)) return false;
  const setupCompleted = db.db.prepare(`
    SELECT 1 FROM events WHERE ticket=? AND json_extract(payload,'$.event')='completed_stage'
      AND json_extract(payload,'$.previous')='setup' LIMIT 1
  `).get(r.key);
  if (!setupCompleted) return false;
  const source = work(r);
  const target = work(qa);
  for (const input of cache.inputs) {
    const from = join(source, input);
    const to = join(target, input);
    if (!statSync(from, { throwIfNoEntry: false })?.isFile() || !statSync(to, { throwIfNoEntry: false })?.isFile() ||
        realpathSync(from) !== from || realpathSync(to) !== to || !readFileSync(from).equals(readFileSync(to)))
      return false;
  }
  for (const entry of cache.directories) {
    const from = join(source, entry);
    const to = join(target, entry);
    if (!statSync(from, { throwIfNoEntry: false })?.isDirectory() || realpathSync(from) !== from || existsSync(to))
      return false;
    for (const root of [source, target]) {
      const ignored = await command('git', ['check-ignore', '-q', '--', entry + '/'], { cwd: root, signal, env: hostEnv() });
      if (ignored.code !== 0) return false;
    }
    for (let parent = dirname(to); parent !== target; parent = dirname(parent)) {
      if (existsSync(parent) && realpathSync(parent) !== parent) return false;
    }
  }
  for (const entry of cache.directories) {
    const to = join(target, entry);
    mkdirSync(dirname(to), { recursive: true });
    cpSync(join(source, entry), to, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
  }
  return true;
}

export async function rerunBrowserQA(
  r: Run, db: Store, project: Project, signal: AbortSignal, revision?: string,
) {
  if (r.status === 'running' || db.cancelled(r.key))
    throw new Human('Browser QA requires a stopped run.');
  if (project.github.repo.toLowerCase() !== r.p.github.repo.toLowerCase())
    throw new Human('The configured GitHub repository differs from the saved run.');
  if (project.browser?.external || !project.browser?.isolated || !project.browser.flows.length)
    throw new Human('Browser QA reruns require a configured isolated browser flow.');
  const plan = r.review?.browserScenarios;
  if (!r.head || !r.base || !r.ticket || !plan?.length)
    throw new Human('Browser QA needs a prepared run with a saved browser scenario plan.');

  reserveBrowser(r);
  db.save(r, 'browser_iteration', { iteration: r.browserIterations, head: revision ?? r.head });
  const origin = await checkRepo({ ...r, p: project }, signal);
  const source = !revision && r.pr ? 'pull-request' : 'local';
  const head = revision ?? (source === 'pull-request' ? await pullHead(r, signal) : r.head);
  if (!/^[a-f0-9]{40}$/.test(head)) throw new Human('Browser QA requires a full commit SHA.');
  const local = await hasCommit(project.repoPath, head, signal) ? project.repoPath : bare(r);

  const artifacts = join(r.dir, 'artifacts');
  mkdirSync(artifacts, { recursive: true, mode: 0o700 });
  const directory = mkdtempSync(join(artifacts, 'browser-rerun-'));
  const qa: Run = {
    ...r, id: randomUUID(), dir: directory, checkout: undefined, branch: 'browser-qa',
    head, p: { ...project, base: r.p.base }, qaAgent: false,
    deadline: Date.now() + r.limits.commandSeconds * 4000,
    browserEvidence: undefined, qaArtifacts: undefined,
  };
  const redact = browserRedactor(qa.p, qa.project);
  try {
    await git(['clone', '--quiet', '--bare', '--shared', '--', local, bare(qa)], signal);
    if (!await hasCommit(bare(qa), head, signal)) {
      if (source !== 'pull-request') throw new Human('The requested commit is unavailable in the local project or run repository.');
      await git([...remoteArgs, '--git-dir', bare(qa), 'fetch', '--no-tags', origin, 'refs/heads/' + r.branch],
        signal, undefined, ghEnv(r));
      if (await git(['--git-dir', bare(qa), 'rev-parse', 'FETCH_HEAD'], signal) !== head)
        throw new Human('The pull request changed while preparing Browser QA. Run it again for the new commit.');
    }
    await git(['--git-dir', bare(qa), 'worktree', 'add', '--quiet', '-b', qa.branch, work(qa), head], signal);
    const runner = actions(qa, db, signal);
    const leases = join(dirname(db.path), 'leases');
    try {
      if (await reuseSetup(r, qa, db, signal))
        writeFileSync(join(directory, 'setup.log'), 'Reused DevLoop setup with matching dependency inputs.\n', { mode: 0o600 });
      else {
        await withLease(leases, 'network:' + (qa.p.network ?? qa.project), signal, () => prepareNetwork(qa, signal));
        await runner.setup({ browserOnly: true });
      }
      await runner.checks(undefined, { browserOnly: true });
    } catch (error) {
      signal.throwIfAborted();
      if (qa.browserEvidence) throw error;
      const reason = redact((error as Error).message).slice(-1000);
      const evidence = assessBrowserEvidence(head, plan, '', redact, deferredBrowserScenarios(qa));
      evidence.issues.push(reason);
      for (const scenario of evidence.scenarios)
        if (scenario.status === 'unverified') Object.assign(scenario, { status: 'blocked', observed: reason });
      qa.browserEvidence = evidence;
      writeFileSync(join(directory, 'browser.log'), reason, { mode: 0o600 });
    }
    signal.throwIfAborted();
    const evidence = qa.browserEvidence!;
    const result: NonNullable<Run['browserRerun']> = {
      at: new Date().toISOString(), source, passed: browserQAPassed(qa), evidence,
      artifacts: qa.qaArtifacts?.directory ?? directory,
    };
    r.browserRerun = result;
    if (r.head === head && !r.qaAgent) {
      r.browserEvidence = evidence;
      r.qaArtifacts = qa.qaArtifacts;
    }
    if (!db.save(r, 'browser_qa_rerun', { head, source, passed: result.passed, artifacts: result.artifacts }))
      throw new Human('The run was cancelled during Browser QA.');
    return result;
  } finally {
    rmSync(work(qa), { recursive: true, force: true });
    rmSync(bare(qa), { recursive: true, force: true });
  }
}
