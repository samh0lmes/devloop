import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { Run } from './state.ts';
import { protectProject, redact } from './redact.ts';
import { agentEnv } from './agent.ts';
import { agentProvider } from './config.ts';
import { bare, hostEnv, work } from './git.ts';
import { assertRunPaths } from './local-paths.ts';
import { command, success } from './proc.ts';

export function workspacePath(r: Run, projectDir: string) {
  const dir = assertRunPaths(projectDir, r);
  const path = work(r);
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ||
      !lstatSync(join(path, '.git'), { throwIfNoEntry: false })?.isFile() ||
      realpathSync(path) !== join(dir, r.checkout ?? 'work'))
    throw Error('The saved worktree is missing or moved. Restore it before opening this workspace.');
  return path;
}

const owner = (r: Run) => 'devloop.workspace=' + r.id;
const name = (r: Run) => 'devloop-workspace-' + r.id;
const workspaceDir = (r: Run) => {
  const path = join(r.dir, 'workspace');
  if (existsSync(path) && !lstatSync(path).isDirectory()) throw Error('Unexpected workspace runtime path.');
  return path;
};

export function executable(bin: string) {
  if (bin.startsWith('/')) return existsSync(bin);
  return (process.env.PATH ?? '').split(':').some((dir) => dir && existsSync(join(dir, bin)));
}

async function docker(args: string[], signal: AbortSignal, env = hostEnv()) {
  return success(await command('docker', args, { env, signal, ms: 30000 }), 'Workspace Docker ' + args[0]);
}

function flags(refs: Record<string, string> = {}, env: NodeJS.ProcessEnv) {
  return Object.entries(refs).flatMap(([key, ref]) => {
    if (!process.env[ref]) throw Error('Set the test environment variable ' + ref + ' before starting this workspace.');
    env[key] = process.env[ref];
    return ['--env', key];
  });
}

export function workspaceURL(r: Run) {
  const port = r.workspace?.port;
  if (typeof port === 'number' && Number.isInteger(port) && port >= 1024 && port <= 65535)
    return 'http://127.0.0.1:' + port;
}

export async function workspaceReady(r: Run, signal?: AbortSignal) {
  const address = workspaceURL(r);
  if (!address || !r.p.development || r.head !== r.workspace?.head) return false;
  const timeout = AbortSignal.timeout(1500);
  const probe = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const ownerMatch = await docker(['ps', '-q', '--filter', 'label=' + owner(r), '--filter', 'name=^/' + name(r) + '$'], probe);
    if (!ownerMatch) return false;
    const binding = await docker(['port', ownerMatch, r.p.development.port + '/tcp'], probe);
    if (binding !== address.slice('http://'.length)) return false;
    const response = await fetch(address + r.p.development.readyPath, {
      signal: probe,
      redirect: 'manual',
    });
    await response.body?.cancel();
    return response.status >= 200 && response.status < 400;
  } catch { return false; }
}

export async function stopWorkspace(r: Run, signal = AbortSignal.timeout(30000)) {
  // Application, sidecars and network use labels separate from automated QA.
  const services = await docker(['ps', '-aq', '--filter', 'label=' + owner(r),
    '--filter', 'name=^/' + name(r) + '-service-'], signal);
  if (services) await docker(['rm', '-f', '-v', ...services.split('\n')], signal);
  const remaining = await docker(['ps', '-aq', '--filter', 'label=' + owner(r)], signal);
  if (remaining) await docker(['rm', '-f', '-v', ...remaining.split('\n')], signal);
  const networks = await docker(['network', 'ls', '-q', '--filter', 'label=' + owner(r)], signal);
  if (networks) await docker(['network', 'rm', ...networks.split('\n')], signal);
  delete r.workspace;
}

export async function startWorkspace(r: Run, path: string, signal: AbortSignal) {
  protectProject(r.p);
  const config = r.p.development;
  if (!config || !r.head) throw Error('Configure development in the private project profile and prepare a run first.');
  if (r.workspace && await workspaceReady(r, signal)) return workspaceURL(r)!;
  await stopWorkspace(r, signal);
  const dir = workspaceDir(r);
  for (const item of [path, dir]) if (item.includes(',')) throw Error('Workspace Docker mounts cannot contain commas.');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const data = join(dir, 'data');
  if (existsSync(data) && !lstatSync(data).isDirectory()) throw Error('Unexpected workspace data path.');
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const marker = join(dir, 'origin');
  rmSync(marker, { force: true });
  const env = hostEnv();
  const appEnv = flags(config.env, env);
  try {
    await docker(['network', 'create', '--label', owner(r), name(r)], signal);
    const worker = fileURLToPath(new URL('./workspace-worker.ts', import.meta.url));
    await docker([
      'run', '-d', '--pull=never', '--init', '--cap-drop=ALL',
      '--security-opt=no-new-privileges', '--label', owner(r), '--name', name(r),
      '--network', name(r), '--publish', '127.0.0.1::' + config.port,
      '--user', process.getuid!() + ':' + process.getgid!(), '--tmpfs', '/tmp:rw,mode=1777',
      '--mount', 'type=bind,src=' + path + ',dst=' + path,
      ...(existsSync(bare(r)) ? ['--mount', 'type=bind,src=' + bare(r) + ',dst=' + bare(r) + ',readonly'] : []),
      '--mount', 'type=bind,src=' + dir + ',dst=/devloop-preview,readonly',
      '--mount', 'type=bind,src=' + data + ',dst=/devloop-data',
      '--mount', 'type=bind,src=' + worker + ',dst=/devloop-workspace.ts,readonly',
      '-w', path, '--env', 'HOME=/tmp', '--env', 'DEVLOOP_WORKSPACE_DIR=/devloop-data', '--env', 'DEVLOOP_RUN_ID=' + r.id,
      ...appEnv, '--entrypoint', 'node', r.p.image, '/devloop-workspace.ts',
      JSON.stringify({ services: config.services?.map(s => s.port) ?? [], prepare: config.prepare ?? [], start: config.start }),
    ], signal, env);
    for (const [i, service] of (config.services ?? []).entries()) {
      const serviceEnv = hostEnv();
      await docker(['run', '-d', '--pull=never', '--label', owner(r),
        '--name', name(r) + '-service-' + i, '--network', 'container:' + name(r),
        ...flags(service.env, serviceEnv), service.image], signal, serviceEnv);
    }
    const binding = await docker(['port', name(r), config.port + '/tcp'], signal);
    const port = Number(/^127\.0\.0\.1:([1-9]\d*)$/.exec(binding)?.[1]);
    r.workspace = { port, head: r.head, started: Date.now() };
    const url = workspaceURL(r);
    if (!url) throw Error('Docker did not allocate a loopback host port.');
    writeFileSync(marker, url, { flag: 'wx', mode: 0o600 });
    while (!signal.aborted) {
      if (await workspaceReady(r, signal)) return url;
      const running = await docker(['ps', '-q', '--filter', 'label=' + owner(r), '--filter', 'name=^/' + name(r) + '$'], signal);
      if (!running) throw Error('The workspace app exited before becoming ready.');
      await delay(750);
    }
    throw Error('The workspace app did not become ready.');
  } catch (error) {
    await command('docker', ['logs', '--tail', '100', name(r)], { env: hostEnv(), ms: 5000 })
      .then(({ out, err }) => writeFileSync(join(dir, 'startup.log'), redact(out + err), { mode: 0o600 })).catch(() => {});
    await stopWorkspace(r).catch(() => {});
    throw Error((error as Error).message + ' See the private workspace startup log at ' + join(dir, 'startup.log') + '.');
  }
}

export function editorCommand() {
  if (executable('code')) return 'code';
  const app = '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code';
  if (process.platform === 'darwin' && executable(app)) return app;
}
export async function openEditor(path: string) {
  const editor = editorCommand();
  if (!editor) throw Error('Install the VS Code code command in PATH.');
  success(await command(editor, ['--new-window', path], { ms: 10000 }), 'Open VS Code');
}

const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
export async function openTerminal(path: string, argv?: string[]) {
  if (process.platform === 'darwin') {
    if (!argv) {
      success(await command('open', ['-a', 'Terminal', path], { ms: 10000 }), 'Open Terminal');
      return;
    }
    const script = 'on run argv\n tell application "Terminal"\n activate\n do script (item 1 of argv)\n end tell\nend run';
    success(await command('osascript', ['-e', script, 'cd ' + quote(path) + ' && ' + argv.map(quote).join(' ')], { ms: 15000 }), 'Open agent terminal');
    return;
  }
  const terminal = ['x-terminal-emulator', 'xterm'].find(executable);
  if (!terminal) throw Error('Install x-terminal-emulator or xterm for dashboard terminal actions.');
  const child = spawn(terminal, argv ? ['-e', ...argv] : [], { cwd: path, detached: true, stdio: 'ignore' });
  await once(child, 'spawn');
  child.unref();
}

function transcriptContains(root: string, id: string, suffix: string): boolean {
  if (!existsSync(root)) return false;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory() && transcriptContains(path, id, suffix)) return true;
    if (entry.isFile() && entry.name.endsWith(id + suffix)) return true;
  }
  return false;
}

export function workspaceSession(r: Run) {
  const model = r.remediationSession ? r.models.remediation ?? r.models.implementation : r.models.implementation;
  const provider = agentProvider(model);
  const id = r.remediationSession ?? r.session;
  if (!id || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id))
    throw Error('There is no saved implementation session for this run.');
  const env = agentEnv();
  const root = provider === 'codex' ? join(env.CODEX_HOME ?? join(env.HOME ?? '', '.codex'), 'sessions')
    : join(env.CLAUDE_CONFIG_DIR ?? join(env.HOME ?? '', '.claude'), 'projects');
  if (!transcriptContains(root, id, '.jsonl'))
    throw Error('The saved agent transcript is unavailable in the current CLI profile. Restore that profile or use DevLoop feedback.');
  return { provider, id };
}

export function workspaceAgentActive(r: Run) {
  if (!r.workspaceAgentPid) return false;
  try { process.kill(r.workspaceAgentPid, 0); return true; } catch { return false; }
}

export async function interactiveAgent(r: Run, path: string, signal: AbortSignal) {
  const { provider, id } = workspaceSession(r);
  const args = provider === 'codex' ? ['resume', id] : ['--resume', id];
  const child = spawn(provider, args, { cwd: path, env: agentEnv(), stdio: 'inherit', signal });
  const [code] = await once(child, 'exit');
  if (code !== 0) throw Error('The agent could not resume. Check the terminal and your CLI session.');
}
