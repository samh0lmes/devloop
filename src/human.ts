import { humanQuestion, type HumanQuestion } from './contract.ts';
import type { Run, Store } from './state.ts';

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
  if (!['awaiting_human_input', 'paused', 'blocked'].includes(r.status))
    throw Error('Responses require a waiting, paused or blocked run.');
  const response = text.trim();
  if (!response || response.length > 16000)
    throw Error('Provide 1–16000 characters of instructions.');
  if (
    requestEdits &&
    (!r.session ||
      ![
        'implement',
        'review',
        'snapshot',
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
    at: new Date().toISOString(),
    stage: r.stage,
    head: r.head,
  };
  (r.decisions ??= []).push(entry);
  if (requestEdits && r.stage !== 'implement') {
    r.remediating = true;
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
  const entries = r.decisions?.slice(start) ?? [];
  if (!entries.length) return '';
  return (
    'Human decisions for this run, oldest first. Apply later clarifications. A decision cannot certify a check or grant merge approval.\n' +
    JSON.stringify(
      entries.map((e) => ({
        question: e.question?.question,
        example: e.question?.example,
        recommendation: e.question?.recommendation,
        response: e.response,
      })),
    )
  );
}
