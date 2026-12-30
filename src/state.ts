import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Project, Limits, StageModels } from './config.ts';
import type { TrackedFinding } from './findings.ts';
import { sendMacNotification, runNotice } from './notify.ts';
import { tryLease } from './leases.ts';
import { privateJSON, protectProject, redact } from './redact.ts';
import type {
  BrowserObservation,
  Dependency,
  BrowserScenario,
  HumanQuestion,
  Implementation,
  Review,
} from './contract.ts';
export type Stage =
  | 'preflight'
  | 'fetch'
  | 'prepare'
  | 'setup'
  | 'implement'
  | 'snapshot'
  | 'draft'
  | 'precheck'
  | 'review'
  | 'checks'
  | 'teardown'
  | 'publish'
  | 'ci'
  | 'handoff'
  | 'done';
export type Ticket = {
  identifier: string;
  title: string;
  description: string;
  url: string;
  labels: string[];
  comments: string[];
  links: unknown[];
};
export type Check = { name: string; exit: number | null; output: string; command?: string[]; status?: 'blocked' | 'skipped' };
export type BrowserArtifact = {
  scenario: string; label: string; file: string; digest: string; url?: string;
};
export type QAArtifacts = {
  head: string; directory: string; images: BrowserArtifact[]; issues: string[]; uploadIssues?: string[];
};
export type BrowserEvidence = {
  head: string;
  deploymentHead?: string;
  scenarios: (BrowserScenario & {
    status: BrowserObservation['status'] | 'unverified';
    observed?: string;
    evidence?: 'synthetic' | 'provider';
  })[];
  issues: string[];
  attempted?: boolean;
};
export interface Run {
  failureKind?:
    | 'budget'
    | 'interruption'
    | 'implementation'
    | 'decision'
    | 'infrastructure'
    | 'orchestration';
  id: string;
  key: string;
  project: string;
  p: Project;
  execution?: import('./execution.ts').Execution;
  fixIterations?: number;
  browserIterations?: number;
  finalFixHead?: string;
  finalChecks?: string[];
  coverageRepair?: boolean;
  revalidateHead?: string;
  fixCoverage?: { head: string; criteria: import('./contract.ts').FixEvidence['coverage']; unverified?: import('./contract.ts').FixEvidence['unverified'] };
  browserRisk?: boolean;
  limits: Limits;
  models: StageModels;
  stage: Stage;
  pendingInput?: HumanQuestion & { stage: Stage; head?: string };
  decisions?: {
    question?: Run['pendingInput'];
    verification?: { id: string; yes: boolean };
    response: string;
    resolution?: 'answered' | 'defer-verification';
    at: string;
    stage: Stage;
    head?: string;
  }[];
  dependencies?: Dependency[];
  implementationDecisionCount?: number;
  remediating?: boolean;
  // Why the implementer is running again; used to attribute usage and bound retries.
  fixKind?: 'check' | 'review' | 'ci' | 'human';
  checkFixes?: number;
  precheck?: { head: string; results: Check[] };
  findings?: TrackedFinding[];
  findingsRound?: string;
  // Blockers the latest verdict gave no disposition for, and the focused re-reviews spent on them.
  unverified?: string[];
  verificationRetries?: number;
  verificationRetry?: boolean;
  remediationSession?: string;
  qaAgent?: boolean;
  qaAssessment?: { head: string; notes: string[]; findings: string[] };
  qaThread?: { id: string; turn: number; head: string };
  reviewThread?: { id: string; turn: number; head: string };
  status:
    | 'awaiting_human_input'
    | 'awaiting_manual_qa'
    | 'ready'
    | 'running'
    | 'paused'
    | 'blocked'
    | 'completed'
    | 'cancelled'
    | 'done';
  started: number;
  deadline: number;
  rounds: number;
  turns: number;
  tokens: number;
  ledgerVersion?: 1;
  activeMs?: number;
  clockAt?: number;
  implementationAttempt?: number;
  limitStop?: {
    metric: string;
    used: number;
    limit: number;
    stage: Stage;
    attempt?: number;
  };
  warnings?: Record<string, number>;

  retries: number;
  inflight: boolean;
  reason: string;
  processedComments?: string[];
  pendingReviews?: { original: string; threads: ReturnType<typeof import('./reviews.ts').reviewThreads>['threads'] };
  manualApproval?: string;
  manualFeedback?: boolean;
  feedbackImage?: string;
  workspace?: { port: number; head: string; started: number };
  workspaceError?: string;
  workspaceAgentPid?: number;
  phase?: 'tests' | 'browser';
  stageStarted?: number;
  publishedHead?: string;
  ci?: {
    head: string;
    workflow: string;
    intentAt?: number;
    allowRedispatch?: boolean;
    id?: number;
    url?: string;
    conclusion?: string;
  };
  browserEvidence?: BrowserEvidence;
  browserRerun?: { at: string; source: 'pull-request' | 'local'; passed: boolean; evidence: BrowserEvidence; artifacts?: string };
  browserRerunError?: string;
  qaArtifacts?: QAArtifacts;
  reviewerRequested?: string;
  assignedTo?: string;
  branch: string;
  checkout?: string;
  priorReviewRounds?: number;
  reviewAfterSetup?: boolean;
  checksAfterSetup?: boolean;
  dir: string;
  ticket?: Ticket;
  task?: string;
  nativeSessions?: Record<string, string[]>;
  base?: string;
  head?: string;
  session?: string;
  summary?: Implementation;
  approval?: string;
  reviewedHead?: string;
  verified?: string;
  verificationDeferral?: { head: string; criteria: string[]; at: string; humanReported?: boolean; manualAcceptance?: boolean; checksCompleted?: boolean };
  checksHead?: string;
  review?: Review;
  checks?: Check[];
  feedback?: string;
  findingDirection?: string;
  pr?: string;
  browserNeeded?: boolean;
  // Set by the developer to finish without browser QA. The PR discloses it; nothing is verified in a browser.
  browserWaived?: { at: string; head?: string };
}
export function newRun(
  root: string,
  name: string,
  key: string,
  p: Project,
  models: StageModels,
  limits: Limits,
): Run {
  const id = randomUUID(),
    started = Date.now();
  return {
    id,
    key,
    project: name,
    p,
    limits,
    models,
    stage: 'preflight',
    status: 'ready',
    started,
    deadline: started + limits.minutes * 60000,
    rounds: 0,
    turns: 0,
    tokens: 0,
    ledgerVersion: 1,
    activeMs: 0,
    retries: 0,
    inflight: false,
    reason: '',
    branch: 'devloop/' + key.toLowerCase() + '-' + id.slice(0, 8),
    dir: join(root, name, 'runs', id),
  };
}
/** Login default values live only in the private config; a run's saved snapshot never carries them. */
export function withoutCredentials<T extends { p?: Project }>(r: T): T {
  const login = r.p?.browser?.external?.login;
  if (!login?.defaults) return r;
  const { defaults: _removed, ...rest } = login;
  return { ...r, p: { ...r.p!, browser: { ...r.p!.browser!, external: { ...r.p!.browser!.external!, login: rest } } } };
}
function readRun(data: unknown) {
  const run = JSON.parse(String(data)) as Run;
  // Older runs called independently verified findings "resolved".
  for (const finding of run.findings ?? [])
    if (String(finding.status) === 'resolved') finding.status = 'verified';
  protectProject(run.p);
  return run;
}

export class Store {
  db: DatabaseSync;
  path: string;
  constructor(path: string, readOnly = false) {
    this.path = path;
    if (readOnly) {
      this.db = new DatabaseSync(join(path, 'state.sqlite'), {
        readOnly: true,
      });
      this.db.exec('PRAGMA busy_timeout=3000');
      return;
    }
    mkdirSync(path, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(path, 'state.sqlite'));
    this.db.exec(`PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS runs(ticket TEXT PRIMARY KEY,data TEXT NOT NULL,cancel INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS responses(
      run TEXT NOT NULL, thread TEXT NOT NULL, response TEXT NOT NULL, codex_turn TEXT NOT NULL,
      stage TEXT NOT NULL, model TEXT NOT NULL, attempt INTEGER NOT NULL,
      input INTEGER NOT NULL, cached INTEGER NOT NULL, output INTEGER NOT NULL,
      PRIMARY KEY(run,thread,response));
    CREATE INDEX IF NOT EXISTS response_turn ON responses(run,thread,codex_turn);
    CREATE TABLE IF NOT EXISTS events(n INTEGER PRIMARY KEY,ticket TEXT,time TEXT,stage TEXT,payload TEXT);`);
    this.scrubCredentials();
  }
  // Rewrites snapshots saved before login defaults were kept out of them. History is kept.
  private scrubCredentials() {
    const rows = this.db.prepare(`SELECT ticket,data FROM runs WHERE data LIKE '%"defaults"%'`).all();
    let changed = false;
    for (const row of rows) {
      const run = JSON.parse(String(row.data)) as Run;
      const clean = withoutCredentials(run);
      if (clean === run) continue;
      this.db.prepare('UPDATE runs SET data=? WHERE ticket=?').run(JSON.stringify(clean), row.ticket);
      changed = true;
    }
    // Rewriting alone leaves the old bytes in free pages and the WAL.
    if (changed) this.db.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM');
  }
  lock(key?: string) {
    if (key) {
      if (existsSync(join(this.path, 'runner.lock.sqlite'))) this.lock()();
      const release = tryLease(join(this.path, 'leases'), key);
      if (!release) throw Error('A worker already owns ' + key);
      return release;
    }
    // A separate SQLite connection/file owns the foreground lease. The OS releases it on exit.
    const lease = new DatabaseSync(join(this.path, 'runner.lock.sqlite'));
    try {
      lease.exec('PRAGMA busy_timeout=300; BEGIN IMMEDIATE');
    } catch {
      lease.close();
      throw Error('A previous-version worker still owns this project');
    }
    return () => lease.close();
  }
  load(key: string): Run | undefined {
    const row = this.db
      .prepare('SELECT data FROM runs WHERE ticket=?')
      .get(key);
    if (!row) return;
    return readRun(row.data);
  }
  all(): Run[] {
    return this.db
      .prepare('SELECT data FROM runs')
      .all()
      .map(r => readRun(r.data));
  }
  pauseRequested(key: string) {
    return (
      this.db.prepare('SELECT cancel FROM runs WHERE ticket=?').get(key)
        ?.cancel === 2
    );
  }
  requestPause(key: string, id?: string) {
    this.db
      .prepare(
        "UPDATE runs SET cancel=2 WHERE ticket=? AND cancel=0 AND json_extract(data,'$.status')='running' AND (? IS NULL OR json_extract(data,'$.id')=?)",
      )
      .run(key, id ?? null, id ?? null);
  }
  clearPause(key: string) {
    this.db
      .prepare('UPDATE runs SET cancel=0 WHERE ticket=? AND cancel=2')
      .run(key);
  }
  cancelled(key: string) {
    return (
      this.db.prepare('SELECT cancel FROM runs WHERE ticket=?').get(key)
        ?.cancel === 1
    );
  }
  cancel(key: string, id?: string) {
    return this.db.prepare(
      "UPDATE runs SET cancel=1 WHERE ticket=? AND json_extract(data,'$.status') NOT IN ('done','completed') AND (? IS NULL OR json_extract(data,'$.id')=?)",
    ).run(key, id ?? null, id ?? null).changes > 0;
  }
  delete(r: Run) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.db.prepare("DELETE FROM runs WHERE ticket=? AND json_extract(data,'$.id')=?")
        .run(r.key, r.id).changes) throw Error('Run changed. Refresh and try again.');
      this.db.prepare('DELETE FROM events WHERE ticket=?').run(r.key);
      this.db.prepare('DELETE FROM responses WHERE run=?').run(r.id);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  heartbeat(r: Run) {
    const now = Date.now();
    if (r.clockAt === undefined || now - r.clockAt < 1000) return;
    r.activeMs = (r.activeMs ?? 0) + Math.max(0, now - r.clockAt);
    r.clockAt = now;
    this.db
      .prepare("UPDATE runs SET data=? WHERE ticket=? AND cancel<>1 AND json_extract(data,'$.id')=?")
      .run(privateJSON(withoutCredentials(r)), r.key, r.id);
  }
  save(r: Run, event: string, data: unknown = {}) {
    protectProject(r.p);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (event !== 'cancelled' && this.cancelled(r.key)) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.db
        .prepare(
          'INSERT INTO runs(ticket,data) VALUES(?,?) ON CONFLICT(ticket) DO UPDATE SET data=excluded.data',
        )
        .run(r.key, privateJSON(withoutCredentials(r)));
      this.db
        .prepare(
          'INSERT INTO events(ticket,time,stage,payload) VALUES(?,?,?,?)',
        )
        .run(
          r.key,
          new Date().toISOString(),
          r.stage,
          privateJSON({ event, ...Object(data) }),
        );
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    const notice = runNotice(r, event);
    if (notice) {
      const error = sendMacNotification({ title: redact(notice.title), body: redact(notice.body) });
      if (error)
        this.db
          .prepare(
            'INSERT INTO events(ticket,time,stage,payload) VALUES(?,?,?,?)',
          )
          .run(
            r.key,
            new Date().toISOString(),
            r.stage,
            JSON.stringify({ event: 'notification_failed', message: error }),
          );
    }
    return true;
  }
  finishCancellation(r: Run) {
    const saved = this.load(r.key);
    if (!saved || saved.id !== r.id) throw Error('Run changed during cancellation');
    const cancelled: Run = {
      ...saved,
      status: 'cancelled',
      reason: 'Cancelled by user',
      failureKind: 'interruption',
      activeMs: r.activeMs ?? saved.activeMs,
    };
    delete cancelled.clockAt;
    delete cancelled.pendingInput;
    this.save(cancelled, 'cancelled');
    Object.assign(r, cancelled);
    delete r.clockAt;
    delete r.pendingInput;
  }
  completedReviews(
    r: Run,
  ): { head: string; result: Review; round?: number; decisionCount?: number; retry?: boolean }[] {
    return this.db
      .prepare(
        "SELECT payload FROM events WHERE ticket=? AND stage='review' AND json_extract(payload,'$.event')='review' AND json_extract(payload,'$.base')=? ORDER BY n",
      )
      .all(r.key, r.base ?? '')
      .map((row) => JSON.parse(String(row.payload)));
  }
  /** Review rounds used. A verification retry re-asks the same round, so it is not counted. */
  reviewRounds(r: Run) {
    return this.completedReviews(r).filter(({ retry }) => !retry).length;
  }
  stageResult<T>(r: Run, event: 'implementation_result' | 'review' | 'review_response' | 'checks' | 'precheck', acrossResponses = false): T | undefined {
    const row = this.db.prepare(`
      SELECT payload FROM events
      WHERE ticket=? AND stage=? AND json_extract(payload,'$.event')=?
        AND n > COALESCE((
          SELECT max(n) FROM events WHERE ticket=? AND stage=?
            AND (
              json_extract(payload,'$.event')='completed_stage'
              OR (?=0 AND json_extract(payload,'$.event')='human_response')
              OR (json_extract(payload,'$.event')='manual_retry'
                AND (stage='checks' OR json_extract(payload,'$.previous')<>stage))
            )
        ), 0)
      ORDER BY n DESC LIMIT 1`
    ).get(r.key, r.stage, event, r.key, r.stage, Number(acrossResponses));
    if (!row) return;
    const saved = JSON.parse(String(row.payload));
    if (saved.base !== r.base || saved.head !== r.head) return;
    return saved as T;
  }
  logs(key: string) {
    return this.db
      .prepare(
        'SELECT time,stage,payload FROM events WHERE ticket=? ORDER BY n',
      )
      .all(key);
  }
}
