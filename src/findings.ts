import type { FindingCategory, Review, ReviewFinding } from './contract.ts';
import type { Run } from './state.ts';

export type FindingStatus = 'open' | 'resolved' | 'deferred' | 'dismissed';
export type TrackedFinding = Omit<ReviewFinding, 'id' | 'newEvidence'> & {
  id: string;
  status: FindingStatus;
  rationale?: string;
  firstRound: number;
  lastRound: number;
  // Rounds in which a reviewer reported it. Repetition never changes kind or severity.
  seen: number;
  // Remediation passes that were asked to fix it.
  attempts: number;
  // Verification reviews that gave no disposition for it. Counted apart from remediation attempts.
  unverified?: number;
};
export type RoundStats = {
  new: number; repeated: number; resolved: number; dismissed: number;
  reopened: number; omitted: number; downgraded: number; escalationsIgnored: number;
};

const fingerprint = (f: Pick<ReviewFinding, 'file' | 'explanation'>) =>
  f.file + ':' + f.explanation.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').slice(0, 14).join(' ');
const stateFor = (kind: ReviewFinding['kind']): FindingStatus => kind === 'blocking' ? 'open' : 'deferred';

/** Folds one review verdict into the run's tracked findings. Idempotent per round. */
export function reconcile(r: Run, verdict: Review, round: number): RoundStats | undefined {
  // A clarification answered inside the same round is a new verdict, so it is keyed by decisions too.
  const key = round + ':' + (r.decisions?.length ?? 0) + ':' + (r.verificationRetries ?? 0);
  if (r.findingsRound === key) return;
  const tracked = (r.findings ??= []);
  const stats: RoundStats = { new: 0, repeated: 0, resolved: 0, dismissed: 0, reopened: 0, omitted: 0, downgraded: 0, escalationsIgnored: 0 };
  const known = (id?: string | null) => (id ? tracked.find((t) => t.id === id) : undefined);
  for (const entry of verdict.resolved ?? []) {
    const t = known(entry.id);
    if (!t || (t.status !== 'open' && t.status !== 'deferred')) continue;
    t.status = entry.status;
    t.rationale = entry.evidence;
    t.lastRound = round;
    stats[entry.status]++;
  }
  const mentioned = new Set<string>();
  for (const f of verdict.findings) {
    let kind = f.kind;
    if (kind === 'blocking' && f.category === 'convention' && !f.rule) {
      kind = 'optional'; // A convention blocker has to cite the rule it applies.
      stats.downgraded++;
    }
    const prints = fingerprint(f);
    const match = known(f.id) ?? tracked.find((t) => !mentioned.has(t.id) && fingerprint(t) === prints);
    if (!match) {
      const id = 'F' + (tracked.reduce((n, t) => Math.max(n, Number(t.id.slice(1)) || 0), 0) + 1);
      const { id: _id, newEvidence: _evidence, ...rest } = f;
      tracked.push({ ...rest, kind, id, status: stateFor(kind), firstRound: round, lastRound: round, seen: 1, attempts: 0 });
      mentioned.add(id);
      stats.new++;
      continue;
    }
    mentioned.add(match.id);
    match.seen++;
    match.lastRound = round;
    match.line = f.line;
    match.explanation = f.explanation;
    match.remediation = f.remediation;
    match.severity = f.severity;
    match.category = f.category ?? match.category;
    match.rule = f.rule ?? match.rule;
    if (f.prerequisite) match.prerequisite = f.prerequisite;
    // A deferred or dismissed finding becomes a blocker only on stated new evidence.
    const promote = kind === 'blocking' && match.kind !== 'blocking';
    if (promote && !f.newEvidence) stats.escalationsIgnored++;
    else if (match.kind !== kind) {
      match.kind = kind;
      if (match.status !== 'dismissed' || f.newEvidence) match.status = stateFor(kind);
      if (promote) match.rationale = f.newEvidence ?? undefined;
    } else if (match.status === 'resolved') {
      match.status = stateFor(kind); // The fix did not hold.
      stats.reopened++;
    }
    stats.repeated++;
  }
  // Every outstanding blocker needs an explicit disposition. One the reviewer neither re-reports nor
  // resolves or dismisses stays open and is listed for a verification retry; it is never implied fixed.
  r.unverified = [];
  for (const t of tracked) {
    if (t.status !== 'open' || mentioned.has(t.id) || t.lastRound === round) continue;
    t.unverified = (t.unverified ?? 0) + 1;
    r.unverified.push(t.id);
    stats.omitted++;
  }
  // Counted repeats exclude findings reported for the first time.
  stats.repeated -= stats.reopened;
  r.findingsRound = key;
  return stats;
}

export const omittedBlockers = (r: Run) => openBlockers(r).filter(({ id }) => r.unverified?.includes(id));
export const openBlockers = (r: Run) => (r.findings ?? []).filter((f) => f.status === 'open' && f.kind === 'blocking');
export const deferredFindings = (r: Run) => (r.findings ?? []).filter((f) => f.status === 'deferred' && f.kind !== 'dependency');

export function blockerFeedback(blockers: TrackedFinding[]) {
  return JSON.stringify(blockers.map(({ id, severity, category, file, line, explanation, remediation, rule }) =>
    ({ id, severity, category, file, line, explanation, remediation, rule })));
}
/** Records that a remediation pass was asked to fix these blockers. */
export function countAttempts(blockers: TrackedFinding[]) {
  for (const f of blockers) f.attempts++;
}
export const exhausted = (r: Run, limit: number) => openBlockers(r).filter((f) => f.attempts >= limit);

export function trackingSummary(findings: TrackedFinding[] = []) {
  const counts: Record<FindingStatus, number> = { open: 0, resolved: 0, deferred: 0, dismissed: 0 };
  for (const f of findings) counts[f.status]++;
  return counts;
}

/** What a verification round is told about earlier findings. */
export function trackedForPrompt(findings: TrackedFinding[]) {
  return JSON.stringify(findings.map(({ id, status, kind, severity, category, file, line, explanation, rule, attempts, rationale }) =>
    ({ id, status, kind, severity, category, file, line, explanation, rule, remediationAttempts: attempts, note: rationale })));
}
export type { FindingCategory };
