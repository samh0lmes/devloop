#!/usr/bin/env node
import { deferVerification } from './acceptance.ts';
import { show, controlVersion } from './status.ts';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { fork } from 'node:child_process';
import { continueToHandoff, recoverFixes, executionFlags, executionPlan, executionProject, resolveExecution, runExecution } from './execution.ts';
import { parseArgs } from 'node:util';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import {
  agentProvider, checkProviderAccess,
  configSchema,
  effort,
  example,
  selectProject,
  resolveModels,
  runLimits,
  provisionalLimits,
  safeName,
  provider,
  stageNames,
  modelOverrides,
  ticketKey,
} from './config.ts';
import { Store, newRun } from './state.ts';
import { recordResponse } from './human.ts';
import { answerVerification, recoverRepeatedDeferral } from './decisions.ts';
import { Human, Infrastructure } from './contract.ts';
import { clean } from './git.ts';
import { rebaseRun } from './rebase.ts';
import { addressReviews } from './reviews.ts';
import { sweep } from './container.ts';
import { reconcile, threshold } from './usage.ts';
import { execute, findingAttemptStop } from './engine.ts';
import { doctor } from './doctor.ts';
import { runMetrics } from './metrics.ts';
import { actions, checkImplementationRunner } from './actions.ts';
import { browserQAPassed } from './browser-evidence.ts';
import { rerunBrowserQA } from './browser-rerun.ts';
import { executionSlot, tryLease } from './leases.ts';
import { assertRunPaths, privateHome, removeTemporaryRunFiles } from './local-paths.ts';
import { privateJSON, protectProject, redact } from './redact.ts';
import { handoff } from './github.ts';
import { publishScreenshots } from './qa-artifacts.ts';
import { saveFeedbackImage } from './feedback-image.ts';
import { interactiveAgent, openEditor, openTerminal, startWorkspace, stopWorkspace, workspacePath, workspaceAgentActive, workspaceSession } from './workspace.ts';
process.umask(0o077);
const usage = `devloop init [--project NAME]
devloop ui [--port PORT] [--foreground]
devloop pause TICKET
devloop complete TICKET --confirm [--project NAME]
devloop approve TICKET [--project NAME]
devloop skip-browser-qa TICKET [--project NAME]
devloop browser-qa TICKET [--revision SHA] [--project NAME]
devloop workspace-start|workspace-stop|workspace-restart TICKET [--project NAME]
devloop open-editor|open-terminal|resume-agent TICKET [--project NAME]
devloop budget TICKET --limit NAME=VALUE
devloop doctor --project NAME [--linear-ticket TICKET]
devloop doctor TICKET [--project NAME]
devloop run --project NAME --task "Describe the work" [--provider codex|claude]
devloop run TICKET [--project NAME] [--base BRANCH] [--model ALIAS] [--effort LEVEL] [--review-model ALIAS] [--review-effort LEVEL]
devloop status [TICKET] [--project NAME]
devloop usage|metrics|logs|resume|cancel TICKET [--project NAME]
devloop rebase TICKET [--project NAME] [--patch FILE --patch-base SHA]
devloop address-reviews TICKET [--project NAME]
devloop publish-screenshots TICKET --revision SHA --confirm [--project NAME]
devloop delete TICKET --confirm [--project NAME]
devloop respond TICKET "RESPONSE" [--stage implement] [--resume [--limit NAME=VALUE]]
devloop retry TICKET --stage STAGE [--project NAME] [--continue-to-handoff | --max-fixes TOTAL | --revalidate-fixes --revision SHA | --defer-verification --revision SHA] [--token-budget TOTAL] [--extend-minutes N]
run accepts --preset lightweight|standard|high-assurance, --execution "Run DevLoop ...",
--max-reviews N, --max-fixes N, --[no-]browser-qa, --max-browser-iterations N,
--[no-]tests, --test-scope relevant|all and --[no-]optional-validation.
run, resume and retry accept repeated --limit NAME=VALUE overrides.
Set --provider, --model and --effort for implementation. Prefix these with
review-, remediation- or qa- for the other stages. Use --scripted-qa to skip QA agent assessment.
run, resume, retry and browser-qa run in the background. Add --foreground to wait in this terminal.
DEVLOOP_HOME selects the configuration and state directory (default ~/.devloop).`;
type LaunchReply = { started: string } | { error: string };

function launch(): Promise<string> {
  return new Promise((resolve, reject) => {
    const worker = fork(
      new URL(import.meta.url),
      ['--foreground', ...process.argv.slice(2)],
      {
        detached: true,
        execArgv: [],
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      },
    );
    worker.once('error', reject);
    worker.once('exit', (code, signal) =>
      reject(Error('Worker exited during startup: ' + (signal ?? code))),
    );
    worker.once('disconnect', () =>
      reject(Error('Worker disconnected during startup')),
    );
    worker.once('message', (reply: LaunchReply) => {
      worker.unref();
      if ('error' in reply) reject(Error(reply.error));
      else resolve(reply.started);
    });
  });
}

function notifyLauncher(reply: LaunchReply) {
  if (process.connected && process.send) {
    process.send(reply, () => {
      if (process.connected) process.disconnect!();
    });
  }
}

async function main() {
  const {
    values: v,
    positionals: [commandName, target, ...rest],
  } = parseArgs({
    allowPositionals: true,
    options: {
      ...executionFlags,
      port: { type: 'string' },
      'if-version': { type: 'string' },
      'feedback-image': { type: 'string' },
      limit: { type: 'string', multiple: true },
      resume: { type: 'boolean' },
      project: { type: 'string' },
      model: { type: 'string' },
      effort: { type: 'string' },
      'review-model': { type: 'string' },
      'review-effort': { type: 'string' },
      provider: { type: 'string' },
      'review-provider': { type: 'string' },
      'remediation-provider': { type: 'string' },
      'remediation-model': { type: 'string' },
      'remediation-effort': { type: 'string' },
      'qa-provider': { type: 'string' },
      'qa-model': { type: 'string' },
      'qa-effort': { type: 'string' },
      'scripted-qa': { type: 'boolean' },
      base: { type: 'string' },
      answer: { type: 'string' },
      confirm: { type: 'boolean' },
      'continue-to-handoff': { type: 'boolean' },
      'revalidate-fixes': { type: 'boolean' },
      'defer-verification': { type: 'boolean' },
      'retry-findings': { type: 'boolean' },
      'fix-direction': { type: 'string' },
      stage: { type: 'string' },
      'extend-minutes': { type: 'string' },
      'linear-ticket': { type: 'string' },
      task: { type: 'string' },
      'token-budget': { type: 'string' },
      patch: { type: 'string' },
      'patch-base': { type: 'string' },
      revision: { type: 'string' },
      foreground: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  let cmd = commandName;
  let key = target;
  if (v.help || !cmd) {
    console.log(usage);
    return;
  }
  if (cmd === 'ui') {
    if (key || rest.length)
      throw Error('Usage: devloop ui [--port PORT] [--foreground]');
    const { startDashboard } = await import('./dashboard.ts');
    const port = Number(v.port ?? 4317);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw Error('Invalid port');
    if (!v.foreground) {
      console.log(await launch());
      return;
    }
    const url = await startDashboard(
      privateHome(process.env.DEVLOOP_HOME ?? join(homedir(), '.devloop')),
      port,
    );
    console.log(url);
    notifyLauncher({ started: url });
    return;
  }
  if (
    (cmd === 'respond' ? rest.length !== 1 : rest.length !== 0) ||
    ![
      'answer-verification', 'complete', 'approve', 'skip-browser-qa', 'workspace-start', 'workspace-stop', 'workspace-restart',
      'open-editor', 'open-terminal', 'resume-agent', 'workspace-agent',
      'init',
      'budget',
      'browser-qa',
      'pause',
      'respond',
      'doctor',
      'run',
      'status',
      'usage',
      'metrics',
      'logs',
      'cancel',
      'delete', 'publish-screenshots',
      'resume',
      'retry',
      'rebase',
      'address-reviews',
    ].includes(cmd)
  )
    throw Error(usage);
  if (v['defer-verification'] && (cmd !== 'retry' || !v.revision))
    throw Error('--defer-verification requires retry and --revision SHA');
  if (v.revision !== undefined && ((!['browser-qa', 'publish-screenshots'].includes(cmd) && !v['defer-verification'] && !v['revalidate-fixes']) ||
      !/^[a-f0-9]{40}$/.test(v.revision))) throw Error('Expected a full commit SHA for a revision-specific command.');
  if ((v.patch !== undefined || v['patch-base'] !== undefined) &&
    (cmd !== 'rebase' || !v.patch || !/^[a-f0-9]{40}$/.test(v['patch-base'] ?? '')))
    throw Error('--patch FILE and --patch-base FULL-SHA must be used together with rebase');
  if (v['feedback-image'] && !(cmd === 'respond' && v.resume && v.stage === 'implement'))
    throw Error('Attach images only when resuming from manual QA feedback.');
  if (v.resume && cmd !== 'respond') throw Error('--resume requires respond');
  if (v.confirm && !['complete', 'delete', 'publish-screenshots'].includes(cmd)) throw Error('--confirm requires complete, delete or publish-screenshots');
  if (cmd === 'respond' && v.stage && v.stage !== 'implement')
    throw Error(
      'respond supports only --stage implement for explicitly requested edits',
    );
  const task = v.task?.trim();
  if (v.task !== undefined && (cmd !== 'run' || key || !v.project || !task || task.length > 16000))
    throw Error('--task requires run, --project, and a description of 1–16,000 characters');
  if (task) key = 'TASK-' + BigInt('0x' + randomUUID().replaceAll('-', '')).toString();
  if (v['linear-ticket'] && (cmd !== 'doctor' || key))
    throw Error('--linear-ticket requires doctor --project');
  if (
    v.limit &&
    !(cmd === 'respond' && v.resume) &&
    !['run', 'resume', 'retry', 'budget'].includes(cmd)
  )
    throw Error('--limit requires run, resume, retry or respond --resume');
  const budgetOverrides = runLimits(v.limit);
  const execution = runExecution(v);
  const revalidate = v['revalidate-fixes'];
  const continueRun = v['continue-to-handoff'];
  if (v['retry-findings'] && (cmd !== 'retry' || v.stage !== 'review' || v.limit || continueRun ||
      revalidate || v['defer-verification'] || Object.keys(execution).length) ||
      v['fix-direction'] !== undefined && (!v['retry-findings'] || !v['fix-direction'].trim() || v['fix-direction'].length > 16000))
    throw Error('Use retry --stage review --retry-findings with optional --fix-direction.');

  if (continueRun && (cmd !== 'retry' || revalidate || v.limit || v['defer-verification'] ||
      Object.keys(execution).length || v['token-budget'] || v['extend-minutes']))
    throw Error('Use retry --continue-to-handoff without other overrides.');
  const extendFixes = cmd === 'retry' && execution.fixes !== undefined && Object.keys(execution).length === 1;
  if (cmd !== 'run' && !extendFixes && Object.keys(execution).length) throw Error('Execution flags require run');
  if (revalidate && (cmd !== 'retry' || !v.revision || extendFixes || v['defer-verification'] || v.limit))
    throw Error('Use retry --revalidate-fixes --revision SHA without other overrides.');
  if (cmd === 'run' && budgetOverrides.reviews !== undefined) {
    if (execution.reviews !== undefined) throw Error('Specify only one review limit');
    execution.reviews = budgetOverrides.reviews;
  }
  if (v['token-budget'] !== undefined && budgetOverrides.tokens !== undefined)
    throw Error('Specify one gross token override');
  if (
    v['extend-minutes'] !== undefined &&
    (cmd !== 'retry' || budgetOverrides.minutes !== undefined)
  )
    throw Error(
      'Use --extend-minutes only on retry without a minutes override',
    );
  if (v['token-budget'] !== undefined && cmd !== 'retry')
    throw Error('--token-budget requires retry');
  if (
    (['run', 'resume', 'retry', 'browser-qa'].includes(cmd) ||
      (cmd === 'respond' && v.resume)) &&
    !v.foreground
  ) {
    console.log(await launch());
    return;
  }
  const root = privateHome(process.env.DEVLOOP_HOME ?? join(homedir(), '.devloop'));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const path = join(root, 'config.json');
  if (cmd === 'init') {
    // Browser QA is opt-in: a project with a browser section requires scenarios to pass.
    const { browser: _browser, ...demo } = example.projects.demo;
    const template = {
      ...example,
      models: { implementation: { provider: 'claude' } },
      projects: { [v.project ? safeName.parse(v.project) : 'demo']: demo },
    };
    configSchema.parse(template);
    writeFileSync(path, JSON.stringify(template, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
    });
    console.log(path);
    return;
  }
  const cfg = configSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  for (const project of Object.values(cfg.projects)) protectProject(project);
  if (cmd === 'doctor' && !key) {
    const name = safeName.parse(v.project),
      p = cfg.projects[name];
    if (!p) throw Error('Unknown project');
    const probe = newRun(
      root,
      name,
      'preflight',
      p,
      resolveModels(cfg, p, {}),
      { ...cfg.limits, ...p.limits },
    );
    probe.qaAgent = !!(p.models?.qa?.provider || cfg.models.qa?.provider);
    checkProviderAccess(p, probe.models);
    const rows = await doctor(probe, v['linear-ticket'] && ticketKey.parse(v['linear-ticket']));
    console.log(privateJSON(rows, 2));
    if (rows.some((r) => !r.ok)) process.exitCode = 2;
    return;
  }
  if (cmd === 'status' && !key) {
    for (const name of v.project
      ? [safeName.parse(v.project)]
      : Object.keys(cfg.projects)) {
      if (!cfg.projects[name]) throw Error('Unknown project ' + name);
      const db = new Store(join(root, name));
      try {
        for (const run of db.all()) console.log(privateJSON(show(run, db)));
      } finally {
        db.db.close();
      }
    }
    return;
  }
  if (!key) throw Error('Ticket ID required');
  const flags = modelOverrides.parse(Object.fromEntries(stageNames.map((stage) => {
    const prefix = stage === 'implementation' ? '' : stage + '-';
    const options = v as Record<string, unknown>;
    const name = options[prefix + 'model'];
    const level = options[prefix + 'effort'];
    const kind = options[prefix + 'provider'];
    return [stage, {
      ...(name !== undefined && { model: name }),
      ...(level !== undefined && { effort: effort.parse(level) }),
      ...(kind !== undefined && { provider: provider.parse(kind) }),
    }];
  })));
  if (v.base !== undefined && (cmd !== 'run' || !/^[\w][\w./-]{0,199}$/.test(v.base) || v.base.includes('..')))
    throw Error('--base takes a branch name and is only valid with run');
  if (cmd !== 'run' && (v['scripted-qa'] || Object.values(flags).some((m) => Object.keys(m).length)))
    throw Error('Model flags are for new runs');
  const [name, project] = selectProject(cfg, key, v.project);
  let p = project;
  const db = new Store(join(root, name));
  try {
    if (cmd === 'doctor') {
      const release = db.lock(key);
      try {
        const r = db.load(key);
        if (!r || !r.base)
          throw Error('A prepared ticket worktree is required');
        assertRunPaths(db.path, r);
        const signal = AbortSignal.timeout(30000);
        // A probe owns its own container name and never extends the saved run.
        await checkImplementationRunner(
          { ...r, id: randomUUID(), deadline: Date.now() + 30000 },
          signal,
        );
        console.log('Implementation runner checks passed for ' + key);
      } finally {
        release();
      }
      return;
    }
    if (cmd === 'metrics') {
      const r = db.load(key);
      if (!r) throw Error('Run not found');
      console.log(privateJSON(runMetrics(db, r), 2));
      return;
    }
    if (cmd === 'usage') {
      let release;
      try {
        release = db.lock(key);
      } catch {
        /* Live workers own ingestion. */
      }
      try {
        const r = db.load(key);
        if (!r) throw Error('Run not found');
        if (release) reconcile(r, db, { ...cfg.limits, ...p.limits });
        else if (!r.ledgerVersion)
          throw Error(
            'This run still has a pre-upgrade worker. Reconcile its retained records after it exits.',
          );
        console.log(privateJSON(show(r, db), 2));
      } finally {
        release?.();
      }
      return;
    }
    if (
      cmd === 'status' ||
      cmd === 'logs' ||
      cmd === 'cancel' ||
      cmd === 'pause'
    ) {
      const r = db.load(key);
      if (!r) throw Error('Run not found');
      if (v['if-version'] && controlVersion(r) !== v['if-version'])
        throw Error('Run changed. Refresh and try again.');
      if (cmd === 'pause') {
        if (r.status !== 'running')
          throw Error('Only a running worker can be paused.');
        db.requestPause(key, r.id);
        let release;
        try {
          release = db.lock(key);
        } catch {
          /* The worker polls the request. */
        }
        if (release) {
          try {
            const saved = db.load(key)!;
            if (saved?.id === r.id && saved.status === 'running' && db.pauseRequested(key)) {
              saved.status = 'paused';
              saved.failureKind = 'interruption';
              saved.reason = 'Paused by user';
              db.save(saved, 'paused');
            }
          } finally {
            release();
          }
        }
        console.log('Pause requested for ' + key);
      }
      if (cmd === 'status')
        console.log(
          privateJSON({ ...show(r, db), cancelRequested: db.cancelled(key) }, 2),
        );
      if (cmd === 'logs')
        for (const e of db.logs(key)) console.log(e.time, e.stage, redact(String(e.payload)));
      if (cmd === 'cancel' && db.cancel(key, r.id)) {
        let release;
        try {
          release = db.lock(key);
        } catch {
          /* Active owner polls the request. */
        }
        if (release) {
          try {
            const latest = db.load(key)!;
            if (latest?.id === r.id && latest.status !== 'done') {
              if (latest.workspace || existsSync(join(latest.dir, 'workspace'))) await stopWorkspace(latest);
              db.finishCancellation(latest);
              if (latest.inflight) {
                assertRunPaths(db.path, latest);
                await sweep(latest);
                latest.inflight = false;
                db.save(latest, 'cancelled');
              }
            }
          } finally {
            release();
          }
        }
        console.log('Cancellation recorded for ' + key);
      }
      return;
    }
    const release = db.lock(key);
    let freeSlot: (() => void) | undefined;
    let releaseTicket: (() => void) | undefined;
    try {
      let r = db.load(key);
      if (cmd === 'delete') {
        if (!v.confirm) throw Error('Deletion requires --confirm. The worktree and branches are retained.');
        if (!r) throw Error('Run not found');
        if (v['if-version'] && controlVersion(r) !== v['if-version'])
          throw Error('Run changed. Refresh and try again.');
        if (r.status === 'running') throw Error('Cancel the run before deleting it.');
        const dir = assertRunPaths(db.path, r);
        if (r.inflight) await sweep(r);
        if (r.workspace || existsSync(join(r.dir, 'workspace'))) await stopWorkspace(r);
        db.delete(r);
        console.log('Deleted ' + key + '. Worktree and Git data retained at ' + dir + '.');
        try {
          const retained = removeTemporaryRunFiles(dir);
          if (retained.length) console.log('Retained directories containing Git data: ' + retained.join(', '));
        } catch (error) {
          console.log('Temporary files could not be removed: ' + (error as Error).message);
        }
        return;
      }
      if (cmd === 'run' && r) throw Error('Run already exists. Use status or resume.');
      if (['run', 'resume', 'retry', 'browser-qa', 'address-reviews'].includes(cmd) || (cmd === 'respond' && v.resume)) {
        if (r && db.cancelled(key)) throw Error('Run is cancelled');
        const leases = join(root, 'leases');
        releaseTicket = tryLease(leases, 'github-ticket:' + (r?.p ?? p).github.repo.toLowerCase() + ':' + key);
        if (!releaseTicket) throw Error('Another run owns this ticket in the GitHub repository');
        freeSlot = executionSlot(leases, cfg.concurrency);
      }
      if (cmd === 'run') {
        if (!task && key.startsWith('TASK-')) throw Error('Use --task to start a local task.');
        const plan = resolveExecution(p, execution, p.limits?.reviews ?? cfg.limits.reviews);
        p = executionProject(p, plan);
        const models = resolveModels(cfg, p, flags);
        checkProviderAccess(p, models);
        r = newRun(root, name, key, v.base ? { ...p, base: v.base } : p, models, {
          ...cfg.limits,
          ...p.limits,
          ...budgetOverrides,
          reviews: plan.reviews,
        });
        r.execution = plan;
        if (!plan.browserQA && project.browser) r.browserWaived = { at: new Date().toISOString() };
        r.task = task;
        r.qaAgent = plan.optionalValidation && plan.browserQA && !v['scripted-qa'] && !!(
          Object.keys(flags.qa ?? {}).length || p.models?.qa?.provider || cfg.models.qa?.provider
        );
        db.save(r, 'created');
      }
      if (!r) throw Error('Run not found');
      p = executionProject(project, r.execution);
      assertRunPaths(db.path, r);
      if (v['if-version'] && controlVersion(r) !== v['if-version'])
        throw Error('Run changed. Refresh and try again.');
      if (r.status === 'completed' && !['workspace-start', 'workspace-restart', 'workspace-stop', 'open-editor', 'open-terminal'].includes(cmd))
        throw Error('This run was marked complete.');
      if (cmd === 'answer-verification') {
        const match = /^([a-f0-9]{64}):(yes|no)$/.exec(v.answer ?? '');
        if (!v['if-version'] || !match || db.cancelled(key) || workspaceAgentActive(r))
          throw Error('Use the current dashboard question to record this answer.');
        answerVerification(r, match[1], match[2] === 'yes');
        db.save(r, 'verification_answer', { head: r.head, answer: v.answer });
        console.log('Answer saved. No checks or agents were started.');
        return;
      }
      if (cmd === 'complete') {
        if (!v.confirm) throw Error('Marking a run complete requires --confirm.');
        if (db.cancelled(key) || r.pendingInput || r.pendingReviews || r.inflight || workspaceAgentActive(r) ||
            !((r.status === 'awaiting_manual_qa' && r.stage === 'handoff') || (r.status === 'done' && r.pr)))
          throw Error('Only idle runs ready for human review can be marked complete.');
        r.status = 'completed';
        r.stage = 'done';
        db.save(r, 'completed', { head: r.head });
        console.log(key + ' marked complete. QA and PR status are unchanged.');
        return;
      }
      if (['resume', 'retry', 'address-reviews', 'resume-agent', 'workspace-agent'].includes(cmd) || (cmd === 'respond' && v.resume))
        checkProviderAccess(p, r.models);
      if (cmd === 'publish-screenshots') {
        if (!v.confirm || !v.revision || db.cancelled(key) || !['awaiting_manual_qa', 'done'].includes(r.status) ||
            r.verified !== v.revision || !r.qaArtifacts?.images.length || r.qaArtifacts.head !== v.revision)
          throw Error('Inspect the saved images, then confirm the verified revision with --revision SHA --confirm.');
        await publishScreenshots(r, AbortSignal.timeout(90000), v.revision);
        db.save(r, 'screenshots_approved', { head: v.revision });
        console.log(privateJSON(r.qaArtifacts, 2));
        return;
      }
      if (cmd === 'browser-qa') {
        const ctrl = new AbortController();
        const stop = () => ctrl.abort();
        const timer = setInterval(() => { if (db.cancelled(key)) stop(); }, 250);
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
        try {
          delete r.browserRerunError;
          db.save(r, 'browser_qa_rerun_started');
          notifyLauncher({ started: 'Browser QA started for ' + key + '.' });
          const result = await rerunBrowserQA(r, db, p, ctrl.signal, v.revision);
          console.log(privateJSON(result, 2));
          if (!result.passed) process.exitCode = 2;
        } catch (error) {
          r.browserRerunError = redact((error as Error).message);
          db.save(r, 'browser_qa_rerun_failed', { message: r.browserRerunError });
          throw error;
        } finally {
          clearInterval(timer);
          process.off('SIGINT', stop);
          process.off('SIGTERM', stop);
        }
        return;
      }
      if (cmd === 'rebase') {
        const leases = join(root, 'leases');
        releaseTicket = tryLease(leases, 'github-ticket:' + r.p.github.repo.toLowerCase() + ':' + key);
        if (!releaseTicket) throw Error('Another run owns this ticket in the GitHub repository');
        const result = await rebaseRun(r, db, AbortSignal.timeout(180000),
          v.patch ? { path: v.patch, base: v['patch-base']! } : undefined);
        if (result.changed) {
          console.log('Rebased ' + key + ' onto ' + result.base + '. Resume for fresh review and QA.');
          console.log('Previous worktree retained at ' + result.original);
        } else console.log('The run already uses the current base.');
        return;
      }
      if (cmd === 'address-reviews') {
        if (db.cancelled(key)) throw Error('Run is cancelled');
        if (r.p.github.repo.toLowerCase() !== p.github.repo.toLowerCase()) throw Error('Configured repository changed.');
        r.p.reviewSignature = p.reviewSignature;
        if (p.manualQA) r.p.manualQA = true;
        if (!await addressReviews(r, db, AbortSignal.timeout(60000))) {
          console.log('No new review feedback.');
          return;
        }
        cmd = 'resume';
      }
      if (cmd === 'skip-browser-qa') {
        if (db.cancelled(key)) throw Error('Run is cancelled');
        if (!['blocked', 'paused', 'awaiting_manual_qa'].includes(r.status))
          throw Error('Browser QA can be skipped only for a stopped run.');
        r.browserWaived = { at: new Date().toISOString(), head: r.head };
        r.browserNeeded = false;
        delete r.browserEvidence;
        delete r.qaAssessment;
        db.save(r, 'browser_qa_waived', { head: r.head });
        console.log('Browser QA will be skipped for ' + key + '. Retry the current stage to continue.');
        return;
      }
      if (cmd === 'approve') {
        if (db.cancelled(key)) throw Error('Run is cancelled');
        if (r.status !== 'awaiting_manual_qa' || r.stage !== 'handoff' || !r.head)
          throw Error('This run is not waiting for manual QA approval.');
        await clean(r, AbortSignal.timeout(20000));
        const abort = new AbortController();
        const timer = setInterval(() => { if (db.cancelled(key)) abort.abort(); }, 100);
        try {
          r.manualApproval = r.head;
          const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(120000)]);
          for (let attempt = 0; ; attempt++) {
            try {
              await handoff(r, signal, false, db);
              break;
            } catch (error) {
              if (attempt >= r.limits.infraRetries || error instanceof Human || signal.aborted) throw error;
            }
          }
        } finally {
          clearInterval(timer);
        }
        if (db.cancelled(key)) throw Error('The run was cancelled during approval.');
        r.status = 'done';
        r.stage = 'done';
        r.reason = '';
        db.save(r, 'manual_approved', { head: r.head });
        console.log('Approved ' + key + ' for review.');
        return;
      }
      if (['workspace-start', 'workspace-stop', 'workspace-restart', 'workspace-agent', 'open-editor', 'open-terminal', 'resume-agent'].includes(cmd)) {
        if (['running', 'ready', 'cancelled'].includes(r.status))
          throw Error('Stop the active run before changing its workspace or opening an editing session.');
        if (cmd === 'workspace-stop') {
          await stopWorkspace(r);
          delete r.workspaceError;
          db.save(r, 'workspace_stopped');
          console.log('Stopped the environment for ' + key);
          return;
        }
        const path = workspacePath(r, db.path);
        if (cmd === 'open-editor') await openEditor(path);
        else if (cmd === 'open-terminal') await openTerminal(path);
        else if (cmd === 'workspace-agent') {
          if (db.cancelled(key)) throw Error('Run is cancelled');
          console.log('Interactive resume uses your native CLI permissions, hooks and tools. Headless restrictions do not apply.');
          workspaceSession(r);
          const abort = new AbortController();
          const timer = setInterval(() => { if (db.cancelled(key)) abort.abort(); }, 200);
          r.workspaceAgentPid = process.pid;
          db.save(r, 'workspace_agent_opened');
          try { await interactiveAgent(r, path, abort.signal); }
          finally {
            clearInterval(timer);
            delete r.workspaceAgentPid;
            if (db.cancelled(key)) {
              if (r.workspace || existsSync(join(r.dir, 'workspace'))) await stopWorkspace(r);
              db.finishCancellation(r);
            } else db.save(r, 'workspace_agent_closed');
          }
        }
        else if (cmd === 'resume-agent') {
          console.log('Interactive resume uses your native CLI permissions, hooks and tools. Headless restrictions do not apply.');
          workspaceSession(r);
          const profiles = ['CODEX_HOME', 'CLAUDE_CONFIG_DIR'].flatMap((key) => process.env[key] ? [key + '=' + process.env[key]] : []);
          await openTerminal(path, ['env', 'DEVLOOP_HOME=' + root, ...profiles, process.execPath, fileURLToPath(import.meta.url), 'workspace-agent', '--project', name, '--', key]);
        } else {
          try {
            if (!r.p.development) r.p.development = p.development;
            if (cmd === 'workspace-restart') await stopWorkspace(r);
            const url = await startWorkspace(r, path, AbortSignal.timeout(180000));
            delete r.workspaceError;
            db.save(r, 'workspace_started');
            console.log(url);
          } catch (error) {
            r.workspaceError = redact((error as Error).message);
            db.save(r, 'workspace_failed');
            throw error;
          }
          return;
        }
        console.log('Opened the workspace for ' + key);
        return;
      }
      if (cmd === 'budget') {
        if (!['paused', 'blocked', 'awaiting_human_input', 'awaiting_manual_qa'].includes(r.status))
          throw Error('Pause the run before adjusting budgets.');
        if (!v.limit?.length) throw Error('Choose a budget to change.');
        r.limits = { ...provisionalLimits, ...r.limits, ...budgetOverrides };
        db.save(r, 'limit_override', { limits: r.limits });
        console.log('Saved budgets for ' + key);
        return;
      }
      if (cmd === 'respond') {
        if (db.cancelled(key)) throw Error('Run is cancelled');
        const manual = r.status === 'awaiting_manual_qa';
        let image: string | undefined;
        if (v['feedback-image']) {
          if (!manual || agentProvider(r.models.implementation) !== 'codex')
            throw Error('Screenshot feedback is available for Codex runs awaiting manual QA.');
          image = saveFeedbackImage(v['feedback-image'], r.dir);
        }
        recordResponse(r, db, rest[0], v.stage === 'implement');
        if (manual) {
          r.feedbackImage = image;
          db.save(r, 'manual_feedback', { image: !!image });
        }
        if (!v.resume) {
          console.log(
            'Response saved for ' + key + '. Current stage: ' + r.stage + '.',
          );
          return;
        }
        cmd = r.status === 'blocked' ? 'retry' : 'resume';
        if (cmd === 'retry') v.stage = r.stage;
      }
      if (['resume', 'retry'].includes(cmd)) recoverRepeatedDeferral(r, db);
      if (r.status === 'awaiting_manual_qa' && ['resume', 'retry'].includes(cmd))
        throw Error('Approve this revision or submit manual QA feedback to continue.');
      if (['resume', 'retry'].includes(cmd) && (r.workspace || existsSync(join(r.dir, 'workspace')))) {
        await stopWorkspace(r);
        db.save(r, 'workspace_stopped_for_execution');
      }
      if (r.pendingInput && ['resume', 'retry'].includes(cmd))
        throw Error(
          'Answer the pending question with devloop respond ' +
            key +
            ' "..." --resume',
        );
      if (cmd === 'resume' && r.reviewAfterSetup) await clean(r, AbortSignal.timeout(20000));
      if (cmd === 'resume' || cmd === 'retry') {
        if (['done', 'cancelled'].includes(r.status))
          throw Error('Run is already ' + r.status);
        // Recover an orphan under the project lease before importing its final responses.
        if (r.inflight && r.status === 'running') await sweep(r);
        try {
          reconcile(r, db, { ...cfg.limits, ...p.limits });
        } catch (error) {
          if (error instanceof Infrastructure) {
            r.status = 'blocked';
            r.failureKind = 'infrastructure';
            r.reason = error.message;
            delete r.limitStop;
            delete r.clockAt;
            db.save(r, 'accounting_blocked', { reason: r.reason });
          }
          throw error;
        }
        r.limits = { ...provisionalLimits, ...r.limits, ...budgetOverrides };
      }
      if (cmd === 'retry') {
        const previousStage = r.stage;
        const emptySnapshot =
          v.stage === 'implement' &&
          r.status === 'blocked' &&
          r.stage === 'snapshot' &&
          r.reason === 'No changes relative to the ticket base' &&
          r.base &&
          r.base === r.head &&
          !r.approval &&
          !r.pr;
        if (emptySnapshot) {
          await clean(r, AbortSignal.timeout(15000));
          r.stage = 'implement';
        }
        if (v.stage !== r.stage || ['done', 'cancelled'].includes(r.status))
          throw Error('retry requires the current unfinished stage');
        if (v['retry-findings']) {
          const stop = findingAttemptStop(r);
          if (!stop?.retry) throw Error('An additional fix attempt is unavailable.');
          Object.assign(r.limits, stop.retry);
          r.findingDirection = v['fix-direction']?.trim() ?? stop.brief.recommendation;
        }
        const continuation = continueRun ? continueToHandoff(r) : undefined;
        if (extendFixes || revalidate) recoverFixes(r, execution.fixes, v.revision);
        if (revalidate) {
          if (r.p.github.repo.toLowerCase() !== p.github.repo.toLowerCase())
            throw Error('The configured GitHub repository changed. Use the original repository to retry.');
          r.p.checks = p.checks;
        }
        if (v['token-budget'] !== undefined) {
          const total = Number(v['token-budget']);
          if (
            !Number.isSafeInteger(total) ||
            total < r.limits.tokens ||
            total <= r.tokens
          )
            throw Error(
              '--token-budget must cover recorded usage and be at least the current total limit',
            );
          r.limits.tokens = total;
        }
        if (v['extend-minutes']) {
          const mins = Number(v['extend-minutes']);
          if (!Number.isInteger(mins) || mins < 1 || mins > 1440)
            throw Error('Extend by 1–1440 minutes');
          if (r.limits.minutes + mins > 1440)
            throw Error('Run limit exceeds 1440 minutes');
          r.limits.minutes += mins;
        }
        if (r.stage === 'precheck' && r.finalFixHead === r.head) delete r.precheck;
        if (r.stage === 'preflight') {
          if (r.p.github.repo.toLowerCase() !== p.github.repo.toLowerCase())
            throw Error('The configured GitHub repository changed. Delete and start a new run.');
          r.p = p;
        }
        if (r.stage === 'ci' && r.ci && !r.ci.id) r.ci.allowRedispatch = true;
        if (r.stage === 'handoff') {
          r.p.development ??= p.development;
          r.p.manualQA ??= p.manualQA;
        }
        if (v['defer-verification'] && v.revision) {
          await clean(r, AbortSignal.timeout(20000));
          deferVerification(r, db, v.revision);
        }
        if (!revalidate && ['checks', 'handoff'].includes(r.stage) && r.head && (r.approval === r.head || r.finalFixHead === r.head) && (
          v['defer-verification'] || r.verificationDeferral?.head === r.head ||
          r.browserNeeded && !browserQAPassed(r) && (p.browser?.flows.length || p.browser?.external) ||
          r.checks?.some(({ status }) => status === 'blocked')
        )) {
          if (r.p.github.repo.toLowerCase() !== p.github.repo.toLowerCase())
            throw Error('The configured GitHub repository changed. Use the original repository to retry.');
          Object.assign(r.p, {
            image: p.image, setup: p.setup, teardown: p.teardown, checks: p.checks,
            checkEnv: p.checkEnv, browser: p.browser,
          });
          delete r.browserEvidence;
          delete r.qaAssessment;
          delete r.qaArtifacts;
          delete r.precheck;
          delete r.checksHead;
          delete r.verified;
          if (r.verificationDeferral) delete r.verificationDeferral.checksCompleted;
          r.checksAfterSetup = true;
          r.stage = 'setup';
        }
        r.status = 'ready';
        db.save(r, 'manual_retry', {
          deadline: r.deadline,
          tokenBudget: r.limits.tokens,
          previous: previousStage, continuation,
          ...(extendFixes && { fixes: execution.fixes }), ...(revalidate && { revalidateHead: r.head }),
          ...(v['defer-verification'] && { verificationDeferral: r.verificationDeferral }),
        });
      }
      if (
        cmd === 'resume' &&
        ['done', 'blocked', 'cancelled'].includes(r.status)
      ) {
        if (r.status === 'blocked')
          throw Error(
            'Run is blocked. Use retry ' + key + ' --stage ' + r.stage,
          );
        throw Error('Run is already ' + r.status);
      }
      if (cmd === 'resume' && v.limit?.length)
        db.save(r, 'limit_override', { limits: r.limits });
      db.clearPause(key);
      const ctrl = new AbortController(),
        stop = () => ctrl.abort();
      const timer = setInterval(() => {
        if (db.cancelled(key) || db.pauseRequested(key)) stop();
        if (r!.clockAt !== undefined) {
          db.heartbeat(r!);
          threshold(
            r!,
            db,
            'minutes',
            Math.max(0, r!.limits.minutes - (r!.deadline - Date.now()) / 60000),
            r!.limits.minutes,
            false,
          );
          if (Date.now() >= r!.deadline) stop();
        }
      }, 200);
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      try {
        if (process.connected && process.send) {
          db.save(r, 'worker_started', { pid: process.pid });
          notifyLauncher({
            started:
              key +
              ' started in the background (' +
              name +
              ', PID ' +
              process.pid +
              ').' + (cmd === 'run' ? '\nExecution plan ' + privateJSON(executionPlan(r)) : ''),
          });
        } else if (cmd === 'run') console.error('Execution plan ' + privateJSON(executionPlan(r)));
        await execute(r, actions(r, db, ctrl.signal), db, ctrl.signal);
      } finally {
        clearInterval(timer);
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
      }
      console.log(privateJSON(show(r, db), 2));
      if (r.status !== 'done') process.exitCode = 2;
    } finally {
      freeSlot?.();
      releaseTicket?.();
      release();
    }
  } finally {
    db.db.close();
  }
}
main().catch((e) => {
  const message = redact(e.message);
  notifyLauncher({ error: message });
  console.error(message);
  process.exitCode = 1;
});
