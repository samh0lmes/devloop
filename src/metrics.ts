import type { Run, Store } from './state.ts';
import { trackingSummary } from './findings.ts';

/** Why an agent turn ran. Recorded on each reserve_agent_turn event and used to attribute usage. */
export function turnKind(r: Run, completedReviews: number) {
  if (r.stage === 'review') return r.verificationRetry ? 'review-retry' : completedReviews ? 'review-verify' : 'review-initial';
  return r.remediating ? 'implement-' + (r.fixKind ?? 'review') : 'implement-initial';
}

type Row = { turns: number; input: number; cached: number; uncached: number; output: number; seconds: number };
const empty = (): Row => ({ turns: 0, input: 0, cached: 0, uncached: 0, output: 0, seconds: 0 });
const finishing = new Set(['implementation_result', 'review', 'review_response', 'qa_assessment']);
const interventions = new Set(['awaiting_human_input', 'awaiting_manual_qa', 'blocked', 'paused', 'human_response', 'manual_retry']);

/**
 * Per-run evaluation data derived from the existing ledger and event log. Usage is whatever the
 * provider reported; nothing is estimated. Runs recorded before turns carried a kind fall back to
 * ordering: the first implementation and the first review are "initial".
 */
export function runMetrics(db: Store, r: Run) {
  type Event = { n: number; at: number } & Record<string, any>;
  const events: Event[] = db.db.prepare('SELECT n,time,payload FROM events WHERE ticket=? ORDER BY n').all(r.key)
    .map((e) => ({ n: Number(e.n), at: Date.parse(String(e.time)), ...JSON.parse(String(e.payload)) }));
  const reserves = events.filter((e) => e.event === 'reserve_agent_turn');
  let seenImplement = false;
  let seenReview = false;
  const turns = reserves.map((e) => {
    const finish = events.find((x) => x.n > e.n && finishing.has(x.event));
    const role = e.role === 'qa' ? 'qa' : undefined;
    let kind: string = role ?? e.kind;
    if (!kind) {
      // Legacy event: infer from the stage that was current when the turn was reserved.
      const stage = String(db.db.prepare('SELECT stage FROM events WHERE n=?').get(e.n)?.stage);
      if (stage === 'review') kind = seenReview ? 'review-verify' : 'review-initial';
      else kind = seenImplement ? 'implement-remediation' : 'implement-initial';
      if (stage === 'review') seenReview = true;
      else seenImplement = true;
    }
    return { turn: Number(e.turn), attempt: Number(e.attempt ?? e.turn), round: e.round as number | undefined, kind,
      seconds: finish ? Math.max(0, (finish.at - e.at) / 1000) : 0 };
  });
  const byStage = (stage: string, attempt: number) => {
    if (stage === 'fetch') return 'fetch';
    if (stage === 'checks') return 'qa';
    if (stage === 'implement') return turns.findLast((t) => t.attempt === attempt && t.kind.startsWith('implement'))?.kind ?? 'implement-initial';
    if (stage === 'review') return turns.find((t) => t.turn === attempt && t.kind.startsWith('review'))?.kind ?? 'review-initial';
    return stage;
  };
  const usage = db.db.prepare(
    'SELECT stage,attempt,model,count(*) responses,sum(input) input,sum(cached) cached,sum(output) output FROM responses WHERE run=? GROUP BY stage,attempt,model',
  ).all(r.id);
  const total = empty();
  const byKind: Record<string, Row> = {};
  const byRound: Record<string, Row> = {};
  for (const row of usage) {
    const kind = byStage(String(row.stage), Number(row.attempt));
    const into = [total, (byKind[kind] ??= empty())];
    const round = turns.find((t) => t.kind.startsWith('review') && t.turn === Number(row.attempt))?.round;
    if (String(row.stage) === 'review' && round !== undefined) into.push(byRound['review round ' + round] ??= empty());
    for (const target of into) {
      target.input += Number(row.input);
      target.cached += Number(row.cached);
      target.uncached += Number(row.input) - Number(row.cached);
      target.output += Number(row.output);
    }
  }
  for (const t of turns) {
    (byKind[t.kind] ??= empty()).turns++;
    byKind[t.kind].seconds += t.seconds;
    total.turns++;
    total.seconds += t.seconds;
  }
  const rounds = events.filter((e) => e.event === 'review').map((e) => ({
    round: e.round as number, findings: (e.result?.findings ?? []).length, ...(e.tracking ?? {}),
  }));
  return {
    ticket: r.key, status: r.status, stage: r.stage, reviewRounds: r.rounds, agentTurns: r.turns,
    total, byKind, byReviewRound: byRound, rounds,
    findings: trackingSummary(r.findings),
    // Reviewer verification failures and implementation remediation are counted separately.
    counters: {
      remediationAttempts: (r.findings ?? []).reduce((n, f) => n + f.attempts, 0),
      verificationOmissions: (r.findings ?? []).reduce((n, f) => n + (f.unverified ?? 0), 0),
      verificationRetriesInUse: r.verificationRetries ?? 0,
      checkFixes: r.checkFixes ?? 0,
    },
    prechecks: events.filter((e) => e.event === 'precheck').map((e) => ({
      head: e.head, failed: (e.results ?? []).filter((c: any) => c.exit !== null && c.exit !== 0).map((c: any) => c.name),
    })),
    interventions: events.filter((e) => interventions.has(e.event)).map((e) => ({
      event: e.event, stage: String(db.db.prepare('SELECT stage FROM events WHERE n=?').get(e.n)?.stage),
      reason: e.reason ?? e.question?.question ?? undefined, at: new Date(e.at).toISOString(),
    })),
  };
}
