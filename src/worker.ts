import { Codex } from '@openai/codex-sdk';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { resultContract, emit, type WorkerRole } from './contract.ts';
import type { Model, Catalog } from './config.ts';

async function catalog() {
  const child = spawn('codex', ['app-server', '--listen', 'stdio://'], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  let id = 0;
  async function request(method: string, params: object) {
    child.stdin.write(JSON.stringify({ id: ++id, method, params }) + '\n');
    for (;;) {
      const line = await lines.next();
      if (line.done) throw Error('Codex closed during ' + method);
      const msg = JSON.parse(line.value);
      if (msg.id !== id) continue;
      if (msg.error) throw Error(msg.error.message);
      return msg.result;
    }
  }
  try {
    await request('initialize', {
      clientInfo: { name: 'devloop', version: '0.1.0' },
      capabilities: {},
    });
    child.stdin.write('{"method":"initialized"}\n');
    if (process.env.CODEX_API_KEY) {
      await request('account/login/start', {
        type: 'apiKey',
        apiKey: process.env.CODEX_API_KEY,
      });
    }
    const auth = await request('account/read', { refreshToken: false });
    if (!auth.account)
      throw Error('No active Codex account in this project profile');
    const data: Catalog = [];
    let cursor: string | null = null;
    do {
      const page = await request('model/list', { cursor, limit: 100 });
      data.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
    emit({ catalog: data });
  } finally {
    child.kill();
  }
}
// Reproduce suspected runtime faults independently of repository command output.
function checkToolEnvironment(role: string, executable: string) {
  const implementation = role === 'implementation';
  const cmd = implementation
    ? 'for d in "$PWD" /tmp; do f=$(/usr/bin/mktemp "$d/.devloop-probe.XXXXXXXX") || exit 1; /bin/rm "$f" || exit 1; done'
    : 'test -r .git';
  const probe = spawnSync(
    executable,
    [
      'sandbox',
      '-c',
      'sandbox_mode=' + (implementation ? 'workspace-write' : 'read-only'),
      '--',
      '/bin/sh',
      '-ec',
      cmd,
    ],
    { encoding: 'utf8', timeout: 8000, maxBuffer: 65536 },
  );
  if (probe.status !== 0) {
    const detail =
      probe.error?.message ||
      probe.stderr.trim().slice(-500) ||
      'shell probe failed';
    emit({
      infrastructure:
        'Codex runner failed its independent shell check: ' + detail,
    });
    throw Error('Codex execution sandbox unavailable');
  }
}
async function main() {
  if (process.argv[2] === 'catalog') return catalog();
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  const { prompt, model, role, threadId } = JSON.parse(raw) as {
    prompt: string;
    model: Model;
    role: WorkerRole;
    threadId?: string;
  };
  const executable = fileURLToPath(
    new URL('../node_modules/.bin/codex', import.meta.url),
  );
  const client = new Codex({
    codexPathOverride: executable,
    apiKey: process.env.CODEX_API_KEY,
    config: {
      shell_environment_policy: { inherit: 'none' },
      features: { multi_agent: false },
      cli_auth_credentials_store: 'file',
    },
  });
  const options = {
    model: model.model,
    modelReasoningEffort: model.effort ?? 'medium' as const,
    workingDirectory: process.cwd(),
    sandboxMode:
      role === 'implementation' ? ('workspace-write' as const) : ('read-only' as const),
    approvalPolicy: 'never' as const,
    webSearchMode: 'disabled' as const,
    networkAccessEnabled: false,
  };
  const thread = threadId
    ? client.resumeThread(threadId, options)
    : client.startThread(options);
  const contract = resultContract(role);
  const stream = await thread.runStreamed(prompt, {
    outputSchema: z.toJSONSchema(contract),
  });
  let answer = '',
    completed = false;
  for await (const event of stream.events) {
    if (event.type === 'item.completed') {
      const item = event.item;
      const message =
        item.type === 'command_execution' &&
        (item.status === 'failed' ||
          (item.exit_code != null && item.exit_code !== 0))
          ? item.aggregated_output
          : item.type === 'error'
            ? item.message
            : '';
      if (
        (item.type === 'file_change' && item.status === 'failed') ||
        /bwrap:|sandbox helper failed|container init|failed to create shim|unable to start|failed to spawn|read.only file system|permission denied|no space left on device/i.test(
          message,
        )
      )
        checkToolEnvironment(role, executable);
    }
    if (event.type === 'thread.started') emit({ session: event.thread_id });
    if (event.type === 'item.completed' && event.item.type === 'agent_message')
      answer = event.item.text;
    if (event.type === 'turn.failed' || event.type === 'error') {
      const message =
        event.type === 'error' ? event.message : event.error.message;
      if (
        /bwrap:|sandbox helper failed|failed to spawn|failed to create shim/i.test(
          message,
        )
      )
        checkToolEnvironment(role, executable);
      if (
        /invalid.api.key|authentication failed|unauthorized|model.+does not exist|insufficient.quota/i.test(
          message,
        )
      )
        emit({
          infrastructure:
            'Codex provider rejected the configured credentials, model or quota',
        });
      throw Error(message);
    }
    if (event.type === 'turn.completed') {
      emit({ usage: event.usage });
      completed = true;
    }
  }
  if (!completed) throw Error('Turn ended without completion');
  emit({ result: contract.parse(JSON.parse(answer)) });
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
