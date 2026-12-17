import { fileURLToPath } from 'node:url';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Infrastructure } from './contract.ts';
import { command, CommandTimeout, success } from './proc.ts';
import { work, bare, hostEnv } from './git.ts';
import type { Run } from './state.ts';

export const containerName = (r: Run) => 'devloop-' + r.id;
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
  const prefix = 'devloop-' + id;
  const ownedName = new RegExp('^' + prefix + '(-browser-[0-7])?$');
  const ls = success(
    await command(
      'docker',
      [
        'ps',
        '-a',
        '--format',
        '{{.Names}}',
        '--filter',
        'name=^/' + prefix + '(-browser-[0-7])?$',
        '--filter',
        'label=devloop.run=' + id,
      ],
      { env: hostEnv(), ms: 10000 },
    ),
    'docker ps',
  );
  const names = ls.split('\n').filter((name) => ownedName.test(name));
  // Remove browser services that share the namespace before its owner.
  names.sort((a, b) => a === b ? 0 : a === prefix ? -1 : b === prefix ? 1 : b.localeCompare(a));
  for (const name of names) {
    const removed = await command('docker', ['rm', '-fv', name], { env: hostEnv(), ms: 15000 });
    if (removed.code && !removed.err.includes('No such container')) success(removed, 'docker rm');
  }
}
export const sweep = (r: Run) => sweepId(r.id);

function serviceEnvironment(env: NodeJS.ProcessEnv, refs: Record<string, string>) {
  return Object.entries(refs).flatMap(([name, ref]) => {
    if (!process.env[ref]) throw new Infrastructure('Missing test environment reference ' + ref);
    env[name] = process.env[ref];
    return ['--env', name];
  });
}

export async function container(
  r: Run,
  role: 'implementation' | 'review' | 'command',
  argv: string[],
  s: AbortSignal,
  browser?: { network?: string; env?: Record<string, string>; artifacts?: string },
) {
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
    '--env',
    'GIT_CONFIG_COUNT=1',
    '--env',
    'GIT_CONFIG_KEY_0=safe.directory',
    '--env',
    'GIT_CONFIG_VALUE_0=*',
  ];
  function mount(src: string, dst: string, ro: boolean) {
    if (src.includes(',') || dst.includes(','))
      throw Error('Docker bind paths containing commas are unsupported');
    args.push(
      '--mount',
      'type=bind,src=' + src + ',dst=' + dst + (ro ? ',readonly' : ''),
    );
  }
  args.push('--network', browser?.network ?? networkName(r));
  mount(realpathSync(work(r)), work(r), role === 'review');
  mount(realpathSync(bare(r)), bare(r), true);
  mount(realpathSync(join(work(r), '.git')), join(work(r), '.git'), true);
  args.push('-w', work(r));
  if (role === 'command') {
    args.push('--env', 'DEVLOOP_RUN_ID=' + r.id);
    const artifacts = browser?.artifacts ?? join(r.dir, 'artifacts');
    mkdirSync(artifacts, { recursive: true, mode: 0o700 });
    mount(artifacts, '/devloop-artifacts', false);
    args.push('--env', 'DEVLOOP_ARTIFACTS_DIR=/devloop-artifacts');
    if (argv[1] === '/opt/devloop/src/browser-worker.ts')
      mount(
        fileURLToPath(new URL('./browser-worker.ts', import.meta.url)),
        argv[1],
        true,
      );
    args.push(...serviceEnvironment(env, browser?.env ?? r.p.checkEnv));
    if (r.decisions?.length) {
      const path = join(r.dir, 'human-decisions.json');
      writeFileSync(path, JSON.stringify(r.decisions), { mode: 0o600 });
      mount(path, '/devloop-decisions.json', true);
      args.push('--env', 'DEVLOOP_DECISIONS_FILE=/devloop-decisions.json');
    }
  }
  try {
    const result = await command(
      'docker',
      [...args, '--entrypoint', argv[0], r.p.image, ...argv.slice(1)],
      {
        env,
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
  } catch (error) {
    if (browser && error instanceof CommandTimeout && !s.aborted)
      return { code: 124, out: error.out, err: error.err + '\n' + error.message };
    throw error;
  } finally {
    try {
      if (!browser?.network) await sweep(r);
    } catch (e) {
      throw new Infrastructure(
        'Docker cleanup unavailable: ' + (e as Error).message,
      );
    }
  }
}

export async function browserContainer(
  r: Run, args: string[], signal: AbortSignal, artifacts?: string,
) {
  const isolated = r.p.browser?.isolated;
  if (!isolated) return container(r, 'command', args, signal, { artifacts });
  const prefix = containerName(r) + '-browser-';
  const network = 'container:' + prefix + '0';
  try {
    for (const [index, service] of isolated.services.entries()) {
      const env = hostEnv();
      const flags = serviceEnvironment(env, service.env ?? {});
      const result = await command('docker', [
        'run', '-d', '--rm', '--pull=never', '--name', prefix + index,
        '--label', 'devloop.run=' + r.id, '--network', index === 0 ? 'none' : network,
        ...flags, service.image,
      ], { env, signal, ms: 15000 });
      if (result.code) throw new Infrastructure(
        'Browser service ' + service.image + ' failed to start: ' + result.err.trim().slice(-1000),
      );
    }
    return await container(r, 'command', args, signal, {
      network, env: isolated.env ?? {}, artifacts,
    });
  } finally {
    await sweep(r);
  }
}
