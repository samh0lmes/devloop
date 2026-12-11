import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { emit, resultContract, type WorkerRole } from './contract.ts';

const usage = z.object({
  input_tokens: z.int().nonnegative(),
  cache_creation_input_tokens: z.int().nonnegative().nullish(),
  cache_read_input_tokens: z.int().nonnegative().nullish(),
  output_tokens: z.int().nonnegative(),
});
const response = z.object({ id: z.string().min(1), model: z.string().min(1), usage });

async function run() {
  if (!process.env.ANTHROPIC_API_KEY)
    throw Error('Claude Code requires the configured Anthropic API key');
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  const { prompt, role, model, threadId, maxTurns } = JSON.parse(raw) as {
    prompt: string;
    role: WorkerRole;
    model: { model: string };
    threadId?: string;
    maxTurns?: number;
  };
  const contract = resultContract(role);
  const tools = role === 'implementation'
    ? 'Read,Glob,Grep,Edit,Write'
    : role === 'review' ? 'Read,Glob,Grep' : '';
  const child = spawn('claude', [
    '--bare', '--print', '--verbose', '--output-format', 'stream-json',
    '--model', model.model,
    ...(maxTurns === undefined ? [] : ['--max-turns', String(maxTurns)]),
    '--permission-mode', 'dontAsk', '--tools', tools,
    ...(tools ? ['--allowedTools', tools] : []),
    '--disallowedTools', 'Read(//proc/**),Read(//devloop-claude/**),Read(//sys/**),Read(//dev/**)',
    '--strict-mcp-config', '--setting-sources', '',
    '--json-schema', JSON.stringify(z.toJSONSchema(contract)),
    ...(threadId ? ['--resume', threadId] : []),
  ], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      DISABLE_AUTOUPDATER: '1',
    },
  });
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  // Observe spawn errors while the stream is being read.
  void exit.catch(() => {});
  child.stdin.on('error', () => {});
  child.stdin.end(prompt);
  let result: unknown;
  let problem: string | undefined;
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (!line) continue;
      const event = JSON.parse(line);
      if (event.type === 'system' && event.subtype === 'init') {
        if (threadId && event.session_id !== threadId)
          throw Error('Claude Code did not resume the requested session');
        if (typeof event.session_id === 'string') emit({ session: event.session_id });
      }
      if (event.type === 'assistant' && event.message?.id) {
        const message = response.safeParse(event.message);
        if (message.success) {
          const u = message.data.usage;
          emit({
            response: message.data.id,
            billedModel: message.data.model,
            usage: {
              input_tokens: u.input_tokens + (u.cache_read_input_tokens ?? 0) +
                (u.cache_creation_input_tokens ?? 0),
              cached_input_tokens: u.cache_read_input_tokens ?? 0,
              output_tokens: u.output_tokens,
            },
          });
        }
      }
      if (event.type === 'result') {
        if (event.is_error || event.subtype !== 'success') {
          const details = JSON.stringify([event.errors, event.result, event.subtype]);
          problem = /api.?key|authentic|unauthorized|credit balance|model.*(access|not found)/i.test(details)
            ? 'Claude Code rejected the configured credentials, model or quota'
            : event.subtype === 'error_max_turns'
              ? 'Claude Code reached its invocation turn limit'
              : 'Claude Code did not complete structured output';
        } else {
          result = contract.parse(event.structured_output);
        }
      }
    }
    if (await exit || problem || result === undefined)
      throw Error(problem ?? 'Claude Code did not return a structured result');
    emit({ result });
  } finally {
    child.kill('SIGTERM');
  }
}

run().catch((error) => {
  const message = (error as Error).message;
  emit({ infrastructure: /ENOENT/.test(message) ? 'Claude Code is missing from the runner image' :
    message.startsWith('Claude Code') ? message : 'Claude Code returned invalid output' });
  process.exitCode = 1;
});
