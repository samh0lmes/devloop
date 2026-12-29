import { browserQA } from './browser-evidence.ts';
import type { ReviewedCriterion, ReviewFinding } from './contract.ts';
import { isDeepStrictEqual } from 'node:util';
import { deferredChecks, verificationId } from './decisions.ts';
import { openBlockers, supportedFix, testEvidence } from './findings.ts';
import type { Run, Store } from './state.ts';

// Older reviews sometimes modeled attaching an image as its own product outcome.
// Keep functional outcomes even if the reviewer also requested a screenshot.
function functionalCriterion({ publishedScreenshot, outcome }: Pick<ReviewedCriterion, 'publishedScreenshot' | 'outcome'>) {
  if (!publishedScreenshot) return true;
  const attachment = /^(?:attach|include|publish|provide|post|upload|add) (?:a |the )?screenshots?\b/i;
  const publication = /^(?:a |the )?screenshots?\b.*\b(?:attached|included|published|posted|uploaded|added)\b/i;
  return !attachment.test(outcome) && !publication.test(outcome);
}

function unavailable(r: Run, criterion: ReviewedCriterion) {
  return !!criterion.gap && criterion.verification.every(ref =>
    ref.kind === 'check' && !r.p.checks.some(check => check.name === ref.name));
}

// Only the review immediately following the answers may carry them into a draft handoff.
// Matching a gap never supplies automated evidence or authorizes publishing a ready PR.
function reportedGaps(r: Run) {
  if (!r.head || !r.pr || r.head !== r.publishedHead || r.approval !== r.head ||
      !r.decisions?.length || r.pendingInput || r.pendingReviews || openBlockers(r).length ||
      r.dependencies?.some(d => d.scope === 'implementation' && d.blocksProgress)) return [];
  const dependencies = deferredChecks(r);
  const names = new Set<string>();
  for (const d of dependencies) {
    const id = verificationId(r, r.rounds - 1, d);
    if (!r.decisions.findLast(entry => entry.head === r.head && entry.verification?.id === id)?.verification?.yes)
      return [];
    if (d.verificationMode !== 'runner' || !d.checks.length || !d.checks.every(c => c.startsWith('check:'))) continue;
    names.add(d.key);
    for (const check of d.checks) names.add(check.slice(6));
  }
  return (r.review?.acceptanceCriteria ?? []).filter(c => functionalCriterion(c) && c.gap &&
    c.verification.every(ref => ref.kind === 'check') &&
    c.gap.split(/[^a-zA-Z0-9_./-]+/).some(token => names.has(token.replace(/[.]+$/, '')))).map(c => c.id);
}

export function retainHumanReports(r: Run) {
  if (r.verificationDeferral?.head === r.head) return;
  const criteria = reportedGaps(r);
  if (!criteria.length || !r.head) return;
  r.verificationDeferral = { head: r.head, criteria, at: new Date().toISOString(), humanReported: true };
  r.p = { ...r.p, manualQA: true };
  delete r.manualApproval;
  delete r.verified;
}

export function coverageFinding(r: Run, previous: ReviewedCriterion[] = [], legacy = false): ReviewFinding | undefined {
  const reviewed = r.review?.acceptanceCriteria?.filter(functionalCriterion);
  const proposed = [...previous, ...(r.summary?.acceptanceCriteria ?? [])].filter(functionalCriterion);
  if (!reviewed && !proposed.length) return;
  // Let the reviewer’s actionable findings go first. Check the mapping again on the next review.
  if (r.review?.findings.some(({ kind }) => kind === 'blocking')) return;

  const byId = new Set<string>();
  const problems = new Set<string>();
  const checks = new Set(r.p.checks.map(({ name }) => name));
  const scenarios = new Set(r.review?.browserScenarios?.map(({ id }) => id));
  for (const criterion of reviewed ?? []) {
    if (byId.has(criterion.id)) problems.add('Repeated criterion ' + criterion.id);
    byId.add(criterion.id);
    if (!criterion.verification.length && !criterion.gap)
      problems.add(criterion.id + ' needs an automated check or a specific verification blocker');
    for (const reference of criterion.verification) {
      // Intentionally omitted evidence remains unverified. It cannot trigger a fix to re-enable a stage.
      if (reference.kind === 'check' ? r.execution?.skippedChecks.includes(reference.name) : r.execution?.browserQA === false)
        continue;
      const valid = reference.kind === 'check' ? checks.has(reference.name) : !!r.p.browser && scenarios.has(reference.name);
      if (!valid && (legacy || !unavailable(r, criterion))) problems.add(criterion.id + ' references an unavailable ' + reference.kind + ' ' + reference.name);
    }
  }
  for (const criterion of proposed)
    if (!byId.has(criterion.id)) problems.add('Missing reviewed criterion ' + criterion.id);
  if (!problems.size) return;
  return {
    kind: 'blocking', severity: 'high', category: 'test', file: 'Acceptance criteria', line: null,
    explanation: 'Required acceptance criteria lack a complete verification plan.',
    remediation: [...problems].join('. ') + '. Add or repair assertions at the lowest reliable layer and map them to the configured verification.',
  };
}

export function acceptanceVerification(r: Run) {
  const criteria = r.review?.acceptanceCriteria?.filter(functionalCriterion);
  const proposed = r.summary?.acceptanceCriteria?.filter(functionalCriterion);
  if (!criteria && !proposed?.length) return;
  const checks = r.head && r.checksHead === r.head ? r.checks ?? [] :
    r.head && r.precheck?.head === r.head ? r.precheck?.results ?? [] : [];
  const browser = browserQA(r);
  const boundBrowser = !r.p.browser?.external || (!!r.head && browser?.deploymentHead === r.head);
  const assessment = r.head && r.qaAssessment?.head === r.head ? r.qaAssessment : undefined;
  const missing = (proposed ?? []).filter(({ id }) => !criteria?.some((criterion) => criterion.id === id));
  return {
    head: r.head,
    criteria: [
      ...(criteria ?? []),
      ...missing.map((criterion) => ({ ...criterion, verification: [], gap: 'Independent review has not mapped this criterion to verification.' })),
    ].map((original) => {
      // Keep every required assertion from review when adding evidence from the fixed revision.
      const current = r.head && r.finalFixHead === r.head && r.fixCoverage?.head === r.head &&
        original.gap && criteria?.includes(original) ? r.fixCoverage : undefined;
      const remaining = current?.unverified?.find(c => c.id === original.id);
      const coverage = current?.criteria.filter(c => c.id === original.id);
      const hasTest = (refs: ReviewedCriterion['verification']) => refs.some(ref =>
        ref.kind === 'browser' || checks.some(c => c.name === ref.name && testEvidence(r, c)));
      const criterion = remaining ? { ...original, gap: remaining.reason }
        : coverage?.length === 1 && hasTest(coverage[0].checks)
          ? { ...original, verification: [...original.verification, ...coverage[0].checks], gap: null } : original;
      const evidence = criterion.verification.map((reference) => {
        if (reference.kind === 'check') {
          const check = checks.find(({ name }) => name === reference.name);
          return {
            ...reference,
            status: check?.exit === 0 ? 'passed' as const : check?.exit != null ? 'failed' as const : 'unverified' as const,
            reason: check?.exit === 0 ? undefined : check?.exit != null ? 'Check exited ' + check.exit
              : check?.output?.trim().slice(-400) || 'No completed check on this revision.',
          };
        }
        const scenario = browser?.scenarios.find(({ id }) => id === reference.name);
        const failed = boundBrowser && (scenario?.status === 'failed' || !!assessment?.findings.length);
        const passed = boundBrowser && scenario?.status === 'passed' && !!scenario.observed && !browser?.issues.length &&
          (!r.qaAgent || !!assessment && !failed);
        return {
          ...reference,
          status: failed ? 'failed' as const : passed ? 'passed' as const : 'unverified' as const,
          reason: browser?.issues[0] ??
            (!boundBrowser ? 'The external deployment has no evidence for this revision.' : undefined) ??
            assessment?.findings[0] ??
            (passed || scenario?.status === 'failed' || scenario?.status === 'blocked' ? scenario.observed : undefined) ??
            'No accepted browser observation on this revision.',
        };
      });
      const passed = evidence.length > 0 && evidence.every(entry => entry.status === 'passed');
      const gap = criterion.gap ?? (passed && !hasTest(criterion.verification)
        ? 'A passing test or observed browser scenario is required.' : null);
      const status = evidence.some((entry) => entry.status === 'failed') ? 'failed' as const :
        !gap && passed ? 'passed' as const : 'unverified' as const;
      const skipped = status === 'unverified' && !gap && evidence.length > 0 &&
        evidence.every(entry => entry.status === 'passed' || (entry.kind === 'browser'
          ? r.browserWaived || r.execution?.browserQA === false
          : r.execution?.skippedOptional?.includes(entry.name)));
      const deferral = r.verificationDeferral;
      const manuallyReviewable = status === 'unverified' && evidence.length > 0 &&
        evidence.every(entry => entry.status === 'passed') && hasTest(criterion.verification);
      const deferred = status === 'unverified' && deferral && !deferral.humanReported && r.head &&
        deferral.head === r.head && deferral.criteria.includes(criterion.id) &&
        (deferral.manualAcceptance ? manuallyReviewable : unavailable(r, criterion));
      const reported = status === 'unverified' && r.verificationDeferral?.humanReported &&
        r.verificationDeferral.head === r.head && r.verificationDeferral.criteria.includes(criterion.id) &&
        evidence.every(e => e.status === 'passed') && reportedGaps(r).includes(criterion.id);
      const awaitingHuman = reported ? 'Developer confirmed the prerequisite. Devloop did not verify it automatically. ' + criterion.gap :
        skipped && r.browserWaived && r.execution?.browserQA !== false ? 'Browser QA was skipped. Verify this criterion manually.' :
        deferred ? 'Deferred to manual QA. ' + criterion.gap : undefined;
      const skipReason = skipped ? (evidence.some(e => e.kind === 'browser' && e.status !== 'passed')
        ? 'Browser QA was skipped.' : 'Optional validation was skipped.') : undefined;
      const report = status === 'passed' && !remaining && coverage?.length === 1 ? coverage[0].report : undefined;
      return { ...criterion, gap, report, reported, skipReason, manuallyReviewable, status: awaitingHuman ? 'unverified' as const : status, evidence, awaitingHuman };
    }),
  };
}

export function acceptanceBlocker(r: Run) {
  const incomplete = acceptanceVerification(r)?.criteria.filter(({ status, awaitingHuman, skipReason }) => status !== 'passed' && !awaitingHuman && !skipReason);
  if (incomplete?.length)
    return 'Acceptance verification is incomplete on this revision. ' + incomplete.map(({ id, status, gap, evidence }) =>
      id + ' (' + status + ') — ' + (gap ?? evidence.find((entry) => entry.status !== 'passed')?.reason ?? 'No automated verification is mapped.'),
    ).join(' ');
}

export function humanChecklist(r: Run) {
  const report = acceptanceVerification(r);
  const items = r.review?.manualQA;
  // Older reviews already had an explicit reviewer checklist but no classification.
  if (!report) return items ?? r.review?.humanQA ?? [];
  const manual = report.criteria.flatMap(({ id, outcome, awaitingHuman, reported }) => awaitingHuman && !reported ? [{
    id: 'publish-' + id, kind: 'product' as const, action: outcome, expected: awaitingHuman,
  }] : []);
  return [...manual, ...(items ?? []).filter((item) => {
    if (item.kind === 'product') return true;
    if (item.kind !== 'functional-exception' || !item.reason || !item.criterionId) return false;
    return report.criteria.some(({ id, status, gap }) => id === item.criterionId && status === 'unverified' && !!gap);
  })];
}

// Once a coverage pass has established the available automated proof, keep manual observations for QA.
export function manualCoverageCriteria(r: Run): string[] {
  if (r.status !== 'blocked' || r.stage !== 'checks' || r.execution?.browserQA !== false ||
      !r.coverageRepair || !r.head || r.finalFixHead !== r.head || r.publishedHead !== r.head || !r.pr ||
      r.checksHead !== r.head || r.fixCoverage?.head !== r.head || r.pendingInput || r.review?.humanInput ||
      r.pendingReviews || r.verificationDeferral || openBlockers(r).length ||
      r.dependencies?.some(d => d.scope === 'implementation' && d.blocksProgress) ||
      !r.checks?.some(c => testEvidence(r, c)) ||
      r.checks.some(c => c.exit !== 0 && (c.status !== 'skipped' || c.output !== 'No changed files of this type.')) ||
      r.findings?.some(f => f.kind === 'blocking' && f.status === 'addressed' && !supportedFix(r, f))) return [];
  const pending = acceptanceVerification(r)?.criteria.filter(c => c.status !== 'passed' && !c.skipReason) ?? [];
  if (!pending.every(c => c.manuallyReviewable)) return [];
  return pending.map(c => c.id);
}

// A saved review can contain a mapping blocker generated by earlier Devloop versions.
// Only that finding may be deferred, and only if the current mapping is otherwise valid.
export function deferrableCriteria(r: Run, db: Store): string[] {
  const review = r.review;
  if (r.status !== 'blocked' || !r.head || !r.pr || r.publishedHead !== r.head || !review ||
      r.pendingInput || review.humanInput || r.pendingReviews || r.verificationDeferral?.head === r.head ||
      r.dependencies?.some(d => d.scope === 'implementation' && d.blocksProgress)) return [];
  const gaps = review.acceptanceCriteria?.filter(c => functionalCriterion(c) && unavailable(r, c)) ?? [];
  if (!gaps.length) return [];
  const last = db.completedReviews(r).at(-1);
  if (last?.head !== r.head || !isDeepStrictEqual(last.result, review)) return [];
  const blockers = openBlockers(r);
  const findings = review.findings.filter(f => f.kind === 'blocking');
  const mapping = { ...r, review: { ...review, findings: [] } };
  if (coverageFinding(mapping)) return [];
  if (r.stage === 'implement' && r.fixKind === 'review') {
    const generated = coverageFinding(mapping, [], true);
    if (!generated || findings.length !== 1 || blockers.length !== 1 || !isDeepStrictEqual(findings[0], generated) ||
        blockers[0].file !== generated.file || blockers[0].explanation !== generated.explanation ||
        blockers[0].remediation !== generated.remediation) return [];
  } else if (r.stage !== 'checks' || r.approval !== r.head || blockers.length || findings.length) return [];
  return gaps.map(c => c.id);
}

export function deferVerification(r: Run, db: Store, revision: string) {
  const manual = manualCoverageCriteria(r);
  const criteria = manual.length ? manual : deferrableCriteria(r, db);
  if (!criteria.length || !revision || r.head !== revision || db.cancelled(r.key))
    throw Error('No eligible verification gaps on this reviewed revision.');
  for (const finding of openBlockers(r)) {
    finding.status = 'deferred';
    finding.rationale = 'Developer deferred unavailable checks to manual QA on ' + revision;
  }
  r.verificationDeferral = { head: revision, criteria, at: new Date().toISOString(), ...(manual.length && { manualAcceptance: true }) };
  r.p = { ...r.p, manualQA: true };
  delete r.manualApproval;
  if (!manual.length) r.approval = r.reviewedHead = revision;
  delete r.verified;
  r.stage = 'checks';
}

// A validated final fix may advance without granting independent approval to a new SHA.
export function readyToPublish(r: Run) {
  if (!r.head || !checksComplete(r)) return false;
  if (r.approval === r.head) return true;
  return r.finalFixHead === r.head && r.checksHead === r.head && !r.pendingReviews &&
    !openBlockers(r).length &&
    !r.findings?.some(f => f.status === 'addressed' && f.kind === 'blocking' && !supportedFix(r, f)) &&
    (r.finalChecks?.length
      ? r.finalChecks.every(name => r.checks?.some(c => c.name === name && c.exit === 0 && !c.status))
      : !!r.findings?.some(f => f.status === 'addressed' && f.fixHead === r.head));
}

export function checksComplete(r: Run) {
  if (!r.head) return false;
  const d = r.verificationDeferral;
  if (d?.head !== r.head) return r.verified === r.head;
  return !!d.checksCompleted && r.checksHead === r.head && !!r.p.manualQA && !r.pendingReviews &&
    !openBlockers(r).length && !acceptanceBlocker(r) && !!r.checks?.some(c => c.exit === 0) &&
    r.checks.every(c => c.exit === 0 || (c.status === 'skipped' && c.output === 'No changed files of this type.'));
}
