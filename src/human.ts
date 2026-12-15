import { humanQuestion, type HumanQuestion } from './contract.ts';
import type { Run, Store } from './state.ts';
import { resolution } from './decisions.ts';

export function awaitInput(r: Run, question: HumanQuestion) {
  r.pendingInput = {
    ...humanQuestion.parse(question),
    stage: r.stage,
    head: r.head,
  };
  r.status = 'awaiting_human_input';
  r.failureKind = 'decision';
  r.reason = question.reason;
  r.inflight = false;
}
export function recordResponse(
  r: Run,
  db: Store,
  text: string,
  requestEdits = false,
) {
  if (!['awaiting_human_input', 'awaiting_manual_qa', 'paused', 'blocked'].includes(r.status))
    throw Error('Responses require a waiting, paused or blocked run.');
  if (r.status === 'awaiting_manual_qa' && !requestEdits) throw Error('Submit manual QA feedback as implementation edits.');
  const response = text.trim();
  if (!response || response.length > 16000)
    throw Error('Provide 1–16000 characters of instructions.');
  if (
    requestEdits &&
    ((!r.session && r.status !== 'awaiting_manual_qa') ||
      ![
        'implement',
        'review',
        'snapshot',
        'draft',
        'precheck',
        'checks',
        'publish',
        'ci',
        'teardown',
        'handoff',
      ].includes(r.stage))
  )
    throw Error('No prepared implementation session is available for edits.');
  const entry = {
    question: r.pendingInput,
    response,
    resolution: resolution(r.pendingInput, response),
    at: new Date().toISOString(),
    stage: r.stage,
    head: r.head,
  };
  (r.decisions ??= []).push(entry);
  r.verificationRetries = 0;
  r.verificationRetry = false;
  if (r.status === 'awaiting_manual_qa') {
    r.manualFeedback = true;
    r.status = 'paused';
    delete r.manualApproval;
  }
  if (requestEdits && r.stage !== 'implement') {
    r.remediating = !r.manualFeedback;
    r.fixKind = 'human';
    // The developer has given direction, so earlier automatic attempts no longer count against a finding.
    for (const finding of r.findings ?? []) finding.attempts = 0;
    r.checkFixes = 0;
    r.stage = 'implement';
    r.approval = undefined;
    r.verified = undefined;
    r.browserEvidence = undefined;
    r.qaAssessment = undefined;
    r.qaThread = undefined;
    r.reviewThread = undefined;
    r.implementationAttempt = undefined;
  }
  if (r.pendingInput) {
    delete r.pendingInput;
    r.status = 'paused';
    r.reason = 'Answer saved; ready to resume ' + r.stage;
    delete r.failureKind;
  }
  db.save(r, 'human_response', entry);
}
export function decisionContext(r: Run, start = 0) {
  const entries = r.decisions?.filter((entry, index) => entry.question || index >= start) ?? [];
  if (!entries.length && !r.dependencies?.length) return '';
  return 'Resolved decisions and known dependencies for this run. Apply later clarifications. A deferral does not certify a check or grant merge approval.\n' +
    JSON.stringify({
      decisions: entries.map((entry) => ({
        issue: entry.question,
        resolution: entry.resolution ?? resolution(entry.question, entry.response),
        response: entry.response,
        stage: entry.stage,
        head: entry.head,
      })),
      dependencies: r.dependencies ?? [],
    });
}
