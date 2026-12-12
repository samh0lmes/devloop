import { fileURLToPath } from 'node:url';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Infrastructure } from './contract.ts';
import { command, success } from './proc.ts';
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
  role: 'implementation' | 'review' | 'command',
  argv: string[],
  s: AbortSignal,
  input?: string,
  onLine?: (line: string) => void,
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
  ];
  function mount(src: string, dst: string, ro: boolean) {
    if (src.includes(',') || dst.includes(','))
      throw Error('Docker bind paths containing commas are unsupported');
    args.push(
      '--mount',
      'type=bind,src=' + src + ',dst=' + dst + (ro ? ',readonly' : ''),
    );
  }
  args.push('--network', networkName(r));
  mount(realpathSync(work(r)), work(r), role === 'review');
  mount(realpathSync(bare(r)), bare(r), true);
  mount(realpathSync(join(work(r), '.git')), join(work(r), '.git'), true);
  args.push('-w', work(r));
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
