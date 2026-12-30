import type { FindingCategory, Review, ReviewFinding } from './contract.ts';
import { stripVTControlCharacters } from 'node:util';
import { browserQAPassed } from './browser-evidence.ts';
import type { Run, Check } from './state.ts';

export type FindingStatus = 'open' | 'addressed' | 'verified' | 'unresolved' | 'deferred' | 'dismissed';
export type TrackedFinding = Omit<ReviewFinding, 'id' | 'newEvidence'> & {
  id: string;
  status: FindingStatus;
  rationale?: string;
  fixHead?: string;
  checks?: string[];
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
    if (!t || t.status === 'verified' || t.status === 'dismissed') continue;
    t.status = entry.status === 'resolved' ? 'verified' : 'dismissed';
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
    match.decisionBrief = f.decisionBrief;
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
    } else if (['verified', 'addressed', 'unresolved'].includes(match.status)) {
      if (match.status === 'verified') stats.reopened++;
      match.status = stateFor(kind);
      delete match.rationale;
      delete match.checks;
      delete match.fixHead;
    }
    stats.repeated++;
  }
  // Every outstanding blocker needs an explicit disposition. One the reviewer neither re-reports nor
  // resolves or dismisses remains unresolved. Silence is never evidence of a fix.
  r.unverified = [];
  for (const t of tracked) {
    if (!['open', 'addressed', 'unresolved'].includes(t.status) || mentioned.has(t.id) || t.lastRound === round) continue;
    t.status = 'unresolved';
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
export const openBlockers = (r: Run) => (r.findings ?? []).filter((f) => (f.status === 'open' || f.status === 'unresolved') && f.kind === 'blocking');
export const deferredFindings = (r: Run) => (r.findings ?? []).filter((f) => f.status === 'deferred' && f.kind !== 'dependency');

// Bind each implementer disposition to the changed snapshot. A summary alone is not evidence.
export function recordFixes(r: Run, updates = r.summary?.findingUpdates) {
  for (const finding of openBlockers(r)) {
    const entries = updates?.filter(update => update.id === finding.id) ?? [];
    const update = entries.length === 1 ? entries[0] : undefined;
    finding.fixHead = r.head;
    finding.rationale = update?.evidence ?? 'Missing or ambiguous fix evidence.';
    finding.checks = update?.status === 'addressed' ? update.checks : undefined;
    finding.status = finding.checks?.length ? 'addressed' : 'unresolved';
  }
}

// A successful command may be useful for validation without exercising any behavior.
export function testEvidence(r: Run, check: Check) {
  if (check.exit !== 0 || check.status) return false;
  if (check.name === 'Browser QA' || check.name === 'Independent browser QA')
    return browserQAPassed(r) && (!r.p.browser?.external || r.browserEvidence?.deploymentHead === r.head);
  const configured = r.p.checks.filter(c => c.name === check.name);
  if (configured.length !== 1 || r.execution?.tests === false) return false;
  const { kind, argv } = configured[0];
  if (kind && kind !== 'test') return false;
  // Older projects left the kind unset for git diff --check.
  if (argv[0].split('/').at(-1) === 'git' && argv.includes('diff') && argv.includes('--check')) return false;
  // Jest can exit successfully without selecting any tests. Require its positive result summary.
  return !argv.includes('--passWithNoTests') ||
    /^Tests:\s+.*\b[1-9]\d* passed\b/m.test(stripVTControlCharacters(check.output));
}

export function supportedFix(r: Run, finding: TrackedFinding) {
  if (!r.head || r.checksHead !== r.head || finding.fixHead !== r.head || !finding.checks?.length) return false;
  const cited = finding.checks.map(name => r.checks?.filter(c => c.name === name) ?? []);
  return cited.every(matches => matches.length === 1 && matches[0].exit === 0 && !matches[0].status) &&
    cited.some(([check]) => testEvidence(r, check));
}

// An implementer may report a test gap before the runner executes its new assertions.
// Passing the cited checks permits evidence collection only, never automatic resolution.
export function canConfirmTests(r: Run, blockers: TrackedFinding[]) {
  return blockers.length > 0 && blockers.every(f => {
    const updates = r.summary?.findingUpdates?.filter(u => u.id === f.id);
    return f.category === 'test' && f.status === 'unresolved' && updates?.length === 1 &&
      updates[0].status === 'unresolved' && supportedFix(r, { ...f, checks: updates[0].checks });
  });
}

// Re-evaluate saved evidence on retries, without re-running implementation or review.
export function validateFixes(r: Run) {
  for (const finding of r.findings ?? []) {
    if (finding.kind !== 'blocking' || ['verified', 'dismissed', 'deferred'].includes(finding.status)) continue;
    finding.status = supportedFix(r, finding) ? 'addressed' : 'unresolved';
  }
  return openBlockers(r);
}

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
  const counts: Record<FindingStatus, number> = { open: 0, addressed: 0, verified: 0, unresolved: 0, deferred: 0, dismissed: 0 };
  for (const f of findings) counts[f.status]++;
  return counts;
}

/** What a verification round is told about earlier findings. */
export function trackedForPrompt(findings: TrackedFinding[]) {
  return JSON.stringify(findings.map(({ id, status, kind, severity, category, file, line, explanation, rule, attempts, rationale }) =>
    ({ id, status, kind, severity, category, file, line, explanation, rule, remediationAttempts: attempts, note: rationale })));
}
export type { FindingCategory };
