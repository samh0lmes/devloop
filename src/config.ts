import { executionOptions } from './execution.ts';
import { z } from 'zod';
import { isAbsolute, join } from 'node:path';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';

export const safeName = z.string().regex(/^[a-z][a-z0-9_-]{0,60}$/);
const envKey = z.string().regex(/^[A-Z_][A-Z0-9_]*$/);
const path = z.string().refine(isAbsolute, 'expected absolute path');
const argv = z.array(z.string()).min(1);
const dockerImage = z.string().regex(/^[\w][\w./:@-]*$/);
const checkoutPath = z.string().regex(/^[\w.-]+(?:\/[\w.-]+)*$/)
  .refine((value) => value.split('/').every((part) => !['.', '..', '.git'].includes(part)));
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
  setupCache: z.strictObject({
    directories: z.array(checkoutPath).min(1).max(8),
    inputs: z.array(checkoutPath).min(1).max(20),
  }).optional(),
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
// Repository-relative paths come from the base revision. Absolute and ~/ paths are read
// from disk by Devloop, so they can hold private notes the agents cannot read themselves.
const guidance = z.strictObject({
  instructions: z.string().max(20000).optional(),
  files: z.array(z.string().min(1).max(300).refine(
    (path) => !path.split('/').includes('..'),
    'paths cannot contain ..',
  )).max(20).optional(),
  // File names (for example AGENTS.md) read from the base revision in every directory that
  // contains a changed file, so a change gets the rules of the code it touches and no others.
  scoped: z.array(z.string().regex(/^[\w.-]+$/).max(100)).max(10).optional(),
});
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
  // Consecutive automatic fixes for failing deterministic checks before asking the developer.
  checkFixes: z.int().min(1).max(10),
  // Remediation attempts on one blocking finding before asking the developer.
  findingAttempts: z.int().min(1).max(5),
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
  checkFixes: 3,
  findingAttempts: 2,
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
    workspaceId: z.string().min(1).optional(), // Legacy config
    workspace: z.string().regex(/^[a-zA-Z0-9_-]+$/).optional(),
    teamIds: z.array(z.string().min(1)).optional(),
    prefixes: z.array(prefix).default([]),
    mcp: safeName.default('linear'),
    authEnv: envKey.optional(), // Legacy config

  }).default({ prefixes: [], mcp: 'linear' }),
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
  execution: executionOptions.optional(),
  checks: z.array(z.strictObject({
    kind: z.enum(['test', 'validation', 'optional']).optional(),
    extended: z.boolean().optional(),
    name: z.string().min(1),
    argv,
    // Host checks use the worktree. A remote adapter must independently identify its deployment.
    host: z.boolean().optional(),
    remoteRevision: argv.optional(),
    hostEnv: z.record(envKey, envKey).optional(),
    // Set false for a check that should only run after review (for example a slow suite).
    beforeReview: z.boolean().optional(),
    extensions: z.array(z.string().regex(/^\.\w+$/)).optional(),
    paths: z.array(z.string().min(1)).min(1).optional(),
    // Wait for a CI check-run on the head commit (for example a preview deploy) first.
    waitForCheckRun: z.strictObject({ name: z.string().min(1), timeoutSeconds: z.int().min(30).max(3600).default(900) }).optional(),
  })).min(1),
  browser: z
    .strictObject({
      paths: z.array(z.string()),
      labels: z.array(z.string()),
      readyUrl: z.string().url().optional(),
      start: z.array(argv),
      flows: z.array(argv),
      isolated: isolatedBrowser.optional(),
      // Drive a deployed environment (for example a PR preview) with an agent instead of
      // starting the app locally. Use `start: []` and `flows: []` with this.
      external: z.strictObject({
        url: z.string().regex(/^(?:https:\/\/|http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$))[^\s]*$/, 'use an https URL (http only for localhost); {pr}, {branch}, {head} and {ticket} are substituted'),
        ready: z.strictObject({
          checkRun: z.string().min(1).optional(),
          path: z.string().regex(/^\/[^\s]*$/).default('/'),
          timeoutSeconds: z.int().min(30).max(3600).default(900),
        }).default({ path: '/', timeoutSeconds: 900 }),
        prepare: z.array(argv).default([]),
        remoteRevision: argv.optional(),
        hostEnv: z.record(envKey, envKey).optional(),
        // Names of environment variables holding a throwaway test account. Devloop signs in
        // itself with `form` and gives the agent only the resulting browser session, never the password.
        login: z.strictObject({
          email: envKey,
          syntheticAccount: z.literal(true),
          password: envKey,
          form: z.strictObject({
            path: z.string().regex(/^\/[^\s]*$/),
            emailSelector: z.string().min(1),
            passwordSelector: z.string().min(1),
            submitSelector: z.string().min(1),
            // Sign-in succeeded once the path no longer matches this expression.
            signInPath: z.string().min(1).default('sign_in'),
          }),
          // Used when the named variable is unset, for shared lower-environment test accounts.
          defaults: z.strictObject({ email: z.string().min(1).optional(), password: z.string().min(1).optional() }).optional(),
        }).optional(),
      }).optional(),
      screenshotPublisher: z.strictObject({
        argv: argv.refine(([executable]) => isAbsolute(executable), 'use an absolute publisher executable'),
        origin: z.string().refine((value) => {
          try { const url = new URL(value); return url.protocol === 'https:' && url.origin === value; }
          catch { return false; }
        }, 'use an HTTPS origin without a path'),
      }).optional(),
    })
    .optional(),
  acknowledgeCodexReads: z.boolean().optional(),
  manualQA: z.boolean().optional(),
  // 'template' writes ### Description, ### Reason/Reference and ### Testing headings.
  prFormat: z.enum(['devloop', 'template']).optional(),
  // Poll the PR until it merges; fix, reply to and resolve new review threads.
  autoReviews: z.boolean().optional(),
  review: guidance.optional(),
  implementation: guidance.optional(),
  reviewSignature: z.string().max(200).optional(),
  // Commit identity and GPG signing for Devloop's commits; omit to keep the unsigned Devloop identity.
  commitSigning: z.strictObject({
    name: z.string().min(1),
    email: z.string().min(1),
    signingKey: z.string().min(1),
  }).optional(),
  development: z.strictObject({
    port: z.int().min(1024).max(65535),
    readyPath: z.string().regex(/^\/(?!\/)[^?#]*$/).default('/'),
    services: isolatedBrowser.shape.services.optional(),
    env: z.record(envKey, envKey).optional(),
    prepare: z.array(argv).optional(),
    start: argv,
  }).optional(),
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
      const names = project.checks.map(check => check.name);
      if (new Set(names).size !== names.length || names.some(name => ['Browser QA', 'Independent browser QA', 'Browser evidence assessment'].includes(name)))
        ctx.addIssue({code: 'custom', path: ['projects', name, 'checks'], message: 'Use unique check names distinct from browser results.'});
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
      (pre === 'TASK' || p.linear.prefixes.includes(pre) || (!!explicit && !p.linear.prefixes.length)) && (!explicit || explicit === name),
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
  function select(stage: AgentStage, initial: Partial<Model>): Model {
    let selected: Partial<Model> = initial;
    for (const layer of [cfg.models[stage], p.models?.[stage], flags[stage]]) {
      if (!layer) continue;
      const next = layer.provider ?? selected.provider ?? 'codex';
      if (next !== (selected.provider ?? 'codex')) selected = { provider: next };
      selected = { ...selected, ...layer };
    }
    const kind = selected.provider ?? 'codex';
    if (kind === 'claude' && selected.effort && !['low', 'medium', 'high', 'xhigh', 'max'].includes(selected.effort))
      throw Error('Unsupported Claude Code effort for ' + stage);
    const name = selected.model ?? 'default';
    if (kind === 'codex')
      return model.parse({
        provider: kind,
        model: cfg.aliases[name] ?? name,
        ...(selected.effort && { effort: selected.effort }),
      });
    return model.parse({ provider: kind, model: name, ...(selected.effort && { effort: selected.effort }) });
  }
  const initial = { model: 'default' } as const;
  const implementation = select('implementation', initial);
  return {
    implementation,
    review: select('review', { provider: agentProvider(implementation) }),
    remediation: select('remediation', implementation),
    qa: select('qa', { provider: agentProvider(implementation) }),
  };
}
export function checkProviderAccess(project: Project, models: StageModels) {
  if (!project.acknowledgeCodexReads && Object.entries(models).some(([stage, m]) => (stage !== 'qa' || project.browser) && agentProvider(m) === 'codex'))
    throw Error('Codex can run sandboxed commands and read files outside the worktree. To accept this risk set acknowledgeCodexReads: true on this project, or select Claude for all stages.');
}
export function validateModels(models: StageModels, catalog: Catalog, qa = false) {
  const stages = qa ? stageNames : stageNames.filter((stage) => stage !== 'qa');
  for (const stage of stages) {
    const m = models[stage];
    if (!m || agentProvider(m) !== 'codex' || m.model === 'default') continue;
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
  models: { implementation: { provider: 'codex' } } as z.infer<typeof modelOverrides>,
  limits: { ...provisionalLimits },
  projects: {
    demo: {
      linear: {
        workspace: 'example-workspace',
        prefixes: ['DEMO'],
        mcp: 'linear',
      },
      github: { repo: 'example-org/example-app', account: 'example-user' },
      repoPath: '/absolute/path/to/demo',
      base: 'main',
      instructions:
        'Follow repository AGENTS.md and existing conventions. Keep changes scoped to the ticket.',
      image: 'devloop-runner:local',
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

type Login = { email: string; password: string; defaults?: { email?: string; password?: string } };

/** Default login values come from the current private config, never from a run's saved project snapshot. */
export function liveLoginDefaults(project: string): { email?: string; password?: string } | undefined {
  try {
    const file = join(process.env.DEVLOOP_HOME ?? join(homedir(), '.devloop'), 'config.json');
    return JSON.parse(readFileSync(file, 'utf8')).projects?.[project]?.browser?.external?.login?.defaults;
  } catch {
    return undefined;
  }
}

/** Runs started before `login.form` existed have no form in their saved snapshot, so fall back to the current config. */
export function liveLoginForm(project: string) {
  try {
    const file = join(process.env.DEVLOOP_HOME ?? join(homedir(), '.devloop'), 'config.json');
    const form = JSON.parse(readFileSync(file, 'utf8')).projects?.[project]?.browser?.external?.login?.form;
    return form ? { signInPath: 'sign_in', ...form } : undefined;
  } catch {
    return undefined;
  }
}

export function loginCredential(login: Login, field: 'email' | 'password', project: string) {
  return process.env[login[field]] || liveLoginDefaults(project)?.[field];
}

export function missingLoginMessage(login: Login, field: 'email' | 'password', project: string) {
  return 'No ' + field + ' for the browser test account. Set ' + login[field] + ' in the shell that starts Devloop, or set browser.external.login.defaults.' + field + ' on project ' + project + ' in config.json.';
}
