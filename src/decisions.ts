import { OrchestrationError, type Dependency, type HumanQuestion } from './contract.ts';
import type { Run, Store } from './state.ts';

type Decision = NonNullable<Run['decisions']>[number];
const tickets = (text: string) => [...new Set(text.match(/\b[A-Z][A-Z0-9]*-[1-9]\d*\b/g) ?? [])];
const stop = new Set('a an and are as at be by can could do does for from has how i in is it of on or should that the this to until was were what when where which who will with would'.split(' '));
function words(text: string) {
  return new Set(text.toLowerCase().match(/[a-z0-9]+/g)
    ?.filter((word) => !stop.has(word))
    .map((word) => word.replace(/(?:ing|ed|s)$/u, '')) ?? []);
}
function similarity(a: string, b: string) {
  const left = words(a), right = words(b);
  const common = [...left].filter((word) => right.has(word)).length;
  return (2 * common) / (left.size + right.size || 1);
}
function related(a: string, b: string) {
  const left = tickets(a), right = tickets(b);
  if (left.length && right.length && !left.some((id) => right.includes(id))) return false;
  return similarity(a, b) >= 0.55 || (
    left.some((id) => right.includes(id)) && similarity(a, b) >= 0.35
  );
}

export function verificationOnly(text: string) {
  return (
    /\bverification[- ]only\b|\b(?:cannot|can't|could not) (?:yet )?be (?:verified|checked|tested)\b|\b(?:for|before|defer(?:red)?)\b[^.]{0,100}\b(?:verifi(?:cation|ed)|qa|checks|tests)\b|\b(?:qa|checks|tests|verification)\b[^.]{0,100}\b(?:blocked|deferred|unverified)\b/i.test(text) &&
    !/\b(?:blocks? implementation|implementation cannot|must implement|cannot implement)\b/i.test(text)
  );
}

export function resolution(question: HumanQuestion | undefined, response: string) {
  if (question?.kind === 'dependency' && verificationOnly(question.context + ' ' + question.reason) &&
    !/\b(?:do not|don.t|cannot|never)\s+(?:defer|skip)\b/i.test(response) &&
    (/\b(?:defer|deferring|deferred)\b/i.test(response) || (
      /^(?:yes|approved|agreed)[.!]?$/i.test(response.trim()) &&
      /\b(?:defer|record .*blocked|continue independent checks)\b/i.test(question.recommendation)
    ))) return 'defer-verification' as const;
  return 'answered' as const;
}

export function isDeferral(entry: Decision) {
  return (entry.resolution ?? resolution(entry.question, entry.response)) === 'defer-verification';
}

function matches(a: HumanQuestion, b: HumanQuestion) {
  if (a.kind !== b.kind) return false;
  if (a.decisionKey && b.decisionKey && a.decisionKey.toLowerCase() === b.decisionKey.toLowerCase())
    return true;
  if (a.kind === 'dependency') return related(a.context, b.context);
  return related(a.question + ' ' + a.context, b.question + ' ' + b.context) ||
    (similarity(a.question, b.question) >= 0.65 && similarity(a.context, b.context) >= 0.38);
}

export function priorDecision(r: Run, question: HumanQuestion) {
  const previous = r.decisions?.findLast((entry) => entry.question && matches(entry.question, question));
  if (!previous) return;
  const changed = question.newEvidence;
  if (changed) {
    const prior = words(previous.question?.newEvidence ?? previous.question!.context);
    const novel = [...words(changed)].filter((word) => !prior.has(word));
    if (novel.length >= 3 || (novel.length >= 1 && /\d/.test(novel.join(' ')))) return;
  }
  return previous;
}

export function recoverRepeatedDeferral(r: Run, db: Store) {
  if (r.status !== 'awaiting_human_input' || !r.pendingInput) return;
  const previous = priorDecision(r, r.pendingInput);
  if (!previous || !isDeferral(previous)) return;
  const pending = r.pendingInput;
  previous.resolution ??= 'defer-verification';
  registerDependencies(r, [pending.context]);
  delete r.pendingInput;
  delete r.failureKind;
  r.status = 'paused';
  r.reason = 'Using saved verification deferral; ready to resume ' + r.stage;
  db.save(r, 'resolved_decision_reused', { question: pending, answeredAt: previous.at });
}

export function registerDependencies(
  r: Run, reports: (Dependency | string)[],
): Dependency[] {
  const blocked: Dependency[] = [];
  for (const report of reports) {
    const text = typeof report === 'string' ? report : report.description;
    const approved = r.decisions?.findLast((entry) => isDeferral(entry) && entry.question &&
      related(text, entry.question.context));
    const known = r.dependencies?.find((entry) => typeof report === 'string'
      ? related(text, entry.description)
      : entry.key.toLowerCase() === report.key.toLowerCase() ||
        (entry.key === entry.description && entry.scope === report.scope && related(text, entry.description)));
    let entry: Dependency;
    if (typeof report === 'string') {
      const scope = approved || verificationOnly(text) ? 'verification' : (known?.scope ?? 'implementation');
      entry = { key: known?.key ?? text, description: text, scope,
        checks: known?.checks ?? [], blocksProgress: scope === 'implementation' };
    } else entry = report;
    if (entry.scope === 'verification' && !entry.checks.length) {
      const ids = tickets(text);
      entry = { ...entry, checks: known?.checks.length ? known.checks : (r.review?.browserScenarios ?? r.summary?.browserScenarios ?? [])
        .filter((scenario) => ids.some((id) => (scenario.steps + ' ' + scenario.expected).includes(id)))
        .map(({ id }) => id) };
    }
    const entries = r.dependencies ??= [];
    if (known) entries[entries.indexOf(known)] = entry;
    else entries.push(entry);
    if (entry.scope === 'implementation' && entry.blocksProgress) blocked.push(entry);
  }
  return blocked;
}

export function isDeferredQuestion(r: Run, question: HumanQuestion) {
  if (question.kind !== 'dependency' || question.newEvidence) return false;
  const prior = priorDecision(r, question);
  if (prior && isDeferral(prior)) return true;
  return (r.dependencies ?? []).some((entry) =>
    (entry.scope === 'verification' || entry.scope === 'out-of-scope' || !entry.blocksProgress) && (entry.key === question.decisionKey ||
      related(entry.description, question.context)));
}

export function reportsDeferredVerification(r: Run, reports: (Dependency | string)[]) {
  return deferredChecks(r).some((entry) => reports.some((report) =>
    typeof report === 'string' ? related(entry.description, report) : entry.key === report.key));
}

export function verificationMode(r: Run, entry: Dependency) {
  if (r.decisions?.some((decision) => isDeferral(decision) && decision.question &&
      (entry.key === decision.question.decisionKey || related(entry.description, decision.question.context))))
    return 'deferred';
  if (entry.verificationMode) return entry.verificationMode;
  // Older saved reports lack an explicit mode. Keep the default conservative
  // and retry only identifiable runner prerequisites or provider-backed flows.
  if (/\b(?:sandbox|hosted checkout|provider delivery)\b/i.test(entry.description)) return 'provider';
  if (/\b(?:loopback|native dependencies|resolver binding|migrated (?:database|postgresql)|verification runner)\b/i.test(entry.description))
    return 'runner';
  return 'deferred';
}

export function deferredChecks(r: Run) {
  return (r.dependencies ?? []).filter(({ scope }) => scope === 'verification');
}

export function canReuseDeferralCheckpoint(r: Run, decisionCount: number, reports: (Dependency | string)[], question?: HumanQuestion | null) {
  const subsequent = r.decisions?.slice(decisionCount) ?? [];
  return subsequent.length > 0 && subsequent.every((entry) => isDeferral(entry) && entry.question &&
    reports.some((report) => typeof report === 'string'
      ? related(report, entry.question!.context)
      : report.scope === 'verification' && (report.key === entry.question!.decisionKey ||
        related(report.description, entry.question!.context)))) &&
    (!question || isDeferredQuestion(r, question));
}

export function repeatedDecisionError(question: HumanQuestion) {
  return new OrchestrationError(
    'The agent requested an already answered decision without new evidence. Review the saved answer and agent output, then retry this stage with any missing facts. Decision: ' + question.question,
  );
}
