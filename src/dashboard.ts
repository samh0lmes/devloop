import { findingAttemptStop } from './engine.ts';
import { continuationPlan, recoveryOption, executionNames, executionOptions, resolveExecution } from './execution.ts';
import { verificationQuestions } from './decisions.ts';
import { startReviewWatch } from './review-watch.ts';
import { trackingSummary } from './findings.ts';
import { applyUpdate, updateStatus } from './update.ts';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  configSchema,
  effort,
  modelOverrides,
  stageNames,
  resolveModels,
  runLimits,
  safeName,
  selectProject,
  ticketKey,
} from './config.ts';
import { Store, type Run } from './state.ts';
import { deferrableCriteria, manualCoverageCriteria } from './acceptance.ts';
import { controlVersion, show } from './status.ts';
import { privateJSON, protectProject } from './redact.ts';
import { feedbackImageType } from './feedback-image.ts';
import { installed } from './doctor.ts';
import { editorCommand, executable, workspacePath, workspaceReady, workspaceURL, workspaceSession, workspaceAgentActive } from './workspace.ts';
import { orchestration } from './pr-description.ts';

const exec = promisify(execFile);
const files = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
]);
const model = z.string().regex(/^[a-zA-Z0-9][\w./:-]{0,127}$/);
const control = z.strictObject({
  action: z.enum(['run', 'respond', 'resume', 'continue-to-handoff', 'retry-findings', 'extend-fixes', 'revalidate-fixes', 'pause', 'cancel', 'delete', 'budget', 'workspace-start', 'workspace-stop', 'workspace-restart', 'open-editor', 'open-terminal', 'resume-agent', 'answer-verification', 'complete', 'approve', 'skip-browser-qa', 'defer-verification', 'browser-qa']),
  ticket: ticketKey.optional(),
  task: z.string().trim().min(1).max(16000).optional(),
  project: safeName,
  version: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  model: model.optional(),
  effort: effort.optional(),
  reviewModel: model.optional(),
  reviewEffort: effort.optional(),
  models: modelOverrides.optional(),
  scriptedQA: z.boolean().optional(),
  execution: executionOptions.optional(),
  base: z.string().regex(/^[\w][\w./-]{0,199}$/).refine((v) => !v.includes('..')).optional(),
  answer: z.string().regex(/^[a-f0-9]{64}:(yes|no)$/).optional(),
  confirmed: z.boolean().optional(),
  response: z.string().trim().min(1).max(16000).optional(),
  image: z.string().max(2_666_668).regex(/^[A-Za-z0-9+/]+={0,2}$/).optional(),
  resume: z.boolean().optional(),
  edits: z.boolean().optional(),
  limits: z.record(z.string(), z.number().int().nonnegative()).optional(),
});
function latestReview(r: Run, db: Store) {
  const entry = db.completedReviews(r).at(-1);
  if (!entry) return;
  const { round, head, result } = entry;
  const counts = { blocking: 0, dependency: 0, optional: 0 };
  for (const finding of result.findings) counts[finding.kind]++;
  return {
    round,
    head,
    current: head === r.head && (entry.decisionCount ?? 0) === (r.decisions?.length ?? 0),
    summary: result.summary,
    counts,
    findings: result.findings,
  };
}
function resumeAdvice(r: Run, review?: ReturnType<typeof latestReview>) {
  if (verificationQuestions(r).length) return {
    title: 'Confirm the prerequisites on the run card',
    detail: 'Choose Yes only for conditions you verified. Choose Not yet to keep the run stopped.',
  };
  if (r.status === 'paused' && r.reviewAfterSetup) return {
    title: 'Ready for independent review',
    detail: 'Continue to check this revision and update the draft PR.',
  };
  if (manualCoverageCriteria(r).length) return {
    title: 'Manual QA is the next step',
    detail: 'Automated tests passed. Review the remaining criteria in the app before marking the draft ready.',
  };
  const findingStop = findingAttemptStop(r);
  if (findingStop) return {
    title: findingStop.brief.impact,
    detail: findingStop.brief.recommendation,
  };
  const continuation = continuationPlan(r);
  if (continuation) return {
    title: continuation.gaps.length ? 'Some requirements still need tests' : 'The fix limit was reached',
    detail: 'Allow up to ' + continuation.remaining + ' more fix passes to finish testing.' +
      (continuation.attempts ? ' Up to ' + continuation.attempts + ' attempts per finding.' : '') +
      (r.execution?.browserQA && !r.browserWaived && continuation.browserIterations != null
        ? ' Up to ' + continuation.browserIterations + ' total browser runs.' : ''),
  };
  const recovery = recoveryOption(r);
  if (recovery?.action === 'extend-fixes') return {
    title: 'The fix limit was reached',
    detail: 'Allow one more fix pass' + (recovery.attempts ? ' and one more attempt per finding.' : '.'),
  };
  if (recovery?.action === 'revalidate-fixes') return {
    title: 'The fix still needs verification',
    detail: 'Run the current project checks and look for a passing test of the fix.',
  };
  if (r.status === 'blocked') {
    if (['checks', 'handoff'].includes(r.stage) && r.reason.startsWith('Browser QA is unverified'))
      return {
        title: 'Fix browser QA before retrying',
        detail: 'Restore the test environment, then retry browser verification. See Budgets & details for the error.',
      };
    return {
      title: 'The run is blocked',
      detail: 'Address the issue below, then retry this step.',
    };
  }
  if (r.status !== 'paused' || r.failureKind !== 'budget') return;
  const reviewLimit = (r.limitStop?.metric ?? r.reason.split(' ', 1)[0]) === 'reviews';
  const allowance = reviewLimit ? 'Allow one more review round' : 'Increase only the limit shown below by a small amount';
  const ci = r.ci;
  if (r.head && ci?.head === r.head && ci.conclusion === 'failure')
    return {
      title: 'Check the failing CI first',
      detail: allowance + ' if the failure has a concrete fix. If CI could not run because of setup or access, resolve that first.',
      ciURL: ci.url,
    };
  if (review?.current && review.counts.blocking)
    return {
      title: 'Continue if the review blocker is actionable',
      detail: allowance + ' if the blocker has a clear fix. If progress depends on a missing prerequisite, resolve it first.',
    };
  if (review?.current && review.counts.dependency)
    return {
      title: 'Check the verification gaps first',
      detail: 'The latest review found a dependency. If it prevents the next check from running, resolve it before spending more budget.',
    };
  if (reviewLimit && review?.current)
    return {
      title: 'Check verification before adding a review round',
      detail: 'The latest review found no code blockers. Check verification before adding another round. Cleanup items alone can wait.',
    };
  return {
    title: 'Continue only with a clear next step',
    detail: allowance + ' if work is still progressing and you can name the next fix or check. If the same issue keeps recurring, diagnose it first.',
  };
}
function budgetResume(r: Run) {
  if (r.status !== 'paused' || r.failureKind !== 'budget') return;
  const stop = r.limitStop;
  const legacy = stop ? undefined : /^(\w+) limit reached \(([\d.]+) \/ [\d.]+\)$/.exec(r.reason);
  const metric = stop?.metric ?? legacy?.[1];
  const used = stop?.used ?? Number(legacy?.[2]);
  if (!metric || !Number.isFinite(used)) return;
  const name = metric === 'grossTokens' ? 'tokens' : metric;
  const current = (r.limits as Record<string, number>)[name];
  if (!(current <= used)) return;
  const increment = ['tokens', 'uncachedPlusOutput', 'outputTokens'].includes(name)
    ? Math.ceil(current / 10) : 1;
  try {
    return runLimits([name + '=' + (Math.floor(used) + increment)]);
  } catch {
    // The limit is already at its supported maximum.
  }
}
function summary(r: Run, db: Store) {
  const review = ['paused', 'blocked', 'awaiting_human_input', 'awaiting_manual_qa'].includes(r.status)
    ? latestReview(r, db)
    : undefined;
  const findingStop = findingAttemptStop(r);
  return {
    ticket: r.key,
    project: r.project,
    title: r.ticket?.title,
    preset: r.execution?.preset,
    status: r.status,
    stage: r.stage,
    head: r.head,
    started: r.started,
    elapsedMs: (r.activeMs ?? 0) + (r.clockAt ? Math.max(0, Date.now() - r.clockAt) : 0),
    branch: r.base ? r.branch : undefined,
    phase: r.phase,
    workspaceAgent: workspaceAgentActive(r),
    manualFeedback: r.manualFeedback,
    manualApproval: r.manualApproval,
    environment: r.workspace ? 'Started' : r.workspaceError ? 'Setup failed' : r.p.development ? 'Stopped' : undefined,
    question: r.pendingInput,
    reason: findingStop ? undefined : r.reason,
    kind: r.failureKind,
    limits: r.limits,
    limitStop: r.limitStop,
    budgetResume: budgetResume(r),
    recovery: recoveryOption(r),
    continuation: continuationPlan(r),
    findingAttemptStop: findingStop,
    resumeAdvice: resumeAdvice(r, review),
    verificationQuestions: verificationQuestions(r),
    manualQAContinuation: manualCoverageCriteria(r).length > 0,
    deferrable: deferrableCriteria(r, db),
    rounds: r.rounds,
    latestReview: review && {
      round: review.round,
      head: review.head,
      current: review.current,
      summary: review.summary,
      counts: review.counts,
    },
    tracking: r.findings && {
      counts: trackingSummary(r.findings),
      unresolved: r.findings.filter(({ status, kind }) => status === 'open' || status === 'unresolved' || (status === 'deferred' && kind !== 'dependency')),
    },
    turns: r.turns,
    models: r.models,
    remediating: r.remediating,
    version: controlVersion(r),
    pr: r.pr,
    editsAvailable:
      !!r.session &&
      [
        'implement',
        'snapshot',
        'draft',
        'precheck',
        'review',
        'checks',
        'teardown',
        'publish',
        'ci',
        'handoff',
      ].includes(r.stage),
    pauseRequested: r.status === 'running' && db.pauseRequested(r.key),
    cancelRequested: db.cancelled(r.key),
  };
}
function readStore<T>(root: string, project: string, fn: (db: Store) => T): T {
  const db = new Store(join(root, project), true);
  try {
    return fn(db);
  } finally {
    db.db.close();
  }
}
async function readRaw(req: IncomingMessage) {
  const parts: Buffer[] = [];
  let bytes = 0;
  for await (const part of req) {
    bytes += part.length;
    if (bytes > 2_800_000) throw Error('Request too large');
    parts.push(part);
  }
  return JSON.parse(Buffer.concat(parts).toString());
}
async function readBody(req: IncomingMessage) {
  return control.parse(await readRaw(req));
}
function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(privateJSON(data));
}
export function dashboardServer(root: string) {
  const config = () => {
    const cfg = configSchema.parse(
      JSON.parse(readFileSync(join(root, 'config.json'), 'utf8')),
    );
    for (const p of Object.values(cfg.projects)) protectProject(p);
    return cfg;
  };
  const identity = createHash('sha256').update(root).digest('hex');
  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
    );
    const host = '127.0.0.1:' + req.socket.localPort;
    if (
      req.headers.host !== host ||
      (req.headers.origin && req.headers.origin !== 'http://' + host)
    )
      return json(res, 403, { error: 'Local requests only' });
    try {
      const url = new URL(req.url ?? '/', 'http://' + host);
      const file = files.get(url.pathname);
      if (req.method === 'GET' && file) {
        res.setHeader('Content-Type', file[1] + '; charset=utf-8');
        res.end(readFileSync(new URL('../web/' + file[0], import.meta.url)));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/identity')
        return json(res, 200, { devloop: identity });
      if (req.method === 'GET' && url.pathname === '/api/runs') {
        const cfg = config();
        const projects = Object.entries(cfg.projects).map(([name, p]) => ({
          name,
          prefixes: p.linear.prefixes,
          browserConfigured: !!p.browser,
          preset: p.execution?.preset ?? 'standard',
          presets: Object.fromEntries(executionOptions.shape.preset.unwrap().options.map(preset =>
            [preset, resolveExecution(p, { preset }, p.limits?.reviews ?? cfg.limits.reviews)])),
          models: resolveModels(cfg, p, {}),
          qaAgent: !!(p.models?.qa?.provider || cfg.models.qa?.provider),
          customRemediation: !!(p.models?.remediation || cfg.models.remediation),
          providers: installed().filter(provider => provider !== 'codex' || p.acknowledgeCodexReads),
          limits: { ...cfg.limits, ...p.limits },
          autoReviews: !!p.autoReviews,
          limitOverrides: Object.keys(p.limits ?? {}),
        }));
        const runs = projects
          .flatMap((p) =>
            existsSync(join(root, p.name, 'state.sqlite'))
              ? readStore(root, p.name, (db) =>
                  db.all().map((r) => summary(r, db)),
                )
              : [],
          )
          .sort((a, b) => b.started - a.started);
        return json(res, 200, {
          projects,
          taskRuns: true,
          executionNames,
          defaultLimits: cfg.limits,
          aliases: Object.keys(cfg.aliases),
          efforts: effort.options,
          runs,
        });
      }
      if (req.method === 'GET' && url.pathname === '/api/workspace-image') {
        const key = ticketKey.parse(url.searchParams.get('ticket'));
        const [name] = selectProject(config(), key, safeName.parse(url.searchParams.get('project')));
        const filename = url.searchParams.get('file') ?? '';
        const type = /\.png$/i.test(filename) ? 'image/png' : /\.webp$/i.test(filename) ? 'image/webp' : 'image/jpeg';
        const image = readStore(root, name, (db) => {
          const r = db.load(key);
          const qa = r?.qaArtifacts;
          if (!r || !qa || qa.head !== r.head || !/^[\w.-]+\.(png|webp|jpe?g)$/i.test(filename))
            throw Error('Screenshot unavailable.');
          const item = qa.images.find(({ file }) => file === filename);
          const runDir = join(root, name, 'runs', r.id);
          if (!item || r.dir !== runDir || !/^[a-f0-9-]{36}$/i.test(r.id))
            throw Error('Screenshot unavailable.');
          const dir = realpathSync(join(qa.directory, 'screenshots'));
          const artifactPath = relative(join(runDir, 'artifacts'), dir);
          if (!/^(?:browser-rerun-[\w-]+\/artifacts\/)?qa-[\w-]+\/screenshots$/.test(artifactPath))
            throw Error('Screenshot unavailable.');
          const path = join(dir, filename);
          const stat = lstatSync(path);
          if (!stat.isFile() || stat.size > 10_000_000) throw Error('Screenshot unavailable.');
          const bytes = readFileSync(path);
          if (createHash('sha256').update(bytes).digest('hex') !== item.digest)
            throw Error('Screenshot changed after capture.');
          return bytes;
        });
        res.writeHead(200, { 'Content-Type': type });
        res.end(image);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/detail') {
        const cfg = config(),
          key = ticketKey.parse(url.searchParams.get('ticket'));
        const [name] = selectProject(
          cfg,
          key,
          safeName.parse(url.searchParams.get('project')),
        );
        const before = Number(
          url.searchParams.get('before') ?? Number.MAX_SAFE_INTEGER,
        );
        if (!Number.isSafeInteger(before) || before < 1)
          throw Error('Invalid log cursor');
        const snapshot = readStore(root, name, (db) => {
            const r = db.load(key);
            if (!r) throw Error('Run missing');
            const logs = db.db
              .prepare(
                'SELECT n,time,stage,substr(payload,1,12000) AS payload FROM events WHERE ticket=? AND n<? ORDER BY n DESC LIMIT 51',
              )
              .all(key, before);
            const more = logs.length > 50;
            if (more) logs.pop();
            return {
              run: r, detail: show(r, db),
              latestReview: latestReview(r, db),
              orchestration: orchestration(r),
              logs,
              older: more ? logs.at(-1)?.n : null,
            };
        });
        const { run, ...data } = snapshot;
        let worktree: string | undefined;
        try { worktree = workspacePath(run, join(root, name)); } catch { /* A missing worktree disables workspace actions. */ }
        let session = false;
        try { workspaceSession(run); session = true; } catch { /* The configured CLI may lack the saved transcript. */ }
        const available = !!worktree && !workspaceAgentActive(run) && !['running', 'ready', 'cancelled'].includes(run.status);
        const healthy = !!run.workspace && await workspaceReady(run);
        return json(res, 200, { ...data, workspace: {
          path: worktree,
          editable: available,
          editor: !!editorCommand(),
          terminal: process.platform === 'darwin' || executable('x-terminal-emulator') || executable('xterm'),
          session,
          development: !!(run.p.development ?? cfg.projects[name].development),
          environment: healthy ? 'Running' : run.workspace ? 'Unavailable' : run.workspaceError ? 'Setup failed' : 'Stopped',
          url: healthy ? workspaceURL(run) : undefined,
          error: run.workspaceError,
        }, images: run.qaArtifacts?.head === run.head ? run.qaArtifacts?.images.map(({ file, label }) => ({ file, label })) : [] });
      }
      if (req.method === 'GET' && url.pathname === '/api/update')
        return json(res, 200, await updateStatus());
      if (req.method === 'POST' && url.pathname === '/api/update') {
        if (
          req.headers.origin !== 'http://' + host ||
          req.headers['x-devloop-control'] !== '1'
        )
          return json(res, 403, { error: 'Use the local dashboard to update' });
        return json(res, 200, { message: await applyUpdate(Number(req.socket.localPort)) });
      }
      if (req.method === 'POST' && url.pathname === '/api/settings') {
        if (
          req.headers.origin !== 'http://' + host ||
          req.headers['x-devloop-control'] !== '1' ||
          req.headers['content-type'] !== 'application/json'
        )
          return json(res, 403, { error: 'Use the local dashboard to change settings' });
        const input = z.strictObject({
          limits: z.record(z.string(), z.int()).optional(),
          projects: z.record(z.string(), z.strictObject({ autoReviews: z.boolean() })).optional(),
        }).parse(await readRaw(req));
        const file = join(root, 'config.json');
        const raw = JSON.parse(readFileSync(file, 'utf8'));
        if (input.limits) raw.limits = { ...raw.limits, ...input.limits };
        for (const [name, change] of Object.entries(input.projects ?? {})) {
          if (!raw.projects?.[name]) throw Error('Unknown project ' + name);
          raw.projects[name].autoReviews = change.autoReviews;
        }
        configSchema.parse(raw);
        const temporary = file + '.tmp-' + process.pid;
        writeFileSync(temporary, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
        renameSync(temporary, file);
        return json(res, 200, { message: 'Settings saved. They apply to new runs.' });
      }
      if (req.method !== 'POST' || url.pathname !== '/api/control')
        return json(res, 404, { error: 'Unknown route' });
      if (
        req.headers.origin !== 'http://' + host ||
        req.headers['x-devloop-control'] !== '1' ||
        req.headers['content-type'] !== 'application/json'
      )
        return json(res, 403, {
          error: 'Use the local dashboard to change a run',
        });
      const b = await readBody(req),
        cfg = config();
      if (b.task ? b.action !== 'run' || !!b.ticket : !b.ticket)
        throw Error('Provide a ticket identifier or a description for a new task.');
      const [name] = selectProject(cfg, b.ticket ?? 'TASK-1', b.project);
      let command: string = b.action;
      const args = ['--project', name];
      if (b.execution && b.action !== 'run') throw Error('Execution options require a new run.');
      if (b.action === 'run') {
        for (const [key, value] of Object.entries(b.execution ?? {})) {
          const flag = executionNames[key as keyof typeof executionNames];
          args.push('--' + (value === false ? 'no-' : '') + flag);
          if (typeof value !== 'boolean') args.push(String(value));
        }
        const models = b.models ?? {
          implementation: { model: b.model, effort: b.effort },
          review: { model: b.reviewModel, effort: b.reviewEffort },
        };
        for (const stage of stageNames) {
          const prefix = stage === 'implementation' ? '' : stage + '-';
          for (const [key, value] of Object.entries(models[stage] ?? {}))
            if (value) args.push('--' + prefix + key, value);
        }
        if (b.scriptedQA) args.push('--scripted-qa');
        if (b.base) args.push('--base', b.base);
      } else {
        const r = readStore(root, name, (db) => db.load(b.ticket!));
        if (!r || b.version !== controlVersion(r))
          throw Error('Run changed. Refresh and try again.');
        args.push('--if-version', b.version);
        if (b.action === 'answer-verification') {
          if (!b.answer) throw Error('Choose an answer.');
          args.push('--answer', b.answer);
        }
        if (b.action === 'complete') {
          if (!b.confirmed) throw Error('Confirm completion before continuing.');
          args.push('--confirm');
        }
        if (b.action === 'delete') {
          if (!b.confirmed) throw Error('Confirm deletion before continuing.');
          args.push('--confirm');
        }
        if (b.action === 'defer-verification') {
          if (!b.confirmed || !r.head || r.status !== 'blocked') throw Error('Confirm the verification deferral.');
          command = 'retry';
          args.push('--stage', r.stage, '--defer-verification', '--revision', r.head);
        }
        if (b.action === 'retry-findings') {
          const stop = findingAttemptStop(r);
          if (!b.confirmed || !stop?.retry || b.limits) throw Error('An additional fix attempt is unavailable.');
          command = 'retry';
          args.push('--stage', r.stage, '--retry-findings');
          if (b.response) args.push('--fix-direction=' + b.response);
        }
        if (b.action === 'continue-to-handoff') {
          if (!continuationPlan(r) || !b.confirmed || b.limits) throw Error('Confirm the current continuation plan.');
          command = 'retry';
          args.push('--stage', r.stage, '--continue-to-handoff');
        }
        if (b.action === 'extend-fixes' || b.action === 'revalidate-fixes') {
          const option = recoveryOption(r);
          if (!option || option.action !== b.action || b.limits) throw Error('Recovery is unavailable on this run.');
          command = 'retry';
          args.push('--stage', r.stage);
          if (option.action === 'extend-fixes') {
            args.push('--max-fixes', String(option.limit + 1));
            if (option.attempts) {
              if (!b.confirmed) throw Error('Confirm both fix limits before resuming.');
              args.push('--limit', 'findingAttempts=' + (option.attempts + 1));
            }
          } else args.push('--revalidate-fixes', '--revision', option.head);
        }
        if (b.action === 'resume' && r.status === 'blocked') {
          command = 'retry';
          args.push('--stage', r.stage);
        }
        if (b.action === 'respond') {
          if (!b.response) throw Error('Enter your answer or instructions.');
          if (b.resume) args.push('--resume');
          if (b.edits) args.push('--stage', 'implement');
        }
      }
      const flags = Object.entries(b.limits ?? {}).map(([k, v]) => k + '=' + v);
      runLimits(flags);
      for (const value of flags) args.push('--limit', value);
      if (b.task) args.push('--task=' + b.task);
      else args.push('--', b.ticket!);
      if (b.action === 'respond') args.push(b.response!);
      let stdout: string;
      let upload: string | undefined;
      try {
        if (b.image) {
          if (b.action !== 'respond' || !b.edits || !b.resume || !b.ticket)
            throw Error('An image can only accompany manual QA feedback.');
          const bytes = Buffer.from(b.image, 'base64');
          const extension = feedbackImageType(bytes);
          upload = mkdtempSync(join(root, '.feedback-upload-'));
          const image = join(upload, 'attachment.' + extension);
          writeFileSync(image, bytes, { mode: 0o600, flag: 'wx' });
          args.unshift('--feedback-image', image);
        }
        ({ stdout } = await exec(
          process.execPath,
          [
            fileURLToPath(new URL('./cli.ts', import.meta.url)),
            command,
            ...args,
          ],
          {
            env: { ...process.env, DEVLOOP_HOME: root },
            maxBuffer: 256 * 1024,
          },
        ));
      } catch (e) {
        throw Error(
          String((e as { stderr?: string }).stderr || 'Devloop command failed')
            .trim()
            .slice(-4000),
        );
      } finally {
        if (upload) rmSync(upload, { recursive: true, force: true });
      }
      json(res, 200, { message: stdout.trim() });
    } catch (error) {
      json(res, 400, {
        error:
          error instanceof z.ZodError
            ? error.issues
                .map((i) => i.path.join('.') + ' ' + i.message)
                .join(', ')
            : (error as Error).message,
      });
    }
  });
}
export async function startDashboard(root: string, port: number) {
  const server = dashboardServer(root),
    url = 'http://127.0.0.1:' + port;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    startReviewWatch(root);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
    const data = await fetch(url + '/api/identity', {
      signal: AbortSignal.timeout(1500),
      redirect: 'error',
    })
      .then((r) => r.json())
      .catch(() => null);
    if (data?.devloop !== createHash('sha256').update(root).digest('hex'))
      throw Error('Port in use. Choose another with --port.');
  }
  return url;
}
