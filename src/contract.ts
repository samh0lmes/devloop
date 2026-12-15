import { z } from 'zod';
export const humanQuestion = z.strictObject({
  kind: z.enum(['ambiguity', 'product_decision', 'dependency']),
  question: z.string().trim().min(1),
  context: z.string().trim().min(1),
  example: z.string().trim().min(1),
  reason: z.string().trim().min(1),
  recommendation: z.string().trim().min(1),
  decisionKey: z.string().trim().min(1).nullish(),
  newEvidence: z.string().trim().min(1).nullish(),
});
export type HumanQuestion = z.infer<typeof humanQuestion>;
export const dependency = z.strictObject({
  key: z.string().trim().min(1),
  scope: z.enum(['verification', 'implementation', 'out-of-scope']),
  description: z.string().trim().min(1),
  checks: z.array(z.string().trim().min(1)),
  blocksProgress: z.boolean(),
  verificationMode: z.enum(['deferred', 'runner', 'provider']).nullish(),
});
export type Dependency = z.infer<typeof dependency>;
const browserScenarioId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const browserScenarios = z.array(
  z.strictObject({
    id: browserScenarioId,
    steps: z.string().trim().min(1).max(500),
    expected: z.string().trim().min(1).max(500),
  }),
);
export type BrowserScenario = z.infer<typeof browserScenarios>[number];
export const browserObservation = z.strictObject({
  id: browserScenarioId,
  status: z.enum(['passed', 'failed', 'blocked']),
  observed: z.string().trim().min(1).max(1000),
  evidence: z.enum(['synthetic', 'provider']).nullish(),
});
export type BrowserObservation = z.infer<typeof browserObservation>;
export const findingCategory = z.enum(['correctness', 'security', 'requirement', 'test', 'convention', 'style']);
export type FindingCategory = z.infer<typeof findingCategory>;
export const reviewFinding = z.strictObject({
  kind: z.enum(['blocking', 'optional', 'dependency']),
  severity: z.enum(['high', 'medium', 'low']),
  file: z.string().min(1),
  line: z.int().positive().nullable(),
  explanation: z.string().min(1),
  remediation: z.string().min(1),
  prerequisite: dependency.nullish(),
  // Echo the id of a tracked finding when this is the same issue; omit it for a new issue.
  id: z.string().trim().min(1).max(20).nullish(),
  category: findingCategory.nullish(),
  // A convention finding must cite the guidance file and the rule it applies.
  rule: z.strictObject({ file: z.string().trim().min(1).max(300), text: z.string().trim().min(1).max(300) }).nullish(),
  // Concrete evidence that changes the kind of a tracked finding (for example optional to blocking).
  newEvidence: z.string().trim().min(1).max(500).nullish(),
});
export type ReviewFinding = z.infer<typeof reviewFinding>;
export const findingVerdict = z.strictObject({
  id: z.string().trim().min(1).max(20),
  status: z.enum(['resolved', 'dismissed']),
  // For resolved, what in the fix diff you verified; for dismissed, why the finding was wrong.
  evidence: z.string().trim().min(1).max(500),
});
export type FindingVerdict = z.infer<typeof findingVerdict>;
export const review = z.strictObject({
  summary: z.string().min(1),
  humanInput: humanQuestion.nullable().optional(),
  findings: z.array(reviewFinding),
  resolved: z.array(findingVerdict).optional(),
  humanQA: z.array(z.string()),
  prSummary: z.array(z.string().trim().min(1).max(300)).min(2).max(4).nullish(),
  manualQA: z.array(z.strictObject({
    id: browserScenarioId,
    action: z.string().trim().min(1).max(240),
    expected: z.string().trim().min(1).max(240),
  })).max(8).nullish(),
  browserScenarios: browserScenarios.optional(),
});
export const fileOp = z.strictObject({
  op: z.enum(['delete', 'move']),
  path: z.string().min(1).max(300),
  to: z.string().max(300).nullable(),
});
export const implementation = z.strictObject({
  summary: z.string().min(1),
  commitMessage: z.string().trim().min(1).max(120).nullish(),
  humanInput: humanQuestion.nullable().optional(),
  decisions: z.array(z.string()),
  limitations: z.array(z.string()),
  dependencies: z.array(z.union([dependency, z.string()])).optional(),
  browserScenarios: browserScenarios.optional(),
  fileOps: z.array(fileOp).max(200).optional(),
});
export type Review = z.infer<typeof review>;
export type Implementation = z.infer<typeof implementation>;
export const qaAssessment = z.strictObject({
  notes: z.array(z.string().min(1).max(1000)).max(20),
  findings: z.array(z.string().min(1).max(1000)).max(20),
});
export type WorkerRole = 'implementation' | 'review' | 'qa';
export function resultContract(role: WorkerRole) {
  if (role === 'qa') return qaAssessment;
  if (role === 'review') return review.required().extend({
    prSummary: review.shape.prSummary, manualQA: review.shape.manualQA, resolved: review.shape.resolved,
  });
  return implementation.required().extend({ commitMessage: implementation.shape.commitMessage });
}
export class Human extends Error {}
export class Unresolved extends Human {}
export class Infrastructure extends Error {}
export class OrchestrationError extends Human {}
export const emit = (v: unknown) =>
  process.stdout.write(JSON.stringify(v) + '\n');
