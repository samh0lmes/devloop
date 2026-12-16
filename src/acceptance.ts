import { browserQA } from './browser-evidence.ts';
import type { ReviewedCriterion, ReviewFinding } from './contract.ts';
import type { Run } from './state.ts';

export function coverageFinding(r: Run, previous: ReviewedCriterion[] = []): ReviewFinding | undefined {
  const reviewed = r.review?.acceptanceCriteria;
  const proposed = [...previous, ...(r.summary?.acceptanceCriteria ?? [])];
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
      const valid = reference.kind === 'check' ? checks.has(reference.name) : !!r.p.browser && scenarios.has(reference.name);
      if (!valid) problems.add(criterion.id + ' references an unavailable ' + reference.kind + ' ' + reference.name);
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
  const criteria = r.review?.acceptanceCriteria;
  const proposed = r.summary?.acceptanceCriteria;
  if (!criteria && !proposed?.length) return;
  const checks = r.head && r.checksHead === r.head ? r.checks ?? [] :
    r.head && r.precheck?.head === r.head ? r.precheck?.results ?? [] : [];
  const browser = browserQA(r);
  const boundBrowser = !r.p.browser?.external || (!!r.head && browser?.deploymentHead === r.head);
  const published = !!r.head && r.qaArtifacts?.head === r.head && r.qaArtifacts.images.some(({ url }) => !!url);
  const assessment = r.head && r.qaAssessment?.head === r.head ? r.qaAssessment : undefined;
  const missing = (proposed ?? []).filter(({ id }) => !criteria?.some((criterion) => criterion.id === id));
  return {
    head: r.head,
    criteria: [
      ...(criteria ?? []),
      ...missing.map((criterion) => ({ ...criterion, verification: [], gap: 'Independent review has not mapped this criterion to verification.' })),
    ].map((criterion) => {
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
      const status = evidence.some((entry) => entry.status === 'failed') ? 'failed' as const :
        !criterion.gap && evidence.length > 0 && evidence.every((entry) => entry.status === 'passed') ? 'passed' as const : 'unverified' as const;
      // Publishing screenshots is a human step: the criterion stays unverified until someone attaches them.
      const waived = !!r.browserWaived && status === 'unverified' && !criterion.gap &&
        evidence.some(({ kind }) => kind === 'browser') &&
        evidence.every((entry) => entry.kind === 'browser' ? entry.status !== 'failed' : entry.status === 'passed');
      const awaitingHuman = waived ? 'Browser QA was skipped. Verify this criterion manually.' :
        status === 'passed' && criterion.publishedScreenshot && !published
          ? 'The ticket requires published screenshot evidence. Attach screenshots to the PR manually.' : undefined;
      return { ...criterion, status: awaitingHuman ? 'unverified' as const : status, evidence, awaitingHuman };
    }),
  };
}

export function acceptanceBlocker(r: Run) {
  const incomplete = acceptanceVerification(r)?.criteria.filter(({ status, awaitingHuman }) => status !== 'passed' && !awaitingHuman);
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
  const publication = report.criteria.filter(({ awaitingHuman }) => awaitingHuman).map(({ id, awaitingHuman }) => ({
    id: 'publish-' + id, kind: 'product' as const, action: /screenshot/i.test(awaitingHuman!) ? 'Attach screenshots for ' + id + ' to the PR.' : 'Verify ' + id + ' manually.', expected: awaitingHuman!,
  }));
  return [...publication, ...(items ?? []).filter((item) => {
    if (item.kind === 'product') return true;
    if (item.kind !== 'functional-exception' || !item.reason || !item.criterionId) return false;
    return report.criteria.some(({ id, status, gap }) => id === item.criterionId && status === 'unverified' && !!gap);
  })];
}
