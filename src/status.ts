import { browserLimitReached, executionPlan } from './execution.ts';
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
        r.execution?.fixes, r.execution?.browserIterations, r.browserIterations, r.fixIterations, r.finalFixHead, r.fixCoverage,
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
  const completed = db.db.prepare(`SELECT DISTINCT json_extract(payload,'$.previous') AS stage
    FROM events WHERE ticket=? AND json_extract(payload,'$.event')='completed_stage'`).all(r.key).map(row => row.stage);
  const plan = executionPlan(r);
  const checks = r.head && r.checksHead === r.head ? r.checks : r.precheck?.head === r.head ? r.precheck?.results : undefined;
  return {
    ticket: r.key,
    execution: plan,
    completedStages: [
      ...completed.filter(stage => stage !== 'ci' || r.p.github.workflow),
      ...(checks?.some(c => c.exit !== null && r.p.checks.some(check => check.name === c.name && (!check.kind || check.kind === 'test'))) ? ['tests'] : []),
      ...(r.qaAssessment && r.qaAssessment.head === r.head ? ['QA assessment'] : []),
      ...(r.browserEvidence?.attempted ? ['browser QA'] : []),
    ],
    skippedStages: [
      ...(r.execution?.skippedChecks ?? []),
      ...(r.execution?.tests === false ? ['tests'] : []),
      ...(r.execution?.optionalValidation === false ? ['optional validation'] : []),
      ...(!r.p.browser || r.browserWaived || r.checksHead && !r.browserNeeded ? ['browser QA'] : []),
      ...(!r.qaAgent ? ['QA assessment'] : []),
      ...(!r.p.github.workflow ? ['CI'] : []),
      ...(checks ?? []).filter(c => c.status === 'skipped').map(c => c.name),
    ],
    iterations: { reviews: r.rounds, fixes: r.fixIterations ?? 0, browserQA: r.browserIterations ?? 0 },
    addressedFindings: r.findings?.filter(f => f.status === 'addressed'),
    verifiedFindings: r.findings?.filter(f => f.status === 'verified'),
    unresolvedFindings: r.findings?.filter(f => f.status === 'open' || f.status === 'unresolved'),
    deferredFindings: r.findings?.filter(f => f.status === 'deferred'),
    dependencies: r.dependencies,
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
    checks: checks?.map(({ name, exit, status }) => ({ name, exit, status })),
    browserQA: evidence && { ...evidence, passed: browserQAPassed(r) },
    browserRerun: r.browserRerun,
    browserRerunError: r.browserRerunError,
    canRerunBrowserQA: !!(r.execution?.browserQA !== false && !browserLimitReached(r) && r.review?.browserScenarios?.length && r.p.browser?.isolated &&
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
