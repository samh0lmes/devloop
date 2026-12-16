import { acceptanceVerification, humanChecklist } from './acceptance.ts';
import { createHash } from 'node:crypto';
import { work } from './git.ts';
import { provisionalLimits } from './config.ts';
import type { Run, Store } from './state.ts';
import { usageReport } from './usage.ts';
import { browserQA, browserQAPassed, outstandingVerification } from './browser-evidence.ts';

// Ignore heartbeats and usage ticks, but reject actions on superseded decisions or stages.
export function controlVersion(r: Run) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        r.id,
        r.status,
        r.stage,
        r.head,
        r.rounds,
        r.turns,
        r.pendingInput,
        r.decisions?.length,
        r.limits,
        r.reason,
        r.workspace,
        r.workspaceError,
        r.workspaceAgentPid,
        r.manualApproval,
      ]),
    )
    .digest('hex');
}

export function show(r: Run, db: Store) {
  const usage = usageReport(r, db);
  const evidence = browserQA(r);
  return {
    ticket: r.key,
    project: r.project,
    status: r.status,
    stage: r.stage,
    humanInput: r.pendingInput,
    decisions: r.decisions,
    agentTurns: { used: r.turns, limit: r.limits.agentTurns },
    branch: r.branch,
    base: r.base,
    head: r.head,
    rounds: r.rounds,
    tokens: r.ledgerVersion === 1 ? usage.total.grossTokens : r.tokens,
    primaryBudget: {
      metric: 'uncachedPlusOutput',
      used: r.ledgerVersion === 1 ? usage.total.uncachedPlusOutput : null,
      limit:
        r.limits.uncachedPlusOutput ?? provisionalLimits.uncachedPlusOutput,
    },
    usage,
    limits: r.limits,
    warnings: r.warnings,
    limitStop: r.limitStop,
    activeMinutes: (r.activeMs ?? 0) / 60000,
    tokenBudget: r.limits.tokens,
    models: r.models,
    reason: r.reason,
    implementationSummary: r.summary,
    manualChecklist: humanChecklist(r),
    acceptanceVerification: acceptanceVerification(r),
    manualApproval: r.manualApproval,
    deferredVerification: outstandingVerification(r),
    verificationArtifacts: r.qaArtifacts?.head === r.head ? r.qaArtifacts?.directory : undefined,
    checks: r.checks?.map(({ name, exit, status }) => ({ name, exit, status })),
    browserQA: evidence && { ...evidence, passed: browserQAPassed(r) },
    browserRerun: r.browserRerun,
    browserRerunError: r.browserRerunError,
    canRerunBrowserQA: !!(r.review?.browserScenarios?.length && r.p.browser?.isolated &&
      r.p.browser.flows.length && !r.p.browser.external && !['running', 'cancelled', 'completed'].includes(r.status)),
    qaAssessment: r.qaAssessment?.head === r.head ? r.qaAssessment : undefined,
    failureKind: r.failureKind,
    pr: r.pr,
    ci: r.ci,
    reviewerRequested: r.reviewerRequested,
    assignedTo: r.assignedTo,
    worktree: work(r),
  };
}
