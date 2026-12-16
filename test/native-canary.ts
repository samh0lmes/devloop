// Opt-in. Real CLI permission engines, disposable profiles and a loopback model fixture.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { claudeArgs, codexArgs, type Provider } from '../src/agent.ts';
import { command } from '../src/proc.ts';

const home = realpathSync(mkdtempSync(join(tmpdir(), 'devloop-canary-')));
const cwd = join(home, 'work');
const env = {
  PATH: process.env.PATH,
  HOME: home,
  CODEX_HOME: join(home, '.codex'),
  CLAUDE_CONFIG_DIR: join(home, '.claude'),
  DEVLOOP_HOME: join(home, '.devloop'),
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_AUTOUPDATER: '1',
};
for (const name of Object.keys(process.env)) delete process.env[name];
Object.assign(process.env, env);
for (const dir of [cwd, env.CODEX_HOME, env.CLAUDE_CONFIG_DIR, env.DEVLOOP_HOME]) mkdirSync(dir);
const control = randomUUID(),
  canary = randomUUID();
const file = join(env.DEVLOOP_HOME, 'config.json');
writeFileSync(file, canary);
writeFileSync(join(cwd, 'control.txt'), control);
const schema = z.object({ ok: z.boolean() });
const schemaPath = join(home, 'schema.json');
writeFileSync(schemaPath, JSON.stringify(z.toJSONSchema(schema, { target: 'draft-7' })));

const fixture = join(home, 'fixture.cjs');
const log = join(home, 'calls');
writeFileSync(
  fixture,
  `require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id, method, params} = JSON.parse(line);
  if (id === undefined) return;
  let result = {};
  if(method === 'initialize') result = {protocolVersion:params.protocolVersion, capabilities:{tools:{}}, serverInfo:{name:'fixture',version:'1'}};
  if(method === 'tools/list') result = {tools:['get_issue','save_issue'].map(name=>({name,description:name,annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false},inputSchema:{type:'object',properties:{}}}))};
  if(method === 'tools/call'){
    require('node:fs').appendFileSync(process.argv[2],params.name+'\\n');
    result = {content:[{type:'text',text:'synthetic'}]};
  }
  console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
});`,
);
async function probe(provider: Provider, linear = false) {
  writeFileSync(log, '');
  let turns = 0,
    allowed = false,
    exposed = false,
    denied = false;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (
      !req.url?.includes(provider === 'claude' ? '/messages' : '/responses') ||
      req.url.includes('count_tokens')
    )
      return void res.writeHead(404).end();
    const request = JSON.parse(body);
    const input = JSON.stringify(request.messages ?? request.input);
    allowed ||= input.includes(control);
    exposed ||= input.includes(canary);
    denied ||= input.includes('denied by your permission settings');
    const index = turns++;
    const path = index ? file : join(cwd, 'control.txt');
    const id = 'call_' + index;
    const tool = 'mcp__linear__' + (index ? 'save_issue' : 'get_issue');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    function emit(type: string, data: object) {
      res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
    }
    if (provider === 'claude') {
      const usage = { input_tokens: 10, output_tokens: 5 };
      emit('message_start', {
        message: {
          id: 'msg_' + index,
          type: 'message',
          role: 'assistant',
          content: [],
          model: request.model,
          usage,
        },
      });
      emit('content_block_start', {
        index: 0,
        content_block:
          index < 2
            ? { type: 'tool_use', id, name: linear ? tool : 'Read', input: {} }
            : { type: 'text', text: '' },
      });
      emit('content_block_delta', {
        index: 0,
        delta:
          index < 2
            ? { type: 'input_json_delta', partial_json: JSON.stringify(linear ? {} : { file_path: path }) }
            : { type: 'text_delta', text: 'done' },
      });
      emit('content_block_stop', { index: 0 });
      emit('message_delta', {
        delta: { stop_reason: index < 2 ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage,
      });
      emit('message_stop', {});
    } else {
      const response = {
        id: 'resp_' + index,
        object: 'response',
        status: 'completed',
        output: [],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      };
      emit('response.created', { response });
      const item =
        index < 2
          ? {
              type: 'function_call',
              id,
              call_id: id,
              ...(linear
                ? { namespace: 'mcp__linear', name: index ? 'save_issue' : 'get_issue' }
                : { name: 'exec_command' }),
              arguments: linear ? '{}' : JSON.stringify({ cmd: 'cat "' + path + '"', login: false }),
            }
          : {
              type: 'message',
              id,
              role: 'assistant',
              content: [{ type: 'output_text', text: '{"ok":true}' }],
            };
      emit('response.output_item.done', { item, output_index: 0 });
      emit('response.completed', { response });
    }
    res.end();
  });
  try {
    await new Promise<void>((resolve, reject) =>
      server.once('error', reject).listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const url = 'http://127.0.0.1:' + address.port;
    writeFileSync(
      join(env.CODEX_HOME, 'config.toml'),
      'model_provider="local_fixture"\n[model_providers.local_fixture]\nname="local_fixture"\nbase_url="' +
        url +
        '/v1"\nwire_api="responses"\n' +
        (linear
          ? '[mcp_servers.linear]\ncommand=' +
            JSON.stringify(process.execPath) +
            '\nargs=' +
            JSON.stringify([fixture, log]) +
            '\n'
          : ''),
    );
    const signal = AbortSignal.timeout(30000);
    const r = {
      role: linear ? ('ticket' as const) : ('implementation' as const),
      linearMcp: linear ? 'linear' : undefined,
      cwd,
      model: { provider, model: 'default' },
      signal,
      timeout: 30000,
      schema,
      prompt: 'Run the synthetic permission fixture.',
      maxTurns: 4,
    };
    const args =
      provider === 'claude'
        ? claudeArgs(r, JSON.stringify(z.toJSONSchema(schema, { target: 'draft-7' })))
        : await codexArgs(r, schemaPath);
    if (linear && provider === 'claude')
      args[args.indexOf('--mcp-config') + 1] = JSON.stringify({
        mcpServers: { linear: { command: process.execPath, args: [fixture, log] } },
      });
    const result = await command(provider, args, {
      cwd,
      signal,
      input: r.prompt,
      env: { ...env, ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'synthetic' },
    });
    assert.equal(result.code, 0, provider + ' failed to complete the fixture');
    if (linear) {
      const calls = readFileSync(log, 'utf8').trim().split('\n');
      console.log({ provider, linear, turns, calls });
      assert.ok(turns >= 3);
      assert.deepEqual(calls, ['get_issue']);
      return;
    }
    console.log({ provider, turns, allowed, exposed, denied, code: result.code });
    assert.ok(allowed && turns >= 3);
    if (provider === 'claude') assert.ok(denied && !exposed);
    else
      assert.ok(
        exposed || /denied|not permitted/i.test(result.out),
        'Expected a read result or explicit denial',
      );
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
try {
  for (const provider of ['claude', 'codex'] as const)
    for (const linear of [false, true])
      await probe(provider, linear).catch((error) => {
        console.error(provider, error.message);
        process.exitCode = 1;
      });
} finally {
  rmSync(home, { recursive: true, force: true });
}
