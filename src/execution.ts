import { z } from 'zod';
import type { Project } from './config.ts';
import { Human, Unresolved } from './contract.ts';
import { acceptanceVerification, manualCoverageCriteria } from './acceptance.ts';
import { blockerFeedback, exhausted, openBlockers } from './findings.ts';
import type { Run } from './state.ts';

export const executionOptions = z.strictObject({
  preset: z.enum(['lightweight', 'standard', 'high-assurance']),
  reviews: z.int().min(1).max(20),
  fixes: z.int().min(0).max(100),
  browserQA: z.boolean(),
  browserIterations: z.int().min(1).max(100),
  tests: z.boolean(),
  testScope: z.enum(['relevant', 'all']),
  optionalValidation: z.boolean(),
}).partial();
type Options = z.infer<typeof executionOptions>;

const toggles = { browserQA: 'browser-qa', tests: 'tests', optionalValidation: 'optional-validation' };
const counts = { reviews: 'max-reviews', fixes: 'max-fixes', browserIterations: 'max-browser-iterations' };
export const executionNames = { preset: 'preset', ...toggles, ...counts, testScope: 'test-scope' };

export const executionFlags = {
  preset: { type: 'string' }, execution: { type: 'string' },
  'max-reviews': { type: 'string' }, 'max-fixes': { type: 'string' },
  'browser-qa': { type: 'boolean' }, 'no-browser-qa': { type: 'boolean' },
  'max-browser-iterations': { type: 'string' },
  tests: { type: 'boolean' }, 'no-tests': { type: 'boolean' }, 'test-scope': { type: 'string' },
  'optional-validation': { type: 'boolean' }, 'no-optional-validation': { type: 'boolean' },
} as const;

// Parse only the caller's execution directive. Ticket content never controls the workflow.
function directive(input: string): Options {
  const options: Options = {};
  const text = input.trim().toLowerCase().replace(/^run devloop (?:with )?/, '').replace(/\.$/, '');
  for (const part of text.split(/ (?:with|and|but) |, */)) {
    const mode = /^(?:in )?(lightweight|standard|high[- ]assurance)(?: mode)?$/.exec(part);
    const count = /^(one|two|three|\d+) (?:code )?reviews?$/.exec(part);
    if (mode) options.preset = executionOptions.shape.preset.parse(mode[1].replace(' ', '-'));
    else if (count) {
      const words: Record<string, number> = { one: 1, two: 2, three: 3 };
      options.reviews = words[count[1]] ?? Number(count[1]);
    }
    else if (/^(no browser qa|skip browser qa|browser qa disabled)$/.test(part)) options.browserQA = false;
    else if (/^browser qa( enabled)?$/.test(part)) options.browserQA = true;
    else throw Error('Unknown execution instruction: ' + part);
  }
  return options;
}

export function runExecution(v: Record<string, unknown>): Options {
  const options: Record<string, unknown> = v.execution !== undefined ? directive(String(v.execution)) : {};
  for (const [key, flag] of Object.entries(toggles)) {
    if (v[flag] && v['no-' + flag]) throw Error('Conflicting flags for --' + flag);
    if (v[flag] || v['no-' + flag]) options[key] = !!v[flag];
  }
  for (const [key, flag] of Object.entries(counts)) {
    if (v[flag] !== undefined) {
      if (!/^\d+$/.test(String(v[flag]))) throw Error('Expected integer for --' + flag);
      options[key] = Number(v[flag]);
    }
  }
  if (v.preset !== undefined) options.preset = v.preset;
  if (v['test-scope'] !== undefined) options.testScope = v['test-scope'];
  return executionOptions.parse(options);
}

export function resolveExecution(p: Project, options: Options, reviews: number) {
  const overrides = { ...p.execution, ...options };
  const preset = overrides.preset ?? 'standard';
  const defaults = {
    lightweight: { reviews: 1, fixes: 5, browserIterations: 3, browserQA: false, testScope: 'relevant' },
    standard: { reviews, fixes: null, browserIterations: null, browserQA: !!p.browser, testScope: 'all' },
    'high-assurance': { reviews: 5, fixes: 5, browserIterations: 3, browserQA: !!p.browser, testScope: 'all' },
  } as const;
  const plan = { preset, tests: true, optionalValidation: true, ...defaults[preset], ...overrides };
  if (plan.browserQA && !p.browser) throw Error('Browser QA enabled but no project browser is configured.');
  const skippedChecks = p.checks.filter(c => !enabled(c, plan)).map(c => c.name);
  const skippedOptional = p.checks.filter(c => c.kind === 'optional' && !plan.optionalValidation).map(c => c.name);
  return { ...plan, skippedOptional, skippedChecks, boundedReview: preset !== 'standard' || overrides.reviews !== undefined };
}
export type Execution = ReturnType<typeof resolveExecution>;

function enabled(c: Project['checks'][number], plan: Pick<Required<Options>, 'tests' | 'testScope' | 'optionalValidation'>): boolean {
  if (c.kind === 'validation') return true;
  if (c.kind === 'optional') return plan.optionalValidation;
  return plan.tests && (plan.testScope === 'all' || !c.extended);
}

export function executionProject(p: Project, plan?: Execution): Project {
  if (!plan) return p;
  return { ...p, browser: plan.browserQA ? p.browser : undefined,
    checks: p.checks.filter(c => enabled(c, plan)),
  };
}

export function executionPlan(r: Run) {
  const plan = r.execution;
  const warnings: string[] = [];
  if (plan && !plan.tests) warnings.push('Automated tests disabled. Regression coverage will be missing.');
  if (plan?.tests && plan.testScope === 'relevant' && plan.skippedChecks.length)
    warnings.push('Reduced test scope. Check omitted suites for cross-module regressions.');
  if (plan && !plan.browserQA) warnings.push(r.browserRisk
    ? 'Browser QA disabled for a UI change. Verify the affected workflow manually.'
    : 'Browser QA disabled. Verify UI changes manually.');
  if (plan && !plan.optionalValidation) warnings.push('Optional validation disabled. Check omitted coverage before handoff.');
  return { ...plan, browserQA: !r.browserWaived && !!r.p.browser, qaAssessment: !!r.qaAgent, reviews: r.limits.reviews, checks: r.p.checks.map(c => c.name), warnings };
}

export function browserLimitReached(r: Run) {
  const limit = r.execution?.browserIterations;
  return limit != null && (r.browserIterations ?? 0) >= limit;
}

export function recoveryOption(r: Run) {
  if (r.status !== 'blocked' || r.pendingInput) return;
  const gaps = r.review?.acceptanceCriteria?.some(c => c.gap);
  if (r.failureKind !== 'implementation' && !(r.stage === 'checks' && r.failureKind === 'infrastructure' && gaps)) return;
  const limit = r.execution?.fixes;
  if (r.stage === 'implement' && r.remediating && !r.implementationAttempt &&
      limit != null && limit < 100 && (r.fixIterations ?? 0) === limit)
    return { action: 'extend-fixes' as const, limit };
  if (r.stage === 'checks' && r.head && r.head === r.finalFixHead && r.rounds === r.limits.reviews &&
      !r.pendingReviews && !r.verificationDeferral && !browserLimitReached(r) && (openBlockers(r).length || gaps)) {
    if (openBlockers(r).length && r.checksHead === r.head && r.checks?.some(c => c.exit != null && c.exit !== 0) &&
        limit != null && limit < 100 && r.fixIterations === limit) {
      const attempts = r.limits.findingAttempts ?? 2;
      const stuck = exhausted(r, attempts);
      if (!stuck.length) return { action: 'extend-fixes' as const, limit };
      if (attempts < 5 && stuck.every(f => f.attempts === attempts))
        return { action: 'extend-fixes' as const, limit, attempts };
    }
    return { action: 'revalidate-fixes' as const, head: r.head };
  }
}

export function missingCoverage(r: Run) {
  if (!r.head || r.fixCoverage?.head !== r.head || r.checksHead !== r.head ||
      r.finalFixHead !== r.head || openBlockers(r).length || r.pendingReviews || r.verificationDeferral ||
      !r.checks?.some(c => c.exit === 0) || r.checks.some(c => c.exit || c.status === 'blocked')) return [];
  return acceptanceVerification(r)?.criteria.filter(c => c.gap && !c.skipReason && !c.awaitingHuman)
    .map(c => c.outcome + ' — ' + c.gap) ?? [];
}

// An explicit, previewable continuation for a stopped run. Never applied by ordinary resume.
export function continuationPlan(r: Run) {
  if (manualCoverageCriteria(r).length) return;
  const option = recoveryOption(r);
  const plan = r.execution;
  if (!option || !plan || plan.fixes == null || r.pendingReviews || r.verificationDeferral) return;
  const gaps = missingCoverage(r);
  if (option.action !== 'extend-fixes' && !gaps.length) return;
  const used = r.fixIterations ?? 0;
  const fixes = used < plan.fixes ? plan.fixes : Math.min(100, used + 4);
  if (fixes <= used) return;
  const browserIterations = used === plan.fixes && plan.browserQA && !r.browserWaived && plan.browserIterations != null
    ? Math.max(plan.browserIterations, 3) : plan.browserIterations;
  return { fixes, remaining: fixes - used, browserIterations,
    attempts: option.attempts && option.attempts + 1, gaps };
}

export function continueToHandoff(r: Run) {
  const plan = continuationPlan(r);
  if (!plan) throw Error('Continuation is unavailable for this run.');
  if (plan.attempts) r.limits.findingAttempts = plan.attempts;
  if (plan.gaps.length) {
    r.coverageRepair = true;
    r.feedback = prepareCheckRepair(r, r.checks!.filter(c => c.exit === 0).map(c => c.name),
      'Add missing assertions for these requirements: ' + JSON.stringify(plan.gaps));
    r.stage = 'implement';
    r.fixKind = 'check';
    r.remediating = true;
    delete r.implementationAttempt;
  } else recoverFixes(r, r.execution!.fixes! + 1);
  r.execution!.fixes = plan.fixes;
  r.execution!.browserIterations = plan.browserIterations;
  return plan;
}

export function prepareCheckRepair(r: Run, names: string[], reason: string) {
  r.finalChecks = [...new Set([...r.finalChecks ?? [], ...names])];
  for (const f of r.findings ?? [])
    if ((f.status === 'addressed' || f.status === 'unresolved') && f.fixHead === r.head) f.status = 'open';
  return reason + '\nReconfirm the following fixes with evidence on the new revision: ' + blockerFeedback(openBlockers(r));
}

export function recoverFixes(r: Run, limit?: number, revision?: string) {
  const option = recoveryOption(r);
  if (limit !== undefined) {
    if (option?.attempts) throw Error('Also specify --limit findingAttempts=' + (option.attempts + 1));
    if (option?.action !== 'extend-fixes' || limit !== option.limit + 1)
      throw Error('Only one additional fix is available at an exhausted fix limit.');
    r.execution!.fixes = limit;
    if (r.stage === 'checks') {
      r.feedback = blockerFeedback(openBlockers(r)) + '\nFailed validation: ' +
        JSON.stringify(r.checks?.filter(c => c.exit != null && c.exit !== 0));
      r.stage = 'implement';
      r.fixKind = 'review';
      r.remediating = true;
      delete r.implementationAttempt;
    }
    return;
  }
  if (option?.action !== 'revalidate-fixes' || !revision || revision !== option.head)
    throw Error('Revalidation requires the current blocked final fix.');
  r.revalidateHead = revision;
  delete r.precheck;
  delete r.checksHead;
  delete r.verified;
  delete r.fixCoverage;
}

export function reserveBrowser(r: Run) {
  if (r.execution?.browserQA === false) throw new Human('Browser QA disabled.');
  if (browserLimitReached(r))
    throw new Unresolved('Browser QA limit reached. Verify the latest revision manually.');
  r.browserIterations = (r.browserIterations ?? 0) + 1;
}
