import { z } from 'zod';
import { isAbsolute } from 'node:path';

export const safeName = z.string().regex(/^[a-z][a-z0-9_-]{0,60}$/);
const envKey = z.string().regex(/^[A-Z_][A-Z0-9_]*$/);
const path = z.string().refine(isAbsolute, 'expected absolute path');
const argv = z.array(z.string()).min(1);
const dockerImage = z.string().regex(/^[\w][\w./:@-]*$/);
const isolatedBrowser = z.strictObject({
  services: z.array(z.strictObject({
    image: dockerImage,
    port: z.int().min(1).max(65535),
    env: z.record(envKey, envKey).optional(),
  })).min(1).max(8).refine(
    (services) => new Set(services.map((service) => service.port)).size === services.length,
    'browser services must use different loopback ports',
  ),
  env: z.record(envKey, envKey).optional(),
  prepare: z.array(argv).optional(),
});
const prefix = z.string().regex(/^[A-Z][A-Z0-9]*$/);
export const ticketKey = z.string().regex(/^[A-Z][A-Z0-9]*-[1-9][0-9]*$/);
export const effort = z.enum([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
]);
export const provider = z.enum(['codex', 'claude']);
const model = z.strictObject({
  model: z.string().regex(/^[a-zA-Z0-9][\w./:-]{0,127}$/),
  effort: effort.optional(),
  provider: provider.optional(),
});
export const modelOverrides = z.strictObject({
  implementation: model.partial().optional(),
  review: model.partial().optional(),
  remediation: model.partial().optional(),
  qa: model.partial().optional(),
});
export const stageNames = ['implementation', 'review', 'remediation', 'qa'] as const;
export type AgentStage = (typeof stageNames)[number];
export function agentProvider(m: Model) {
  return m.provider ?? 'codex';
}
const limits = z.strictObject({
  reviews: z.int().min(1).max(20),
  infraRetries: z.int().min(0).max(10),
  agentTurns: z.int().min(2).max(100),
  minutes: z.int().min(1).max(1440),
  tokens: z.int().positive(),
  uncachedPlusOutput: z.int().positive(),
  outputTokens: z.int().positive(),
  responsesPerAttempt: z.int().positive(),
  commandSeconds: z.int().positive().max(7200),
});
export const provisionalLimits = {
  uncachedPlusOutput: 5_000_000,
  tokens: 300_000_000,
  outputTokens: 500_000,
  responsesPerAttempt: 50,
  reviews: 3,
  minutes: 90,
  infraRetries: 2,
  agentTurns: 25,
  commandSeconds: 900,
};
export function runLimits(flags: string[] = []) {
  const result: Record<string, number> = {};
  for (const flag of flags) {
    const match = /^([A-Za-z]+)=(\d+)$/.exec(flag);
    if (!match) throw Error('Expected --limit NAME=INTEGER');
    const name = match[1] === 'grossTokens' ? 'tokens' : match[1];
    if (Object.hasOwn(result, name)) throw Error('Repeated limit ' + name);
    result[name] = Number(match[2]);
  }
  return limits.partial().parse(result);
}
const limitOverrides = z.preprocess((value) => {
  if (value && typeof value === 'object' && 'grossTokens' in value) {
    if ('tokens' in value) throw Error('Specify only one gross token limit');
    const { grossTokens, ...rest } = value;
    return { ...rest, tokens: grossTokens };
  }
  return value;
}, limits.partial());
export const projectSchema = z.strictObject({
  linear: z.strictObject({
    workspaceId: z.string().min(1),
    teamIds: z.array(z.string().min(1)).min(1),
    prefixes: z.array(prefix).min(1),
    authEnv: envKey,
  }),
  github: z.strictObject({
    repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    account: z.string().min(1),
    tokenEnv: envKey.optional(),
    workflow: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+\.ya?ml$/)
      .optional(),
    reviewer: z
      .string()
      .regex(/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i)
      .optional(),
  }),
  repoPath: path,
  base: z.string().regex(/^[a-zA-Z0-9][\w./-]*$/),
  instructions: z.string(),
  image: dockerImage,
  codex: z.union([
    z.strictObject({ apiKeyEnv: envKey }),
    z.strictObject({ authFile: path }),
  ]).optional(),
  claude: z.strictObject({ apiKeyEnv: envKey }).optional(),
  checkEnv: z.record(envKey, envKey).default({}),
  network: safeName
    .refine(
      (n) => !['host', 'bridge', 'none'].includes(n),
      'use a project-specific network',
    )
    .optional(),
  setup: z.array(argv).default([]),
  teardown: z.array(argv).default([]),
  checks: z.array(z.strictObject({ name: z.string().min(1), argv })).min(1),
  browser: z
    .strictObject({
      paths: z.array(z.string()),
      labels: z.array(z.string()),
      readyUrl: z.string().url().optional(),
      start: z.array(argv),
      flows: z.array(argv),
      isolated: isolatedBrowser.optional(),
    })
    .optional(),
  models: modelOverrides.optional(),
  limits: limitOverrides.optional(),
});
export const configSchema = z
  .strictObject({
    version: z.literal(1),
    aliases: z.record(z.string(), z.string().min(1)),
    models: modelOverrides,
    concurrency: z.int().min(1).max(32).default(2),
    limits: limitOverrides
      .default({})
      .transform((v) => ({ ...provisionalLimits, ...v })),
    projects: z.record(safeName, projectSchema),
  })
  .superRefine(({ projects }, ctx) => {
    const networks = new Set<string>();
    for (const [name, project] of Object.entries(projects)) {
      const network = project.network ?? 'devloop-' + name;
      if (networks.has(network))
        ctx.addIssue({
          code: 'custom',
          path: ['projects', name, 'network'],
          message: 'Each project needs its own bridge network',
        });
      networks.add(network);
    }
  });
export type Config = z.infer<typeof configSchema>;
export type Project = z.infer<typeof projectSchema>;
export type Model = z.infer<typeof model>;
export type StageModels = Record<'implementation' | 'review' | 'qa', Model> & {
  remediation?: Model;
};
export type Limits = z.infer<typeof limits>;
export type Catalog = {
  model: string;
  supportedReasoningEfforts: { reasoningEffort: string }[];
}[];
export function selectProject(config: Config, key: string, explicit?: string) {
  const pre = ticketKey.parse(key).split('-')[0];
  const matches = Object.entries(config.projects).filter(
    ([name, p]) =>
      p.linear.prefixes.includes(pre) && (!explicit || explicit === name),
  );
  if (matches.length !== 1)
    throw Error(
      'Expected one matching project for ' +
        key +
        '; check prefixes or pass --project',
    );
  return matches[0];
}
export function resolveModels(
  cfg: Config,
  p: Project,
  flags: z.infer<typeof modelOverrides>,
): StageModels {
  function select(stage: AgentStage, initial: Model): Model {
    let selected: Partial<Model> = initial;
    for (const layer of [cfg.models[stage], p.models?.[stage], flags[stage]]) {
      if (!layer) continue;
      const next = layer.provider ?? selected.provider ?? 'codex';
      if (next !== (selected.provider ?? 'codex')) selected = { provider: next };
      selected = { ...selected, ...layer };
    }
    const kind = selected.provider ?? 'codex';
    if (kind === 'claude' && selected.effort)
      throw Error('Claude Code effort uses provider defaults. Remove effort for ' + stage);
    if (!selected.model && kind === 'claude')
      throw Error('Set a Claude Code model for ' + stage);
    const name = selected.model ?? 'sol';
    if (kind === 'codex')
      return model.parse({
        provider: kind,
        model: cfg.aliases[name] ?? name,
        effort: selected.effort ?? 'medium',
      });
    return model.parse({ provider: kind, model: name });
  }
  const initial = { model: 'sol', effort: 'medium' } as const;
  const implementation = select('implementation', initial);
  return {
    implementation,
    review: select('review', initial),
    remediation: select('remediation', implementation),
    qa: select('qa', initial),
  };
}
export function validateModels(models: StageModels, catalog: Catalog, qa = false) {
  const stages = qa ? stageNames : stageNames.filter((stage) => stage !== 'qa');
  for (const stage of stages) {
    const m = models[stage];
    if (!m || agentProvider(m) !== 'codex') continue;
    const entry = catalog.find((e) => e.model === m.model);
    if (
      !entry?.supportedReasoningEfforts.some(
        (e) => e.reasoningEffort === (m.effort ?? 'medium'),
      )
    )
      throw Error(
        'Unavailable ' +
          stage +
          ' model/effort ' +
          m.model +
          '/' +
          m.effort +
          '. Available: ' +
          catalog
            .map(
              (e) =>
                e.model +
                ' (' +
                e.supportedReasoningEfforts
                  .map((v) => v.reasoningEffort)
                  .join(',') +
                ')',
            )
            .join('; '),
      );
  }
}
export const example = {
  version: 1,
  aliases: { sol: 'gpt-6.2-sol', astra: 'gpt-6.2-astra' },
  models: {
    implementation: { model: 'sol', effort: 'medium' },
    review: { model: 'sol', effort: 'medium' },
    qa: { model: 'sol', effort: 'medium' },
  },
  limits: { ...provisionalLimits },
  projects: {
    demo: {
      linear: {
        workspaceId: 'example-workspace-id',
        teamIds: ['example-team-id'],
        prefixes: ['DEMO'],
        authEnv: 'DEMO_LINEAR_TOKEN',
      },
      github: { repo: 'example-org/example-app', account: 'example-user' },
      repoPath: '/absolute/path/to/demo',
      base: 'main',
      instructions:
        'Follow repository AGENTS.md and existing conventions. Keep changes scoped to the ticket.',
      image: 'devloop-runner:local',
      codex: { apiKeyEnv: 'DEMO_CODEX_KEY' },
      setup: [],
      teardown: [],
      checks: [{ name: 'Unit tests', argv: ['npm', 'test'] }],
      browser: {
        paths: ['app/javascript/', 'src/components/'],
        labels: ['browser-qa'],
        start: [],
        flows: [],
      },
    },
  },
};
