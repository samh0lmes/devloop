import type { Run, Store } from './state.ts';
import { Infrastructure } from './contract.ts';
import { provisionalLimits, type Limits } from './config.ts';
import {
  closeSync,
  constants,
  fstatSync,
  globSync,
  openSync,
  readdirSync,
  readSync,
} from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { z } from 'zod';

const record = z.object({
  thread_id: z.string().min(1),
  turn_id: z.string().min(1),
  response_id: z.string().min(1),
  model: z.string().nullish(),
  usage: z.object({
    input_tokens: z.int().nonnegative(),
    cached_input_tokens: z.int().nonnegative(),
    output_tokens: z.int().nonnegative(),
  }),
});
const sums = `count(*) responses, coalesce(sum(input),0) grossInput,
  coalesce(sum(cached),0) cachedInput, coalesce(sum(input-cached),0) uncachedInput,
  coalesce(sum(output),0) output, coalesce(sum(input-cached+output),0) uncachedPlusOutput,
  coalesce(sum(input+output),0) grossTokens`;
type Totals = {
  responses: number;
  grossInput: number;
  cachedInput: number;
  uncachedInput: number;
  output: number;
  uncachedPlusOutput: number;
  grossTokens: number;
};
export function totals(r: Run, db: Store) {
  return db.db
    .prepare('SELECT ' + sums + ' FROM responses WHERE run=?')
    .get(r.id) as Totals;
}
export function usageReport(r: Run, db: Store) {
  const group = (field: 'stage' | 'model') =>
    db.db
      .prepare(
        'SELECT ' +
          field +
          ', ' +
          sums +
          ' FROM responses WHERE run=? GROUP BY ' +
          field +
          ' ORDER BY ' +
          field,
      )
      .all(r.id);
  db.db.exec('BEGIN');
  try {
    return {
      accounting:
        r.ledgerVersion === 1
          ? 'response ledger'
          : 'legacy run awaiting reconciliation',
      total: totals(r, db),
      byStage: group('stage'),
      byModel: group('model'),
      byProvider: db.db.prepare(
        "SELECT CASE WHEN thread LIKE 'claude:%' THEN 'claude' ELSE 'codex' END provider, " +
          sums + ' FROM responses WHERE run=? GROUP BY provider ORDER BY provider',
      ).all(r.id),
      incompleteClaudeInvocations: db.db.prepare(
        "SELECT count(*) n FROM events WHERE ticket=? AND json_extract(payload,'$.event')='claude_usage_incomplete'",
      ).get(r.key)?.n,
      byImplementationAttempt: db.db
        .prepare(
          'SELECT attempt, ' +
            sums +
            " FROM responses WHERE run=? AND stage='implement' GROUP BY attempt ORDER BY attempt",
        )
        .all(r.id),
    };
  } finally {
    db.db.exec('COMMIT');
  }
}

export class BudgetPause extends Error {
  detail: NonNullable<Run['limitStop']>;
  constructor(
    r: Run,
    metric: string,
    used: number,
    limit: number,
    attempt?: number,
  ) {
    super(metric + ' limit reached (' + used + ' / ' + limit + ')');
    this.detail = {
      metric,
      used,
      limit,
      stage: r.stage,
      ...(attempt === undefined ? {} : { attempt }),
    };
  }
}
export function threshold(
  r: Run,
  db: Store,
  metric: string,
  used: number,
  limit: number,
  enforce: boolean,
  attempt?: number,
) {
  const key = attempt === undefined ? metric : metric + '@' + attempt;
  if (used >= limit * 0.8 && r.warnings?.[key] !== limit) {
    (r.warnings ??= {})[key] = limit;
    db.save(r, 'budget_warning', {
      metric,
      used,
      limit,
      attempt,
      threshold: 0.8,
    });
  }
  if (enforce && used >= limit)
    throw new BudgetPause(r, metric, used, limit, attempt);
}
export function checkUsage(r: Run, db: Store) {
  const u = totals(r, db);
  r.tokens = u.grossTokens;
  // Record every warning even if multiple limits are crossed by the same response.
  const checks: [string, number, number, number?][] = [
    ['uncachedPlusOutput', u.uncachedPlusOutput, r.limits.uncachedPlusOutput],
    ['grossTokens', u.grossTokens, r.limits.tokens],
    ['outputTokens', u.output, r.limits.outputTokens],
  ];
  if (r.stage === 'implement' && r.implementationAttempt !== undefined) {
    const row = db.db
      .prepare(
        "SELECT count(*) n FROM responses WHERE run=? AND stage='implement' AND attempt=?",
      )
      .get(r.id, r.implementationAttempt)!;
    checks.push([
      'responsesPerAttempt',
      Number(row.n),
      r.limits.responsesPerAttempt,
      r.implementationAttempt,
    ]);
  }
  for (const [name, used, max, attempt] of checks)
    threshold(r, db, name, used, max, false, attempt);
  for (const [name, used, max, attempt] of checks)
    if (used >= max) throw new BudgetPause(r, name, used, max, attempt);
}

type Reservation = {
  time: number;
  turn: number;
  attempt: number;
  stage: string;
};
function reservations(r: Run, db: Store): Reservation[] {
  return db.db
    .prepare(
      "SELECT time,stage,payload FROM events WHERE ticket=? AND json_extract(payload,'$.event')='reserve_agent_turn' ORDER BY n",
    )
    .all(r.key)
    .map((row) => {
      const e = JSON.parse(String(row.payload));
      return {
        stage: String(row.stage),
        time: Date.parse(String(row.time)),
        turn: e.turn,
        attempt: e.attempt ?? e.turn,
      };
    });
}
function children(path: string) {
  try {
    return readdirSync(path, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
}
// In 0.175.0 the SDK completion counters are thread totals. The pinned CLI also
// appends one token_usage_record per provider response to its persistent rollout.
export class RolloutMeter {
  private offsets = new Map<
    string,
    { ino: number; bytes: number; pending: Buffer[] }
  >();
  private liveAttempt?: number;
  private nativePaths = new Map<string, string>();
  followAttempt(attempt: number) {
    this.liveAttempt = attempt;
  }
  private history: Reservation[];
  private db: Store;
  private run: Run;
  constructor(r: Run, db: Store) {
    this.run = r;
    this.db = db;
    this.history = reservations(r, db);
  }
  private ingest(line: Buffer, role: string) {
    if (!line.includes('"token_usage_record"')) return;
    let e;
    try {
      e = JSON.parse(line.toString());
    } catch {
      throw new Infrastructure('Malformed response rollout JSON');
    }
    if (e.type !== 'token_usage_record') return;
    const parsed = record.safeParse(e.payload);
    if (
      !parsed.success ||
      parsed.data.usage.cached_input_tokens > parsed.data.usage.input_tokens
    )
      throw new Infrastructure(
        'Invalid Codex response usage; check the pinned runner version',
      );
    const p = parsed.data,
      u = p.usage,
      r = this.run;
    const stage = role === 'implementation' || role === 'remediation' ? 'implement' :
      role.startsWith('qa-') ? 'checks' : role === 'ticket' ? 'fetch' : 'review';
    const old = this.db.db
      .prepare(
        'SELECT * FROM responses WHERE run=? AND thread=? AND response=?',
      )
      .get(r.id, p.thread_id, p.response_id);
    if (old) {
      if (
        old.input !== u.input_tokens ||
        old.cached !== u.cached_input_tokens ||
        old.output !== u.output_tokens ||
        old.codex_turn !== p.turn_id ||
        old.stage !== stage ||
        old.model !== (p.model ?? 'unknown')
      )
        throw new Infrastructure(
          'Conflicting Codex records for the same response ID',
        );
      return;
    }
    const previous = this.db.db
      .prepare(
        'SELECT attempt FROM responses WHERE run=? AND thread=? AND codex_turn=? LIMIT 1',
      )
      .get(r.id, p.thread_id, p.turn_id);
    const at = Date.parse(e.timestamp);
    const reservation =
      this.history.findLast((x) => x.stage === stage && x.time <= at)
        ?.attempt ?? (role === 'ticket' ? 1 : undefined) ?? (role.includes('-') ? Number(role.split('-').at(-1)) : undefined);
    const attempt = Number(
      previous?.attempt ?? this.liveAttempt ?? reservation,
    );
    if (!Number.isSafeInteger(attempt) || attempt < 1)
      throw new Infrastructure(
        'Cannot attribute a Codex response to a reserved attempt',
      );
    this.db.db
      .prepare(
        'INSERT INTO responses(run,thread,response,codex_turn,stage,model,attempt,input,cached,output) VALUES(?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        r.id,
        p.thread_id,
        p.response_id,
        p.turn_id,
        stage,
        p.model ?? 'unknown',
        attempt,
        u.input_tokens,
        u.cached_input_tokens,
        u.output_tokens,
      );
  }
  private read(path: string, role: string) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      let cursor = this.offsets.get(path);
      if (!cursor || cursor.ino !== stat.ino || stat.size < cursor.bytes) {
        cursor = { ino: stat.ino, bytes: 0, pending: [] };
        this.offsets.set(path, cursor);
      }
      if (cursor.bytes === stat.size) return;
      const buffer = Buffer.allocUnsafe(
        Math.min(65536, stat.size - cursor.bytes),
      );
      while (cursor.bytes < stat.size) {
        const n = readSync(
          fd,
          buffer,
          0,
          Math.min(buffer.length, stat.size - cursor.bytes),
          cursor.bytes,
        );
        if (!n) break;
        const chunk = buffer.subarray(0, n);
        let start = 0,
          end;
        while ((end = chunk.indexOf(10, start)) !== -1) {
          const tail = chunk.subarray(start, end);
          this.ingest(
            cursor.pending.length
              ? Buffer.concat([...cursor.pending, tail])
              : tail,
            role,
          );
          cursor.pending = [];
          start = end + 1;
        }
        if (start < n) cursor.pending.push(Buffer.from(chunk.subarray(start)));
        cursor.bytes += n;
      }
    } finally {
      closeSync(fd);
    }
  }
  scan(onlyRole?: string) {
    const root = join(this.run.dir, 'sessions');
    const native = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
    for (const [role, ids] of Object.entries(this.run.nativeSessions ?? {})) {
      if (onlyRole && role !== onlyRole) continue;
      for (const id of ids) {
        if (!/^[a-f0-9-]{36}$/i.test(id)) continue;
        const path = this.nativePaths.get(id) ?? globSync('*/*/*/rollout-*-' + id + '.jsonl', { cwd: native })[0];
        if (path) {
          this.nativePaths.set(id, path);
          this.read(join(native, path), role);
        }
      }
    }
    const walk = (path: string, role: string) => {
      for (const e of children(path)) {
        if (e.isDirectory()) walk(join(path, e.name), role);
        else if (e.isFile() && e.name.endsWith('.jsonl'))
          this.read(join(path, e.name), role);
      }
    };
    for (const e of children(root)) {
      if (
        !e.isDirectory() ||
        (onlyRole && onlyRole !== e.name) ||
        !/^(implementation|remediation|review-[0-9]+|qa-[0-9]+)$/.test(e.name)
      )
        continue;
      const home = join(root, e.name);
      if (children(home).some((d) => d.name === 'sessions' && d.isDirectory()))
        walk(join(home, 'sessions'), e.name);
    }
  }
}

type Receipt = z.infer<typeof record>['usage'];
export function recordClaudeResponse(
  r: Run, db: Store, thread: string, id: string, model: string, receipt: unknown,
) {
  const u = record.shape.usage.parse(receipt);
  if (!thread || !id || !model || u.cached_input_tokens > u.input_tokens)
    throw new Infrastructure('Invalid Claude Code response usage');
  db.db.prepare(
    `INSERT INTO responses(run,thread,response,codex_turn,stage,model,attempt,input,cached,output)
     VALUES(?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(run,thread,response) DO UPDATE SET
       input=max(input,excluded.input), cached=max(cached,excluded.cached),
       output=max(output,excluded.output)`,
  ).run(
    r.id, 'claude:' + thread, id, String(r.turns), r.stage, model,
    r.stage === 'implement' ? (r.implementationAttempt ?? r.turns) : Math.max(1, r.turns),
    u.input_tokens, u.cached_input_tokens, u.output_tokens,
  );
  r.tokens = totals(r, db).grossTokens;
  checkUsage(r, db);
}
function verifyReceipt(r: Run, db: Store, thread: string, usage: Receipt) {
  const parsed = record.shape.usage.safeParse(usage);
  if (
    !thread ||
    !parsed.success ||
    usage.cached_input_tokens > usage.input_tokens
  )
    throw new Infrastructure('Invalid Codex completion reference');
  const t = db.db
    .prepare('SELECT ' + sums + ' FROM responses WHERE run=? AND thread=?')
    .get(r.id, thread) as Totals;
  if (
    !t.responses ||
    t.cachedInput < usage.cached_input_tokens ||
    t.uncachedInput < usage.input_tokens - usage.cached_input_tokens ||
    t.output < usage.output_tokens
  )
    throw new Infrastructure(
      'Response ledger differs from Codex thread counters: missing retained records for ' +
        thread,
    );
}
// Recover from partial execution using the response rows as the sole source of totals.
export function reconcile(
  r: Run,
  db: Store,
  defaults: Limits = provisionalLimits,
) {
  r.limits = { ...defaults, ...r.limits };
  new RolloutMeter(r, db).scan();
  if (!r.ledgerVersion) {
    const latest = new Map<
      string,
      {
        input_tokens: number;
        cached_input_tokens: number;
        output_tokens: number;
      }
    >();
    let session: string | undefined,
      recorded = 0,
      started: number | undefined,
      elapsed = 0,
      last = 0;
    for (const row of db.logs(r.key)) {
      const e = JSON.parse(String(row.payload)),
        at = Date.parse(String(row.time));
      last = at;
      if (e.event === 'start' && started === undefined) started = at;
      if (
        [
          'paused',
          'blocked',
          'done',
          'cancelled',
          'manual_retry',
          'recover_interrupted_stage',
        ].includes(e.event) &&
        started !== undefined
      ) {
        elapsed += Math.max(0, at - started);
        started = undefined;
      }
      if (e.event === 'reserve_agent_turn') session = undefined;
      if (e.event === 'agent_session') session = e.session;
      if (e.event === 'usage') {
        if (!session)
          throw new Infrastructure(
            'Cannot reconcile legacy usage without a session ID',
          );
        latest.set(session, e.usage);
        recorded += e.usage.input_tokens + e.usage.output_tokens;
      }
    }
    if (recorded !== r.tokens)
      throw new Infrastructure(
        'Legacy accounting is incomplete: saved gross differs from its completion ledger',
      );
    for (const [thread, u] of latest) verifyReceipt(r, db, thread, u);
    r.activeMs =
      elapsed + (started === undefined ? 0 : Math.max(0, last - started));
    if (r.inflight && r.stage === 'implement')
      r.implementationAttempt = reservations(r, db).findLast(
        (x) => x.stage === 'implement',
      )?.attempt;
    r.ledgerVersion = 1;
    r.tokens = totals(r, db).grossTokens;
    db.save(r, 'usage_reconciled', {
      legacyGross: recorded,
      grossTokens: r.tokens,
    });
  } else r.tokens = totals(r, db).grossTokens;
  for (const row of db.db
    .prepare(
      "SELECT payload FROM events WHERE ticket=? AND json_extract(payload,'$.event')='completion_reference'",
    )
    .all(r.key)) {
    const e = JSON.parse(String(row.payload));
    verifyReceipt(r, db, e.thread, e.usage);
  }
}

export async function meterAgent<T>(
  r: Run,
  db: Store,
  role: string,
  signal: AbortSignal,
  run: (
    signal: AbortSignal,
    complete: (
      thread: string,
      usage: {
        input_tokens: number;
        cached_input_tokens: number;
        output_tokens: number;
      },
    ) => void,
  ) => Promise<T>,
) {
  const meter = new RolloutMeter(r, db),
    ctrl = new AbortController();
  const combined = AbortSignal.any([signal, ctrl.signal]);
  let fault: Error | undefined,
    completion: { thread: string; usage: Receipt } | undefined;
  const scan = () => {
    meter.scan(role);
    checkUsage(r, db);
  };
  const tick = () => {
    if (fault) return;
    try {
      scan();
    } catch (e) {
      fault =
        e instanceof BudgetPause || e instanceof Infrastructure
          ? e
          : new Infrastructure('Usage monitor failed: ' + (e as Error).message);
      ctrl.abort(fault);
    }
  };
  tick();
  if (fault) throw fault;
  meter.followAttempt(
    r.stage === 'implement' ? (r.implementationAttempt ?? r.turns) : Math.max(1, r.turns),
  );
  const initialResponses = totals(r, db).responses;
  const timer = setInterval(tick, 150);
  try {
    const result = await run(combined, (thread, u) => {
      completion = { thread, usage: u };
      db.save(r, 'completion_reference', completion);
    });
    // container() waits for the worker to exit and the session file to be flushed.
    scan();
    if (!completion)
      throw new Infrastructure(
        'Missing completion telemetry from the Codex worker',
      );
    verifyReceipt(r, db, completion.thread, completion.usage);
    if (totals(r, db).responses === initialResponses)
      throw new Infrastructure(
        'Missing per-response telemetry for this invocation',
      );
    return result;
  } finally {
    clearInterval(timer);
    // Include any final response produced while the container was stopping.
    scan();
    if (fault) throw fault;
  }
}
