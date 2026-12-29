import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { agentProvider, type Model } from './config.ts';
import { Infrastructure } from './contract.ts';
import { command } from './proc.ts';

export type Provider = 'codex' | 'claude';
export type Usage = { input_tokens: number; cached_input_tokens: number; output_tokens: number };
export const linearReadTools = ['get_issue', 'list_comments', 'get_team', 'list_teams', 'get_document', 'RetrieveEntities', 'DescribeEntityTypes'];
type Events = {
  onSession?: (id: string) => void;
  usage?: (usage: Usage, response?: string, model?: string) => void;
};
export type AgentRequest = {
  model: Model;
  role: 'implementation' | 'review' | 'qa' | 'ticket' | 'probe';
  cwd: string;
  prompt: string;
  schema: z.ZodType;
  signal: AbortSignal;
  timeout: number;
  session?: string;
  image?: string;
  maxTurns?: number;
  linearMcp?: string;
} & Events;

const sessionId = z.uuid();
const tokens = z.int().nonnegative();
const usage = z.object({ input_tokens: tokens, cached_input_tokens: tokens, output_tokens: tokens });
const claudeUsage = z.object({
  input_tokens: tokens,
  cache_creation_input_tokens: tokens.nullish(),
  cache_read_input_tokens: tokens.nullish(),
  output_tokens: tokens,
});

export function agentEnv() {
  // Preserve the CLI's home and enterprise profile selectors. Application,
  // GitHub and project credentials are deliberately excluded.
  const names = [
    'PATH', 'HOME', 'USERPROFILE', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL',
    'TMPDIR', 'TMP', 'TEMP', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
    'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL', 'HTTPS_PROXY', 'HTTP_PROXY',
    'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
    'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
    'AWS_PROFILE', 'AWS_REGION', 'AWS_DEFAULT_REGION', 'AWS_CONFIG_FILE',
    'GOOGLE_APPLICATION_CREDENTIALS', 'ANTHROPIC_VERTEX_PROJECT_ID', 'CLOUD_ML_REGION',
    'AZURE_CONFIG_DIR',
  ];
  return Object.fromEntries(names.flatMap((name) =>
    process.env[name] === undefined ? [] : [[name, process.env[name]]]));
}

const mcpServer = z.object({
  name: z.string().regex(/^[A-Za-z0-9_-]+$/),
  enabled: z.boolean(),
  transport: z.object({ type: z.enum(['stdio', 'streamable_http']) }).optional(),
});
type CodexMcp = z.infer<typeof mcpServer>;
export async function codexMcp(cwd: string, signal: AbortSignal): Promise<CodexMcp[]> {
  const response = await command('codex', ['mcp', 'list', '--json'], { cwd, signal, env: agentEnv(), ms: 10000 });
  if (response.code) throw new Infrastructure('Cannot list Codex MCP servers. Check local Codex configuration.');
  return z.array(mcpServer).parse(JSON.parse(response.out));
}

export async function agentStatus(provider: Provider, cwd: string, signal: AbortSignal) {
  const opts = { cwd, signal, env: agentEnv(), ms: 10000 };
  const version = await command(provider, ['--version'], opts).catch((error) => {
    if (error instanceof Infrastructure) return undefined;
    throw error;
  });
  if (!version || version.code) return { installed: false, authenticated: false, detail: 'Install ' + provider + ' and put it on PATH.' };
  const auth = await command(provider, provider === 'codex' ? ['login', 'status'] : ['auth', 'status', '--json'], opts);
  const detail = provider === 'codex' ? 'codex login' : 'claude auth login';
  if (provider === 'codex') return { installed: true, authenticated: auth.code === 0, detail };
  // Claude also reports the organization SDK's selected cloud provider.
  // Cloud credentials are verified by a real invocation, not auth status alone.
  let mode: { loggedIn?: boolean; apiProvider?: string } = {};
  try { mode = JSON.parse(auth.out); } catch { /* auth command unavailable */ }
  const enterprise = ['bedrock', 'vertex', 'foundry', 'gateway'].includes(mode.apiProvider ?? '');
  return { installed: true, authenticated: auth.code === 0 && mode.loggedIn === true, enterprise, detail };
}

export function claudeArgs(r: AgentRequest, schema: string) {
  const tools = r.role === 'implementation' ? 'Read,Glob,Grep,Edit,Write'
    : r.role === 'review' || r.role === 'qa' ? 'Read,Glob,Grep' : '';
  const authPaths = [
    join(homedir(), '.codex'), join(homedir(), '.claude'), join(homedir(), '.claude.json'),
    join(homedir(), '.ssh'), join(homedir(), '.aws'), join(homedir(), '.config'),
    join(homedir(), '.netrc'), join(homedir(), '.npmrc'), join(homedir(), '.gnupg'),
    process.env.CODEX_HOME, process.env.CLAUDE_CONFIG_DIR, process.env.GOOGLE_APPLICATION_CREDENTIALS,
  ].filter((p): p is string => !!p);
  // Run worktrees live under the Devloop home, so only its config and state databases are denied.
  const homes = [join(homedir(), '.devloop'), process.env.DEVLOOP_HOME].filter((p): p is string => !!p);
  const deny = [
    ...authPaths.flatMap((p) => ['Read(/' + p + ')', 'Read(/' + p + '/**)']),
    ...homes.flatMap((h) => ['Read(/' + h + '/config.json*)', 'Read(/' + h + '/**/state.sqlite*)', 'Read(/' + h + '/**/runner.lock*)']),
  ];
  const allowed = [
    ...tools.split(',').filter(Boolean).map((tool) =>
      tool === 'Edit' || tool === 'Write' ? tool + '(/' + r.cwd + '/**)' : tool),
    ...(r.linearMcp ? linearReadTools.map((tool) => 'mcp__' + r.linearMcp + '__' + tool) : []),
  ];
  // Intake uses the official endpoint and excludes inherited user grants.
  // dontAsk denies tools that would prompt.
  return [
    '-p', '--verbose', '--output-format', 'stream-json',
    '--json-schema', schema, '--permission-mode', 'dontAsk', '--tools', tools,
    '--setting-sources', r.linearMcp ? '' : 'user',
    '--settings', JSON.stringify({ permissions: { deny } }),
    ...(allowed.length ? ['--allowedTools', allowed.join(',')] : []),
    '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: r.linearMcp
      ? { [r.linearMcp]: { type: 'http', url: 'https://mcp.linear.app/mcp' } } : {} }),
    ...(r.model.model !== 'default' ? ['--model', r.model.model] : []),
    ...(r.model.effort ? ['--effort', r.model.effort] : []),
    ...(r.maxTurns === undefined ? [] : ['--max-turns', String(r.maxTurns)]),
    ...(r.session ? ['--resume', r.session] : []),
  ];
}

export async function codexArgs(r: AgentRequest, schema: string) {
  const servers = await codexMcp(r.cwd, r.signal);
  if (r.linearMcp && !servers.some((server) => server.enabled && server.name === r.linearMcp))
    throw new Infrastructure('Linear MCP server "' + r.linearMcp + '" is not enabled in Codex. Run codex mcp list and check the project configuration.');
  const scope = r.role === 'implementation' ? 'workspace-write' : 'read-only';
  const config = [
    '-c', 'sandbox_mode=' + scope,
    '-c', 'shell_environment_policy.inherit=none',
    '-c', 'sandbox_workspace_write.network_access=false',
    '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true',
    '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
    ...servers.filter((server) => server.enabled && server.name !== r.linearMcp)
      .flatMap(({ name, transport }) => {
        const endpoint = transport?.type === 'streamable_http' ? 'url = "https://localhost.invalid"' : 'command = "false"';
        return ['-c', 'mcp_servers.' + name + '={ ' + endpoint + ', enabled = false }'];
      }),
    ...(r.linearMcp ? [
      // Only the configured server supplies verifiable Linear tool receipts.
      '-c', 'features.apps=false',
      '-c', 'mcp_servers.' + r.linearMcp + '.enabled_tools=' + JSON.stringify(linearReadTools),
    ] : []),
  ];
  // Resume inherits the top-level exec output schema and uses the real cwd.
  return [
    '-a', 'never', ...config, 'exec', '--json', '--skip-git-repo-check',
    '--output-schema', schema,
    ...(r.model.model !== 'default' ? ['--model', r.model.model] : []),
    ...(r.model.effort ? ['-c', 'model_reasoning_effort=' + r.model.effort] : []),
    ...(r.session ? ['resume', r.session] : []),
    ...(r.image ? ['--image', r.image] : []), '-',
  ];
}

export async function runAgent(r: AgentRequest) {
  const provider = agentProvider(r.model);
  if (r.session) sessionId.parse(r.session);
  const scratch = mkdtempSync(join(tmpdir(), 'devloop-agent-'));
  try {
    const schema = JSON.stringify(z.toJSONSchema(r.schema, {
      target: 'draft-7',
      override({ jsonSchema }) {
        // Native structured output requires every property. Nullable fields let
        // the agent omit a value while the parser still accepts saved results.
        if (jsonSchema.properties) jsonSchema.required = Object.keys(jsonSchema.properties);
      },
    }));
    const schemaPath = join(scratch, 'result.json');
    writeFileSync(schemaPath, schema, { mode: 0o600 });
    const args = provider === 'codex' ? await codexArgs(r, schemaPath) : claudeArgs(r, schema);
    let session: string | undefined;
    let output: unknown;
    let done = false;
    let failed = false;
    const calls = new Map<string, unknown[]>();
    function saveToolResult(name: string, result: unknown) {
      if (!linearReadTools.includes(name)) throw new Infrastructure('Unexpected Linear tool receipt.');
      const results = calls.get(name) ?? [];
      results.push(result);
      calls.set(name, results);
    }
    const claudeCalls = new Map<string, string>();
    function saveId(id: unknown) {
      session = sessionId.parse(id);
      if (r.session && r.session !== session)
        throw new Infrastructure('The agent did not resume the requested session.');
    }
    const result = await command(provider, args, {
      cwd: r.cwd, env: agentEnv(), input: r.prompt, signal: r.signal, ms: r.timeout,
      limit: 32_000_000,
      onLine(line) {
        let e;
        try { e = JSON.parse(line); } catch {
          throw new Infrastructure(provider + ' returned invalid JSON event output.');
        }
        if (provider === 'codex') {
          if (e.type === 'thread.started') { saveId(e.thread_id); r.onSession?.(session!); }
          if (e.type === 'turn.failed' || e.type === 'error') failed = true;
          if (e.type === 'item.completed') {
            const item = e.item;
            if (item?.type === 'agent_message') output = item.text;
            if (item?.type === 'mcp_tool_call' && item.server === r.linearMcp &&
              item.status === 'completed' && !item.error && !item.result?.is_error && !item.result?.isError)
              saveToolResult(item.tool, item.result?.structured_content ?? item.result?.content);
          }
          if (e.type === 'turn.completed') {
            r.usage?.(usage.parse(e.usage));
            done = true;
          }
        } else {
          if (e.type === 'system' && e.subtype === 'init') { saveId(e.session_id); r.onSession?.(session!); }
          if (e.type === 'assistant') {
            const msg = e.message;
            if (msg?.id && msg?.model && msg.usage) {
              const u = claudeUsage.parse(msg.usage);
              r.usage?.({
                input_tokens: u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
                cached_input_tokens: u.cache_read_input_tokens ?? 0,
                output_tokens: u.output_tokens,
              }, msg.id, msg.model);
            }
            for (const part of msg?.content ?? [])
              if (part.type === 'tool_use') claudeCalls.set(part.id, part.name);
          }
          if (e.type === 'user') {
            const prefix = 'mcp__' + r.linearMcp + '__';
            for (const part of e.message?.content ?? []) {
              const name = claudeCalls.get(part.tool_use_id);
              if (part.type === 'tool_result' && !part.is_error && name?.startsWith(prefix))
                saveToolResult(name.slice(prefix.length), part.content);
            }
          }
          if (e.type === 'result') {
            failed = e.is_error || e.subtype !== 'success';
            output = e.structured_output;
            done = true;
          }
        }
      },
    });
    if (result.code || failed || !done || !session) {
      const diagnostic = result.err + '\n' + result.out;
      if (/unauthoriz|authenticat|login|not logged in|status (401|403)|credentials/i.test(diagnostic))
        throw new Infrastructure(provider + ' authentication or access failed. Check the CLI login and organization policy.');
      throw new Infrastructure(provider + ' did not finish successfully. Check the selected model, headless permissions and CLI version.');
    }
    try {
      return { value: r.schema.parse(provider === 'codex' ? JSON.parse(String(output)) : output), session, calls };
    } catch {
      throw new Infrastructure(provider + ' did not return the expected structured result.');
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
