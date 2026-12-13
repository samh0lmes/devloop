import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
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
import { controlVersion, show } from './status.ts';
import { privateJSON, protectProject } from './redact.ts';
import { installed } from './doctor.ts';

const exec = promisify(execFile);
const files = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
]);
const model = z.string().regex(/^[a-zA-Z0-9][\w./:-]{0,127}$/);
const control = z.strictObject({
  action: z.enum(['run', 'respond', 'resume', 'pause', 'cancel', 'delete', 'budget']),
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
  confirmed: z.boolean().optional(),
  response: z.string().trim().min(1).max(16000).optional(),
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
  if (r.status === 'blocked') {
    if (r.stage === 'handoff' && r.reason.startsWith('Browser QA is unverified'))
      return {
        title: 'Fix browser QA before retrying',
        detail: 'Open Budgets & details to see what blocked the scenarios. Restore the test environment, then retry verification on the reviewed commit. Keep the current budget.',
      };
    return {
      title: 'Resolve the blocker before retrying',
      detail: 'Use the reason above to fix the prerequisite, then retry the current stage at the existing budget.',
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
function summary(r: Run, db: Store) {
  const review = ['paused', 'blocked', 'awaiting_human_input'].includes(r.status)
    ? latestReview(r, db)
    : undefined;
  return {
    ticket: r.key,
    project: r.project,
    title: r.ticket?.title,
    status: r.status,
    stage: r.stage,
    head: r.head,
    started: r.started,
    question: r.pendingInput,
    reason: r.reason,
    kind: r.failureKind,
    limits: r.limits,
    limitStop: r.limitStop,
    resumeAdvice: resumeAdvice(r, review),
    rounds: r.rounds,
    latestReview: review && {
      round: review.round,
      head: review.head,
      current: review.current,
      summary: review.summary,
      counts: review.counts,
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
async function readBody(req: IncomingMessage) {
  const parts: Buffer[] = [];
  let bytes = 0;
  for await (const part of req) {
    bytes += part.length;
    if (bytes > 100000) throw Error('Request too large');
    parts.push(part);
  }
  return control.parse(JSON.parse(Buffer.concat(parts).toString()));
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
          models: resolveModels(cfg, p, {}),
          qaAgent: !!(p.models?.qa?.provider || cfg.models.qa?.provider),
          customRemediation: !!(p.models?.remediation || cfg.models.remediation),
          providers: installed(),
          limits: { ...cfg.limits, ...p.limits },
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
          aliases: Object.keys(cfg.aliases),
          efforts: effort.options,
          runs,
        });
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
        return json(
          res,
          200,
          readStore(root, name, (db) => {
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
              detail: show(r, db),
              latestReview: latestReview(r, db),
              logs,
              older: more ? logs.at(-1)?.n : null,
            };
          }),
        );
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
      if (b.action === 'run') {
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
      } else {
        const r = readStore(root, name, (db) => db.load(b.ticket!));
        if (!r || b.version !== controlVersion(r))
          throw Error('Run changed. Refresh and try again.');
        args.push('--if-version', b.version);
        if (b.action === 'delete') {
          if (!b.confirmed) throw Error('Confirm deletion before continuing.');
          args.push('--confirm');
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
      try {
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
