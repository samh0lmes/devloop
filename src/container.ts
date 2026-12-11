import { fileURLToPath } from 'node:url';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Infrastructure } from './contract.ts';
import { command, success } from './proc.ts';
import { work, bare, hostEnv } from './git.ts';
import type { Run } from './state.ts';
import { agentProvider, type Model } from './config.ts';

export const containerName = (r: Run) => 'devloop-' + r.id;
export const bwrapMarker = (r: Run) =>
  join(r.dir, '..', '..', 'codex-bwrap.enabled');
export const networkName = (r: Run) => r.p.network ?? 'devloop-' + r.project;
export async function prepareNetwork(r: Run, signal: AbortSignal) {
  const args = [
    'network',
    'inspect',
    '--format',
    '{{.Driver}}',
    networkName(r),
  ];
  const opts = { env: hostEnv(), signal };
  const existing = await command('docker', args, opts);
  if (
    existing.code !== 0 &&
    /cannot connect|failed to connect|permission denied/i.test(existing.err)
  )
    throw new Infrastructure(
      'Docker network unavailable: ' + existing.err.slice(-500),
    );
  if (existing.code !== 0) {
    success(
      await command(
        'docker',
        ['network', 'create', '--driver', 'bridge', networkName(r)],
        opts,
      ),
      'create project network',
    );
    return;
  }
  if (existing.out.trim() !== 'bridge')
    throw new Infrastructure(
      'Expected dedicated local bridge network ' + networkName(r),
    );
}
export async function sweepId(id: string) {
  if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id))
    throw Error('Invalid container owner');
  const ls = success(
    await command(
      'docker',
      [
        'ps',
        '-aq',
        '--filter',
        'name=^/devloop-' + id + '$',
        '--filter',
        'label=devloop.run=' + id,
      ],
      { env: hostEnv(), ms: 10000 },
    ),
    'docker ps',
  );
  if (ls)
    success(
      await command('docker', ['rm', '-f', ls], { env: hostEnv(), ms: 15000 }),
      'docker rm',
    );
}
export const sweep = (r: Run) => sweepId(r.id);

export async function container(
  r: Run,
  role: 'catalog' | 'implementation' | 'review' | 'qa' | 'command',
  argv: string[],
  s: AbortSignal,
  input?: string,
  onLine?: (line: string) => void,
  tryBwrap = false,
  selection?: { model: Model; home: string },
) {
  const claude = !!selection && agentProvider(selection.model) === 'claude';
  const env = hostEnv();
  const uid = process.getuid!(),
    gid = process.getgid!();
  const args = [
    'run',
    '--rm',
    '-i',
    '--name',
    containerName(r),
    '--label',
    'devloop.run=' + r.id,
    '--pull=never',
    '--init',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--user',
    uid + ':' + gid,
    '--pids-limit',
    '512',
    '--tmpfs',
    '/tmp:rw,mode=1777',
    '--env',
    'HOME=/tmp',
    '--env',
    'GIT_OPTIONAL_LOCKS=0',
  ];
  function mount(src: string, dst: string, ro: boolean) {
    if (src.includes(',') || dst.includes(','))
      throw Error('Docker bind paths containing commas are unsupported');
    args.push(
      '--mount',
      'type=bind,src=' + src + ',dst=' + dst + (ro ? ',readonly' : ''),
    );
  }
  if (
    !claude && (role === 'implementation' || role === 'review' || role === 'qa') &&
    (tryBwrap || existsSync(bwrapMarker(r)))
  ) {
    const profile = fileURLToPath(
      new URL('../runtime/codex-bwrap.json', import.meta.url),
    );
    args.push('--security-opt', 'seccomp=' + profile);
  }
  if (
    argv.includes('/opt/devloop/src/worker.ts') ||
    argv.includes('/opt/devloop/src/claude-worker.ts')
  ) {
    // The host controller and worker wire protocol must upgrade together.
    mount(
      fileURLToPath(new URL(claude ? './claude-worker.ts' : './worker.ts', import.meta.url)),
      claude ? '/opt/devloop/src/claude-worker.ts' : '/opt/devloop/src/worker.ts',
      true,
    );
    if (role !== 'catalog')
      mount(join(r.dir, 'ticket-context'), '/devloop-context', true);
    mount(
      fileURLToPath(new URL('./contract.ts', import.meta.url)),
      '/opt/devloop/src/contract.ts',
      true,
    );
  }
  args.push('--network', networkName(r));
  if (role !== 'catalog') {
    mount(realpathSync(work(r)), work(r), role === 'review' || role === 'qa');
    mount(realpathSync(bare(r)), bare(r), true);
    mount(realpathSync(join(work(r), '.git')), join(work(r), '.git'), true);
    args.push('-w', work(r));
  }
  if (role === 'command') {
    args.push('--env', 'DEVLOOP_RUN_ID=' + r.id);
    const artifacts = join(r.dir, 'artifacts');
    mkdirSync(artifacts, { recursive: true, mode: 0o700 });
    mount(artifacts, '/devloop-artifacts', false);
    args.push('--env', 'DEVLOOP_ARTIFACTS_DIR=/devloop-artifacts');
    if (argv[1] === '/opt/devloop/src/browser-worker.ts')
      mount(
        fileURLToPath(new URL('./browser-worker.ts', import.meta.url)),
        argv[1],
        true,
      );
    for (const [name, ref] of Object.entries(r.p.checkEnv)) {
      if (!process.env[ref])
        throw new Infrastructure('Missing test environment reference ' + ref);
      env[name] = process.env[ref];
      args.push('--env', name);
    }
    if (r.decisions?.length) {
      const path = join(r.dir, 'human-decisions.json');
      writeFileSync(path, JSON.stringify(r.decisions), { mode: 0o600 });
      mount(path, '/devloop-decisions.json', true);
      args.push('--env', 'DEVLOOP_DECISIONS_FILE=/devloop-decisions.json');
    }
  } else if (claude) {
    const ref = r.p.claude?.apiKeyEnv;
    if (!ref || !process.env[ref])
      throw new Infrastructure('Missing Claude Code API key reference' + (ref ? ' ' + ref : ''));
    const home = join(r.dir, 'claude-sessions', selection!.home);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    mount(home, '/devloop-claude', false);
    env.ANTHROPIC_API_KEY = process.env[ref];
    args.push('--env', 'ANTHROPIC_API_KEY', '--env', 'CLAUDE_CONFIG_DIR=/devloop-claude');
  } else {
    if (!r.p.codex) throw new Infrastructure('Missing Codex credential configuration');
    const dir = join(
      r.dir,
      'sessions',
      selection?.home ?? (role === 'review' ? 'review-' + (r.reviewThread?.turn ?? r.turns) : role),
    );
    if (role === 'catalog') {
      args.push('--tmpfs', '/codex:rw,mode=0700,uid=' + uid + ',gid=' + gid);
    } else {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if ('authFile' in r.p.codex) {
        // Docker Desktop cannot create a nested file mount in a macOS-backed Codex home.
        args.push('--tmpfs', '/codex:rw,mode=0700,uid=' + uid + ',gid=' + gid);
        const sessions = join(dir, 'sessions');
        mkdirSync(sessions, { recursive: true, mode: 0o700 });
        mount(dir, '/devloop-state', false);
        mount(sessions, '/codex/sessions', false);
        args.push('--env', 'CODEX_SQLITE_HOME=/devloop-state');
      } else {
        mount(dir, '/codex', false);
      }
    }
    args.push('--env', 'CODEX_HOME=/codex');
    if ('apiKeyEnv' in r.p.codex) {
      env.CODEX_API_KEY = process.env[r.p.codex.apiKeyEnv];
      if (!env.CODEX_API_KEY)
        throw new Infrastructure('Missing ' + r.p.codex.apiKeyEnv);
      args.push('--env', 'CODEX_API_KEY', '--env', 'OPENAI_API_KEY');
      env.OPENAI_API_KEY = env.CODEX_API_KEY;
    } else {
      mount(realpathSync(r.p.codex.authFile), '/codex/auth.json', true);
    }
  }
  try {
    const result = await command(
      'docker',
      [...args, '--entrypoint', argv[0], r.p.image, ...argv.slice(1)],
      {
        env,
        input,
        onLine,
        signal: s,
        ms: Math.max(
          1,
          Math.min(r.limits.commandSeconds * 1000, r.deadline - Date.now()),
        ),
      },
    );
    if ([125, 126, 127].includes(result.code))
      throw new Infrastructure(
        'Container/command unavailable: ' + result.err.slice(-1500),
      );
    return result;
  } finally {
    try {
      await sweep(r);
    } catch (e) {
      throw new Infrastructure(
        'Docker cleanup unavailable: ' + (e as Error).message,
      );
    }
  }
}
