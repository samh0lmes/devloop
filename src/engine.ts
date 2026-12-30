import { provisionalLimits, runLimits } from './config.ts';
import { browserLimitReached, missingCoverage, prepareCheckRepair } from './execution.ts';
import type { actions } from './actions.ts';
import { acceptanceBlocker, readyToPublish, checksComplete, coverageFinding, retainHumanReports } from './acceptance.ts';
import { BudgetPause, checkUsage, reconcile, threshold } from './usage.ts';
import { awaitInput } from './human.ts';
import { Human, Unresolved, Infrastructure, OrchestrationError, type Dependency, type HumanQuestion, type Review } from './contract.ts';
import {
  canReuseDeferralCheckpoint, isDeferredQuestion, priorDecision, recoverRepeatedDeferral,
  registerDependencies, repeatedDependency, repeatedDecisionError, reportsDeferredVerification,
} from './decisions.ts';
import { Store, type Stage, type Run, type Check } from './state.ts';
import { blockerFeedback, canConfirmTests, recordFixes, validateFixes, countAttempts, exhausted, omittedBlockers, openBlockers, reconcile as reconcileFindings } from './findings.ts';
import { turnKind } from './metrics.ts';
import { setTimeout as wait } from 'node:timers/promises';
type Actions = ReturnType<typeof actions>;
const following: Partial<Record<Stage, Stage>> = {
  preflight: 'fetch',
  fetch: 'prepare',
  prepare: 'setup',
  implement: 'snapshot',
};
// A reviewer that skips an outstanding blocker is asked once more before a human is involved.
const VERIFICATION_RETRIES = 1;
function fix(r: Run, feedback: string, kind: NonNullable<Run['fixKind']>) {
  r.remediating = true;
  r.fixKind = kind;
  r.feedback = feedback;
  r.approval = undefined;
  r.verified = undefined;
  r.implementationAttempt = undefined;
  return 'implement' as const;
}
function dependencyQuestion(dependencies: string[]) {
  return {
    kind: 'dependency' as const,
    question:
      'Should the affected work wait for the prerequisite while the remaining checks continue?',
    example:
      'Reported prerequisite: ' +
      dependencies[0] +
      ' With a deferral, the affected check would be listed as blocked in the verification report.',
    recommendation:
      'Record the affected work as blocked and continue independent checks. This keeps the current ticket within scope.',
    context: dependencies.join(' '),
    reason:
      'The affected behavior cannot be verified until the prerequisite is available.',
  };
}
function requestDecision(r: Run, question?: HumanQuestion | null) {
  if (!question || isDeferredQuestion(r, question)) return false;
  if (priorDecision(r, question)) throw repeatedDecisionError(question);
  awaitInput(r, question);
  return true;
}
function requestDependencyDecision(r: Run, dependencies: Dependency[]) {
  for (const dependency of dependencies) {
    const question = {
      ...dependencyQuestion([dependency.description]),
      decisionKey: dependency.key,
    };
    const prior = priorDecision(r, question);
    if (prior) {
      throw new OrchestrationError(
        'Implementation is blocked by an unresolved prerequisite. ' + dependency.description +
        ' Apply the saved decision before retrying: ' + prior.response,
      );
    }
    if (requestDecision(r, question)) return true;
  }
  return false;
}
function reviewPrerequisites(review: Review) {
  return review.findings.filter((finding) => finding.kind === 'dependency')
    .map((finding) => finding.prerequisite ?? finding.explanation);
}
function isFinalFix(r: Run) {
  return r.rounds === r.limits.reviews && !r.pendingReviews &&
    ((r.fixKind === 'review' && openBlockers(r).length > 0) || (r.fixKind === 'check' && !!r.finalChecks?.length));
}

// A failed test is a check repair, not a new attempt at every finding from the review.
function repairFinalChecks(r: Run, failed: Check[], gaps?: string[]) {
  if (!failed.length || !r.execution || r.pendingReviews || r.verificationDeferral || r.revalidateHead === r.head ||
      (r.checkFixes ?? 0) >= (r.limits.checkFixes ?? 3) || browserLimitReached(r) ||
      (r.execution.fixes != null && (r.fixIterations ?? 0) >= r.execution.fixes)) return;
  r.checkFixes = (r.checkFixes ?? 0) + 1;
  const reason = gaps ? 'Add missing assertions for these requirements: ' + JSON.stringify(gaps)
    : 'Failed checks: ' + JSON.stringify(failed);
  return fix(r, prepareCheckRepair(r, failed.map(c => c.name), reason), 'check');
}
export function findingAttemptStop(r: Run) {
  if (r.status !== 'blocked' || r.stage !== 'review' || r.failureKind !== 'implementation' ||
      !r.reason.startsWith('Remediation did not resolve ') || r.pendingInput || r.pendingReviews) return;
  const limit = r.limits.findingAttempts ?? provisionalLimits.findingAttempts;
  const findings = exhausted(r, limit);
  if (!findings.length) return;
  const fixLimit = r.execution?.fixes;
  const [first] = findings;
  const brief = first.decisionBrief ?? { impact: first.explanation, recommendation: first.remediation };
  const ids = findings.map(f => f.id);
  if (findings.some(f => f.attempts !== limit) ||
      (fixLimit != null && (r.fixIterations ?? 0) >= fixLimit)) return { ids, limit, brief };
  try {
    return { ids, limit, brief, retry: runLimits(['findingAttempts=' + (limit + 1)]) };
  } catch {
    return { ids, limit, brief };
  }
}

function applyReview(r: Run): Stage {
  const verdict = r.review!;
  reconcileFindings(r, verdict, r.rounds); // No-op when this round was already folded in.
  const dependencies = registerDependencies(r, reviewPrerequisites(verdict));
  if (requestDecision(r, verdict.humanInput)) return 'review';
  const omitted = omittedBlockers(r);
  if (omitted.length) {
    // The reviewer failed to verify, which is not evidence the implementer failed: ask again, once, then a human.
    if (r.execution?.boundedReview || r.rounds >= r.limits.reviews)
      throw new Unresolved('Review omitted open findings: ' + omitted.map(f => f.id).join(', '));
    if ((r.verificationRetries ?? 0) >= VERIFICATION_RETRIES)
      throw new Human('The reviewer gave no disposition for ' + omitted.map(({ id, file }) => id + ' (' + file + ')').join(', ') +
        ' after a focused retry. Resolve it by hand, or answer with direction to review again.');
    r.verificationRetries = (r.verificationRetries ?? 0) + 1;
    r.verificationRetry = true;
    return 'review';
  }
  r.verificationRetries = 0;
  const blockers = openBlockers(r);
  if (blockers.length) {
    const stuck = exhausted(r, r.limits.findingAttempts ?? 2);
    for (const finding of stuck) finding.status = 'unresolved';
    if (stuck.length)
      throw new Unresolved('Remediation did not resolve ' + stuck.map(({ id, file }) => id + ' (' + file + ')').join(', ') +
        '. Give the implementer direction or resolve it by hand.');
    if (r.rounds === r.limits.reviews && requestDependencyDecision(r, dependencies)) return 'review';
    const direction = r.findingDirection;
    delete r.findingDirection;
    const feedback = blockerFeedback(blockers);
    return fix(r, direction ? 'Developer direction for this fix: ' + direction + '\nReview findings: ' + feedback : feedback, 'review');
  }
  if (requestDependencyDecision(r, dependencies))
    return 'review';
  if (r.execution?.preset === 'high-assurance' && r.rounds === 1 && r.limits.reviews > 1)
    return 'review';
  delete r.finalFixHead;
  delete r.finalChecks;
  delete r.coverageRepair;
  r.reviewedHead = r.head;
  if (r.execution && !r.p.checks.length && !r.p.browser)
    throw new Human('No verification commands enabled. Review the draft manually.');
  r.approval = r.head;
  return 'checks';
}
async function step(r: Run, a: Actions, db: Store): Promise<Stage> {
  switch (r.stage) {
    case 'setup': {
      await a.setup();
      const next = r.checksAfterSetup ? 'checks' : r.reviewAfterSetup ? 'review' : 'implement';
      delete r.checksAfterSetup;
      delete r.reviewAfterSetup;
      return next;
    }
    case 'snapshot': {
      const prior = r.head;
      await a.snapshot();
      if (r.head && r.head === prior && prior !== r.base) {
        for (const finding of openBlockers(r)) finding.status = 'unresolved';
        if (reportsDeferredVerification(r, r.summary?.dependencies ?? []) ||
          (r.summary?.humanInput && isDeferredQuestion(r, r.summary.humanInput))) {
          r.stage = 'implement';
          r.implementationAttempt = undefined;
          db.save(r, 'completed_stage', { previous: 'implement', head: r.head });
          throw new OrchestrationError(repeatedDependency);
        }
        r.stage = 'implement';
        r.implementationAttempt = undefined;
        awaitInput(r, {
          kind: 'ambiguity',
          question: 'How should implementation address the findings on the unchanged revision?',
          context: r.feedback?.slice(0, 1000) || 'The worktree still matches the previous snapshot.',
          example: 'If a browser assertion failed, describe the UI behavior to correct or identify the missing fixture.',
          reason: 'The implementation attempt produced no new revision to review.',
          recommendation: 'Clarify the remaining change or prerequisite before spending another agent turn.',
        });
        return 'implement';
      }
      if (isFinalFix(r)) r.finalFixHead = r.head;
      if (r.fixKind === 'review' || r.finalChecks?.length) recordFixes(r);
      return 'draft';
    }
    case 'draft':
      r.pr = await a.draft();
      if (r.finalFixHead && r.finalFixHead === r.head && !r.p.checks.length && !r.p.browser) {
        validateFixes(r);
        throw new Unresolved('No validation enabled for the final fix.');
      }
      if (r.execution && !r.p.checks.some(c => c.beforeReview !== false))
        return r.finalFixHead === r.head ? 'checks' : 'review';
      return 'precheck';
    case 'precheck': {
      // Deterministic failures are fixed before a reviewer spends tokens rediscovering them.
      const results = (r.precheck?.head === r.head && r.precheck?.results) || await a.precheck();
      r.precheck = { head: r.head!, results };
      db.save(r, 'precheck', { base: r.base, head: r.head, results });
      const failed = results.filter((c) => c.exit !== null && c.exit !== 0);
      if (!failed.length) {
        if (!r.finalChecks?.length) r.checkFixes = 0;
        return r.finalFixHead === r.head ? 'checks' : 'review';
      }
      if (r.finalFixHead === r.head) {
        const next = repairFinalChecks(r, failed);
        if (next) return next;
        validateFixes(r);
        throw new Unresolved('Final fix failed validation: ' + failed.map(c => c.name).join(', '));
      }
      const limit = r.limits.checkFixes ?? 3;
      if ((r.checkFixes ?? 0) >= limit) {
        r.checkFixes = 0;
        r.precheck = undefined;
        throw new Unresolved('Checks still fail after ' + limit + ' automatic fixes: ' + failed.map(({ name }) => name).join(', ') + '.');
      }
      r.checkFixes = (r.checkFixes ?? 0) + 1;
      return fix(r, JSON.stringify(failed), 'check');
    }
    case 'implement':
    case 'review': {
      const history = db.completedReviews(r);
      r.rounds = (r.priorReviewRounds ?? 0) + history.filter(({ retry }) => !retry).length;
      const decisionCount = r.decisions?.length ?? 0;
      const pendingReview = r.stage === 'review' ? db.stageResult<{
        result: Review; decisionCount: number;
      }>(r, 'review_response', true) : undefined;
      if (r.stage === 'review') {
        // A verdict can only resume the review stage in which it was recorded.
        const previous = db.stageResult<{ result: Review; decisionCount?: number }>(r, 'review', true);
        if (previous && ((previous.decisionCount ?? 0) === decisionCount ||
          canReuseDeferralCheckpoint(r, previous.decisionCount ?? 0, reviewPrerequisites(previous.result), previous.result.humanInput))) {
          r.review = previous.result;
          return applyReview(r);
        }
        if (pendingReview && canReuseDeferralCheckpoint(r, pendingReview.decisionCount,
          reviewPrerequisites(pendingReview.result), pendingReview.result.humanInput)) {
          r.review = pendingReview.result;
          return finalizeReview(r, db, history.at(-1));
        }
      } else {
        const saved = db.stageResult<{ decisionCount: number }>(r, 'implementation_result', true);
        if (saved && (saved.decisionCount === decisionCount || canReuseDeferralCheckpoint(
          r, saved.decisionCount, r.summary?.dependencies ?? [], r.summary?.humanInput,
        ))) return afterImplementation(r);
      }
      const retry = r.stage === 'review' && !!r.verificationRetry;
      const finalFix = r.stage === 'implement' && isFinalFix(r);
      if (!retry && !finalFix) threshold(r, db, 'reviews', r.rounds, r.limits.reviews, true);
      const fixing = r.stage === 'implement' && r.remediating && !r.implementationAttempt;
      if (fixing && r.execution?.fixes != null && (r.fixIterations ?? 0) >= r.execution.fixes) {
        for (const finding of openBlockers(r)) finding.status = 'unresolved';
        throw new Unresolved('Fix limit reached (' + r.execution.fixes + '). Inspect the remaining findings and failures.');
      }
      threshold(r, db, 'agentTurns', r.turns, r.limits.agentTurns, true);
      try {
        if (r.stage === 'implement') await a.checkImplementationRunner();
        else await a.checkReviewRunner();
      } catch (e) {
        throw new Infrastructure(
          r.stage + ' runner check failed: ' + (e as Error).message,
        );
      }
      if (fixing) {
        r.fixIterations = (r.fixIterations ?? 0) + 1;
        if (r.fixKind === 'review') countAttempts(openBlockers(r));
      }
      r.turns++;
      if (r.stage === 'review') {
        if (!retry) r.rounds++;
      } else r.implementationAttempt ??= r.turns;
      if (!retry) threshold(r, db, 'reviews', r.rounds, r.limits.reviews, false);
      threshold(r, db, 'agentTurns', r.turns, r.limits.agentTurns, false);
      db.save(r, 'reserve_agent_turn', {
        turn: r.turns,
        round: r.rounds,
        attempt: r.stage === 'implement' ? r.implementationAttempt : r.turns,
        head: r.head,
        kind: turnKind(r, history.length),
      });
      if (r.stage === 'implement') {
        r.approval = undefined;
        r.verified = undefined;
        delete r.verificationDeferral;
        delete r.finalFixHead;
        delete r.revalidateHead;
        delete r.fixCoverage;
        if (r.summary) delete r.summary.findingUpdates;
        await a.implement();
        db.save(r, 'implementation_result', {
          base: r.base,
          head: r.head,
          decisionCount: r.decisions?.length ?? 0,
        });
        return afterImplementation(r);
      }
      r.review = await a.review();
      return finalizeReview(r, db, history.at(-1));
    }
    case 'checks': {
      const finalFix = !!r.head && r.finalFixHead === r.head;
      if (finalFix && r.rounds < r.limits.reviews) {
        delete r.finalFixHead;
        delete r.finalChecks;
        return 'review';
      }
      if (!r.head || (!finalFix && r.approval !== r.head))
        throw new Human('Review approval is stale');
      const saved = db.stageResult<{ results: Check[]; decisionCount?: number }>(
        r, 'checks',
      );
      const resumed = saved && (
        saved.decisionCount === undefined ||
        saved.decisionCount === (r.decisions?.length ?? 0)
      );
      if (resumed) {
        r.checks = saved.results;
        r.checksHead = r.head;
      }
      else {
        const reuse = r.execution?.preset !== 'high-assurance' && r.precheck?.head === r.head;
        r.checks = await a.checks(reuse ? r.precheck?.results : undefined);
        r.checksHead = r.head;
        db.save(r, 'checks', {
          base: r.base,
          head: r.head,
          decisionCount: r.decisions?.length ?? 0,
          results: r.checks,
        });
      }
      retainHumanReports(r);
      const failed = r.checks.filter((c) => c.exit !== null && c.exit !== 0);
      if (failed.length && r.rounds === r.limits.reviews && !r.checks.some(c => c.status === 'blocked')) {
        const next = repairFinalChecks(r, failed);
        if (next) return next;
      }
      if (finalFix) {
        const revalidate = r.revalidateHead === r.head;
        const problems = r.checks.filter(c => c.exit !== 0 &&
          !(c.status === 'skipped' && c.output === 'No changed files of this type.'));
        if (problems.length) {
          delete r.revalidateHead;
          validateFixes(r);
          throw new Unresolved('Final fix failed validation or could not run: ' + problems.map(c => c.name).join(', '));
        }
        const missing = r.finalChecks?.filter(name => !r.checks?.some(c => c.name === name && c.exit === 0 && !c.status));
        if (missing?.length) {
          validateFixes(r);
          throw new Unresolved('Previously failing checks did not pass: ' + missing.join(', '));
        }
        const blockers = openBlockers(r);
        const confirmTests = r.fixCoverage?.head !== r.head && canConfirmTests(r, blockers);
        const needsCoverage = !blockers.length && r.fixCoverage?.head !== r.head &&
          r.review?.acceptanceCriteria?.some(c => c.gap && !c.publishedScreenshot);
        if ((revalidate || confirmTests || needsCoverage) && r.checks.some(c => c.exit === 0 && !c.status)) {
          threshold(r, db, 'agentTurns', r.turns, r.limits.agentTurns, true);
          delete r.revalidateHead;
          r.fixCoverage = { head: r.head, criteria: [] };
          db.save(r, 'reserve_agent_turn', { turn: ++r.turns, head: r.head, role: 'fix-evidence' });
          const evidence = await a.collectFixEvidence();
          if (revalidate || confirmTests) recordFixes(r, evidence.findingUpdates);
          r.fixCoverage = { head: r.head, criteria: evidence.coverage, unverified: evidence.unverified };
          db.save(r, 'fix_evidence', { head: r.head, ...evidence });
        }
        const unresolved = validateFixes(r);
        if (!revalidate && needsCoverage && !r.coverageRepair) {
          const gaps = missingCoverage(r);
          if (gaps.length) {
            const next = repairFinalChecks(r, r.checks.filter(c => c.exit === 0), gaps);
            if (next) {
              r.coverageRepair = true;
              return next;
            }
          }
        }
        if (unresolved.length)
          throw new Unresolved('Missing fix evidence or passing validation for ' + unresolved.map(f => f.id).join(', ') + '.');
      }
      if (browserLimitReached(r) &&
          failed.some(c => ['Browser QA', 'Independent browser QA', 'Browser evidence assessment'].includes(c.name)))
        throw new Unresolved('Browser QA failed at the configured iteration limit. Inspect the browser evidence.');
      if (failed.length && r.verificationDeferral?.head === r.head)
        throw new Human('Configured checks failed. Fix them before manual QA: ' + failed.map(c => c.name).join(', '));
      if (failed.length && r.rounds >= r.limits.reviews)
        throw new Unresolved('Required validation failed: ' + failed.map(c => c.name).join(', '));
      if (failed.length) return fix(r, JSON.stringify(failed), 'check');
      const blocked = r.checks.find(c => c.status === 'blocked' && c.name !== 'Browser QA');
      if (blocked && r.verificationDeferral?.head === r.head)
        throw new Infrastructure('Configured check could not run: ' + blocked.name + '. Inspect the check details before retrying.');
      const blocker = acceptanceBlocker(r);
      if (blocker) throw new Infrastructure(blocker);
      if (r.checks.some(({ name, status }) => name === 'Browser QA' && status === 'blocked'))
        throw new Infrastructure('Browser QA is unverified for this revision. Retry verification after resolving the browser blocker.');
      if (!r.checks.some(({ exit }) => exit !== null))
        throw new Human('No verification commands completed');
      r.checkFixes = 0;
      if (r.verificationDeferral && r.verificationDeferral.head === r.head) {
        r.verificationDeferral.checksCompleted = true;
        if (!checksComplete(r)) throw new Infrastructure('Configured checks remain incomplete. Resolve them before manual QA.');
      } else r.verified = r.head;
      return 'publish';
    }
    case 'publish':
      if (!readyToPublish(r))
        throw new Human('Missing revision-bound evidence');
      r.pr = await a.publish();
      // Commits pushed to the branch outside Devloop are adopted without review or tests, so review them first.
      if (!readyToPublish(r)) return 'review';
      return 'ci';
    case 'ci': {
      const failure = await a.ci();
      if (failure && r.verificationDeferral && r.verificationDeferral.head === r.head)
        throw new Human('CI failed on the deferred revision. Resolve the failure before manual QA.');
      if (failure && r.rounds >= r.limits.reviews) throw new Unresolved('Required CI failed: ' + failure);
      if (failure) return fix(r, failure, 'ci');
      return 'teardown';
    }
    case 'teardown':
      await a.teardown();
      return r.pr ? 'handoff' : 'publish';
    case 'handoff': {
      // A run stopped here by an adopted, unreviewed head resumes through review instead of blocking again.
      if (r.head && !readyToPublish(r)) return 'review';
      const hold = (r.p.manualQA ?? !!r.p.development) && r.manualApproval !== r.head;
      await a.handoff(hold);
      if (hold) {
        r.status = 'awaiting_manual_qa';
        r.reason = r.verificationDeferral?.humanReported && r.verificationDeferral.head === r.head
          ? 'Developer confirmations recorded. Review the draft and remaining manual QA items.'
          : r.verificationDeferral && r.verificationDeferral.head === r.head
          ? 'Verify the deferred criteria manually before approval: ' + r.verificationDeferral.criteria.join(', ')
          : 'Review the tested revision before marking the PR ready.';
        return 'handoff';
      }
      return 'done';
    }
    case 'done':
      return 'done';
    default:
      await a[r.stage]();
      return following[r.stage]!;
  }
}
function finalizeReview(r: Run, db: Store, previous?: ReturnType<Store['completedReviews']>[number]): Stage {
  const verdict = r.review!;
  const decisionCount = r.decisions?.length ?? 0;
  const sameDecisions = previous && ((previous.decisionCount ?? 0) === decisionCount ||
    canReuseDeferralCheckpoint(r, previous.decisionCount ?? 0, reviewPrerequisites(verdict)));
  if (!verdict.humanInput && sameDecisions) {
    const scenarios = verdict.browserScenarios ?? [];
    const ids = new Set(scenarios.map(({ id }) => id));
    const omitted = previous.result.browserScenarios?.filter(({ id }) => !ids.has(id));
    if (omitted?.length) verdict.browserScenarios = [...scenarios, ...omitted];
  }
  if (!verdict.humanInput) {
    const finding = coverageFinding(r, (previous?.decisionCount ?? 0) === decisionCount ? previous?.result.acceptanceCriteria : undefined);
    if (finding) verdict.findings.push(finding);
  }
  const tracking = reconcileFindings(r, verdict, r.rounds);
  const retry = !!r.verificationRetry;
  r.verificationRetry = false;
  let next: Stage = 'review';
  let stop: unknown;
  try {
    next = applyReview(r);
  } catch (error) {
    stop = error; // Save the verdict first so a resume does not pay for the review again.
  }
  if (!r.pendingInput) delete r.reviewThread;
  db.save(r, r.pendingInput ? 'review_response' : 'review', {
    decisionCount, base: r.base, head: r.head, result: verdict, round: r.rounds, tracking, ...(retry ? { retry: true } : {}),
  });
  if (stop) throw stop;
  return next;
}
function afterImplementation(r: Run): Stage {
  const dependencies = registerDependencies(r, r.summary?.dependencies ?? []);
  if (requestDecision(r, r.summary?.humanInput)) return 'implement';
  if (requestDependencyDecision(r, dependencies))
    return 'implement';
  return 'snapshot';
}
export async function execute(r: Run, a: Actions, db: Store, s: AbortSignal) {
  if (!s.aborted && !db.cancelled(r.key)) recoverRepeatedDeferral(r, db);
  if (
    r.pendingInput ||
    r.status === 'awaiting_human_input' ||
    r.status === 'awaiting_manual_qa' ||
    r.status === 'completed' ||
    r.status === 'done' ||
    r.status === 'cancelled' ||
    r.status === 'blocked'
  )
    return;
  const interrupted = r.inflight;
  // Start a fresh activation; time between heartbeats and a crashed owner's exit is unknown.
  const activated = Date.now();
  r.clockAt = activated;
  r.deadline = activated + r.limits.minutes * 60000 - (r.activeMs ?? 0);
  r.status = 'running';
  delete r.failureKind;
  r.reason = '';
  r.stageStarted = activated;
  try {
    if (db.cancelled(r.key)) throw Error('Interrupted');
    if (interrupted) await a.recover();
    reconcile(r, db);
    delete r.limitStop;
    r.deadline = r.clockAt! + r.limits.minutes * 60000 - (r.activeMs ?? 0);
    if (interrupted) {
      db.save(r, 'recover_interrupted_stage');
    }
    while (r.stage !== 'done') {
      if (db.cancelled(r.key) || db.pauseRequested(r.key) || s.aborted)
        throw Error('Interrupted');
      checkUsage(r, db);
      threshold(
        r,
        db,
        'minutes',
        Math.max(0, r.limits.minutes - (r.deadline - Date.now()) / 60000),
        r.limits.minutes,
        true,
      );
      r.inflight = true;
      if (!db.save(r, 'start', { head: r.head })) throw Error('Interrupted');
      try {
        const before = r.stage;
        const next = await step(r, a, db);
        if (db.cancelled(r.key) || db.pauseRequested(r.key) || s.aborted)
          throw Error('Interrupted');
        if (r.pendingInput) return;
        r.stage = next;
        r.inflight = false;
        delete r.phase;
        r.stageStarted = Date.now();
        if ((r.status as Run['status']) === 'awaiting_manual_qa') return;
        db.save(r, 'completed_stage', { previous: before, head: r.head });
      } catch (e) {
        if (
          e instanceof Human ||
          e instanceof Infrastructure ||
          e instanceof BudgetPause ||
          s.aborted ||
          db.pauseRequested(r.key) ||
          db.cancelled(r.key)
        )
          throw e;
        r.reason = (e as Error).message;
        db.save(r, 'infrastructure_failure', { message: r.reason });
        if (r.retries >= r.limits.infraRetries)
          throw new Infrastructure(
            'Infrastructure retry limit reached: ' + r.reason,
          );
        r.retries++;
        db.save(r, 'retry', { attempt: r.retries });
        await wait(250 * 2 ** Math.min(r.retries, 5), undefined, { signal: s });
        await a.recover();
      }
    }
    r.status = 'done';
    r.reason = '';
  } catch (err) {
    const e =
      r.clockAt !== undefined &&
      Date.now() >= r.deadline &&
      !db.cancelled(r.key)
        ? new BudgetPause(r, 'minutes', r.limits.minutes, r.limits.minutes)
        : err;
    const paused = db.pauseRequested(r.key);
    r.reason = paused ? 'Paused by user' : (e as Error).message;
    if (e instanceof BudgetPause) r.limitStop = e.detail;
    r.failureKind =
      e instanceof BudgetPause
        ? 'budget'
        : paused || s.aborted || db.cancelled(r.key)
          ? 'interruption'
          : e instanceof Unresolved
            ? 'implementation'
            : e instanceof OrchestrationError
              ? 'orchestration'
              : e instanceof Human
                ? 'decision'
              : 'infrastructure';
    r.status = db.cancelled(r.key)
      ? 'cancelled'
      : paused || s.aborted || e instanceof BudgetPause
        ? 'paused'
        : 'blocked';
  } finally {
    if (r.clockAt !== undefined) {
      r.activeMs = (r.activeMs ?? 0) + Math.max(0, Date.now() - r.clockAt);
      delete r.clockAt;
    }
    delete r.phase;
    if (db.cancelled(r.key)) db.finishCancellation(r);
    else if (!db.save(r, r.status, {
      reason: r.reason,
      limit: r.limitStop,
      question: r.pendingInput,
    })) db.finishCancellation(r);
    else if (r.pr && r.head && r.publishedHead === r.head && !s.aborted) {
      const rounds = (r.priorReviewRounds ?? 0) + db.reviewRounds(r);
      try {
        await a.refreshPR({ ...r, rounds });
      } catch (error) {
        db.save(r, 'pr_summary_refresh_failed', { message: (error as Error).message });
      }
    }
  }
}
