import { Human, Infrastructure } from './contract.ts';
import { ghEnv, git, work } from './git.ts';
import { command } from './proc.ts';
import { pullNumber } from './reviews.ts';
import type { Project } from './config.ts';
import type { Run } from './state.ts';

export type HostCheck = Project['checks'][number];
export type HostResult = { name: string; command: string[]; exit: number | null; status?: 'skipped' | 'blocked'; output: string };

async function waitForCheckRun(r: Run, name: string, timeoutSeconds: number, signal: AbortSignal) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let last = 'missing';
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    try {
      const out = JSON.parse((await command('gh', ['api', 'repos/' + r.p.github.repo + '/commits/' + r.head + '/check-runs',
        '--jq', '[.check_runs[] | {name, status, conclusion}]'], { env: ghEnv(r), signal })).out || '[]');
      const run = out.find((c: { name: string }) => c.name === name);
      last = run ? run.status : 'missing';
      if (run?.status === 'completed') {
        if (run.conclusion === 'success') return;
        throw new Human('The ' + name + ' check ' + run.conclusion + ' for this revision.');
      }
    } catch (error) {
      if (error instanceof Human || signal.aborted) throw error;
    }
    await new Promise((done) => setTimeout(done, 15_000));
  }
  throw new Infrastructure('The ' + name + ' check was not ready after ' + timeoutSeconds + ' seconds (' + last + ').');
}

type HostOptions = Pick<HostCheck, 'remoteRevision' | 'hostEnv'>;

export function hostAdapter(r: Run, options: HostOptions, signal: AbortSignal) {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C.UTF-8' };
  for (const [name, ref] of Object.entries(options.hostEnv ?? {})) {
    if (!process.env[ref]) throw new Infrastructure('Missing host environment reference ' + ref);
    env[name] = process.env[ref];
  }
  const remote = options.remoteRevision;
  const cwd = remote ? r.p.repoPath : work(r);
  function expand(arg: string) {
    if (!r.head || (!r.base && arg.includes('{base}'))) throw new Infrastructure('Missing verification revision.');
    return arg
      .replaceAll('{pr}', String(pullNumber(r) ?? '')).replaceAll('{head}', r.head)
      .replaceAll('{branch}', r.branch).replaceAll('{ticket}', r.key).replaceAll('{base}', r.base ?? '');
  }
  const target = (args: string[]) => args.some(arg => /\{(?:pr|branch|head)\}/.test(arg));
  async function verify() {
    if (!r.head) throw new Infrastructure('No revision to verify.');
    if (remote?.some(arg => arg.includes('{pr}')) && !pullNumber(r))
      throw new Infrastructure('A remote PR probe requires a published pull request.');
    if (!remote) {
      if (await git(['rev-parse', 'HEAD'], signal, cwd) !== r.head)
        throw new Infrastructure('Local verification revision changed.');
      return;
    }
    if (!remote.some(arg => /\{(?:pr|branch)\}/.test(arg)) || remote.some(arg => arg.includes('{head}')))
      throw new Infrastructure('The revision probe must independently look up {pr} or {branch} without {head}.');
    const [bin, ...args] = remote.map(expand);
    const result = await command(bin, args, { cwd, env, signal, ms: 30000 });
    if (result.code || result.out.trim() !== r.head)
      throw new Infrastructure('Remote revision unavailable or different from the run HEAD.');
  }
  async function run(template: string[], changed: string[] = []) {
    if (remote && (!target(template) || (template.some(arg => arg.includes('{pr}')) && !pullNumber(r)))) throw new Infrastructure('A remote command needs an explicit revision target.');
    if (!remote && template.some(arg => arg.includes('{pr}') || arg.includes('{branch}')))
      throw new Infrastructure('Remote targets require a remoteRevision probe.');
    const argv = template.flatMap(arg => arg === '{changed}' ? changed : [expand(arg)]);
    const [bin, ...args] = argv;
    await verify();
    const result = await command(bin, args, { cwd, env, signal, ms: 900_000 });
    await verify();
    return { ...result, argv };
  }
  return { run, verify };
}

export async function runHostCheck(r: Run, check: HostCheck, signal: AbortSignal, redact: (value: string) => string): Promise<HostResult> {
  const changed = (await git(['diff', '--name-only', '--diff-filter=d', r.base!, r.head!], signal, work(r)))
    .split('\n').filter((file) => file && (!check.extensions || check.extensions.some((ext) => file.endsWith(ext))))
    // A file name that starts with "-" would be read as an option by the command.
    .map((file) => file.startsWith('-') ? './' + file : file);
  if (check.argv.includes('{changed}') && !changed.length)
    return { name: check.name, command: check.argv, exit: null, status: 'skipped', output: 'No changed files of this type.' };
  if (check.waitForCheckRun)
    await waitForCheckRun(r, check.waitForCheckRun.name, check.waitForCheckRun.timeoutSeconds, signal);
  const result = await hostAdapter(r, check, signal).run(check.argv, changed);
  return { name: check.name, command: result.argv, exit: result.code, output: redact((result.out + '\n' + result.err).slice(-10000)) };
}
