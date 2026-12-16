import {
  browserObservation,
  type BrowserObservation,
  type BrowserScenario,
} from './contract.ts';
import type { BrowserEvidence, Run } from './state.ts';
import { deferredChecks, verificationMode } from './decisions.ts';

const prefix = 'DEVLOOP_QA ';

export const browserInstructions = [
  'For required browser QA, use browserScenarios with one stable id, reproducible steps, and an observable expected result per required scenario.',
  'The implementer proposes the complete plan and writes assertions. The independent reviewer checks the plan against the ticket, current decisions, and the actual assertions, then returns the complete required plan. Preserve IDs across revisions and include required scenarios whose evidence is missing or blocked. Omit a previously required scenario only when an explicit human decision removes it from scope.',
  'The flow receives the reviewed plan as JSON in DEVLOOP_QA_SCENARIOS. Emit one stdout line per scenario: DEVLOOP_QA followed by a space and JSON with id, status (passed, failed, or blocked), and observed (the actual result or the missing prerequisite).',
  'Emit passed only after observing the expected result in a browser. Use synthetic data and keep observations brief and free of secrets. A blocked result leaves QA unverified. A failed assertion enters the fix loop, even when the flow exits zero.',
  'Verify relevant user workflows, controls, navigation, state changes after reload or return, and meaningful error states. Use representative fixtures that make wrong behavior detectable and assert the outcome after each relevant action. Use lower-level tests for exhaustive backend edge cases.',
  'Check objective defects including clipping, overflow, overlap, broken responsive layouts, and inconsistent component use against existing repository UI conventions. Leave subjective product judgment to humans.',
  'Mark representative UI states with screenshot: true in the plan (up to five). For browser changes, save up to five representative PNG, JPEG, or WebP screenshots in DEVLOOP_ARTIFACTS_DIR. Use synthetic accounts and data, and mask any sensitive content before capturing.',
  'For each captured image emit DEVLOOP_SCREENSHOT followed by a space and JSON with scenario (reviewed ID), label (screen and state), file (basename), and sanitized: true. Emit browser evidence: provider only when the configured sandbox provider was actually exercised.',
].join('\n');

export function assessBrowserEvidence(
  head: string,
  plan: BrowserScenario[],
  stdout: string,
  redact: (value: string) => string = (value) => value,
  deferred: ReadonlyMap<string, string> = new Map(),
  provider: ReadonlyMap<string, string> = new Map(),
): BrowserEvidence {
  const issues: string[] = [];
  const required = new Set(plan.map((scenario) => scenario.id));
  if (!plan.length) issues.push('The review supplied no browser scenarios.');
  if (required.size !== plan.length)
    issues.push('The review repeated a browser scenario ID.');
  const reports = new Map<string, BrowserObservation>();
  const duplicates = new Set<string>();
  let malformed = false;
  let unexpected = false;
  for (const line of stdout.split('\n')) {
    if (!line.startsWith(prefix)) continue;
    let observation: BrowserObservation;
    try {
      observation = browserObservation.parse(JSON.parse(line.slice(prefix.length)));
    } catch {
      malformed = true;
      continue;
    }
    if (deferred.has(observation.id)) continue;
    if (!required.has(observation.id)) {
      unexpected = true;
      continue;
    }
    const prior = reports.get(observation.id);
    if (prior) duplicates.add(observation.id);
    // An explicit failure stays actionable even if the flow also reported a pass.
    if (prior?.status !== 'failed') reports.set(observation.id, observation);
  }
  if (malformed) issues.push('Malformed browser evidence.');
  if (unexpected) issues.push('The flow reported a scenario outside the reviewed plan.');
  for (const id of duplicates) issues.push('Multiple observations for ' + id + '.');
  return {
    head,
    issues,
    scenarios: plan.map((scenario) => {
      const blocked = deferred.get(scenario.id);
      if (blocked) return { ...scenario, status: 'blocked', observed: redact(blocked) };
      const report = reports.get(scenario.id);
      if (!report || (duplicates.has(scenario.id) && report.status !== 'failed'))
        return { ...scenario, status: 'unverified' };
      const providerMissing = provider.get(scenario.id);
      if (providerMissing && report.status === 'passed' && report.evidence !== 'provider')
        return { ...scenario, status: 'blocked', observed: redact(report.observed + ' Provider verification still needed: ' + providerMissing), evidence: 'synthetic' };
      return { ...scenario, status: report.status, observed: redact(report.observed), evidence: report.evidence ?? undefined };
    }),
  };
}

export function deferredBrowserScenarios(r: Run) {
  return new Map(deferredChecks(r).filter((entry) => verificationMode(r, entry) === 'deferred').flatMap((entry) =>
    entry.checks.map((id) => [id, 'Deferred: ' + entry.description] as const)));
}

export function providerBrowserScenarios(r: Run) {
  const scenarios = new Map<string, string>();
  for (const entry of deferredChecks(r).filter((item) => verificationMode(r, item) === 'provider')) {
    for (const id of entry.checks) {
      const prior = scenarios.get(id);
      scenarios.set(id, prior ? prior + '; ' + entry.description : entry.description);
    }
  }
  return scenarios;
}
export function outstandingVerification(r: Run) {
  const browser = browserQA(r);
  const passed = new Set([
    ...(r.head && r.verified === r.head ? r.checks : undefined)?.filter(({ exit }) => exit === 0).map(({ name }) => 'check:' + name) ?? [],
    ...browser?.scenarios.filter((scenario) => scenario.status === 'passed' && !!scenario.observed &&
      !browser.issues.length).map(({ id }) => id) ?? [],
  ]);
  return deferredChecks(r).flatMap((entry) => {
    if (!entry.checks.length) return [entry];
    const checks = entry.checks.filter((check) => !passed.has(check));
    return checks.length ? [{ ...entry, checks }] : [];
  });
}

// A project without a browser section does not use browser QA, so nothing can block on it.
export function browserQA(r: Run) {
  if (r.p && !r.p.browser) return;
  const plan = r.review?.browserScenarios ?? [];
  if (!r.head || !(r.browserNeeded || plan.length)) return;
  const deferred = deferredBrowserScenarios(r);
  if (r.browserEvidence?.head === r.head && r.browserEvidence.scenarios.length === plan.length &&
      r.browserEvidence.scenarios.every(({ id, steps, expected, screenshot }, index) =>
        id === plan[index].id && steps === plan[index].steps && expected === plan[index].expected &&
        !!screenshot === !!plan[index].screenshot)) {
    return {
      ...r.browserEvidence,
      scenarios: r.browserEvidence.scenarios.map((scenario) => {
        const reason = deferred.get(scenario.id);
        return reason ? { ...scenario, status: 'blocked', observed: reason } : scenario;
      }),
    };
  }
  return assessBrowserEvidence(r.head, plan, '', undefined, deferred);
}

export function missingBrowserScreenshots(r: Run) {
  const images = r.head && r.qaArtifacts?.head === r.head ? r.qaArtifacts.images : [];
  return (browserQA(r)?.scenarios ?? []).filter(({ id, status, screenshot }) =>
    status === 'passed' && screenshot && !images.some((image) => image.scenario === id),
  );
}

export function browserQAPassed(r: Run) {
  const evidence = browserQA(r);
  const plan = r.review?.browserScenarios ?? [];
  if (!evidence || evidence.issues.length || !plan.length ||
      evidence.scenarios.length !== plan.length || missingBrowserScreenshots(r).length) return false;
  if (r.qaAgent && (r.qaAssessment?.head !== r.head || r.qaAssessment?.findings.length))
    return false;
  return evidence.scenarios.every(
    ({ id, steps, expected, status, observed }, index) =>
      status === 'passed' &&
      !!observed &&
      id === plan[index].id &&
      steps === plan[index].steps &&
      expected === plan[index].expected,
  );
}
