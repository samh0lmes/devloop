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

export async function runHostCheck(r: Run, check: HostCheck, signal: AbortSignal, redact: (value: string) => string): Promise<HostResult> {
  const changed = (await git(['diff', '--name-only', '--diff-filter=d', r.base!, r.head!], signal, work(r)))
    .split('\n').filter((file) => file && (!check.extensions || check.extensions.some((ext) => file.endsWith(ext))))
    // A file name that starts with "-" would be read as an option by the command.
    .map((file) => file.startsWith('-') ? './' + file : file);
  const template = (arg: string) => arg
    .replaceAll('{pr}', String(pullNumber(r) ?? '')).replaceAll('{head}', r.head!)
    .replaceAll('{branch}', r.branch).replaceAll('{ticket}', r.key).replaceAll('{base}', r.base!);
  const argv = check.argv.flatMap((arg) => arg === '{changed}' ? changed : [template(arg)]);
  if (check.argv.includes('{changed}') && !changed.length)
    return { name: check.name, command: argv, exit: null, status: 'skipped', output: 'No changed files of this type.' };
  if (check.waitForCheckRun)
    await waitForCheckRun(r, check.waitForCheckRun.name, check.waitForCheckRun.timeoutSeconds, signal);
  const [bin, ...args] = argv;
  const result = await command(bin, args, { cwd: r.p.repoPath, env: process.env, signal, ms: 900_000, limit: 4_000_000 });
  return { name: check.name, command: argv, exit: result.code, output: redact((result.out + '\n' + result.err).slice(-10000)) };
}
