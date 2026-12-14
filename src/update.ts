import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const checkout = fileURLToPath(new URL('..', import.meta.url));
const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
const git = (...args: string[]) => run('git', args, { cwd: checkout, env, timeout: 60_000 }).then((r) => r.stdout.trim());

export type UpdateStatus = { available: boolean; behind: number; ahead: number; reason?: string };
let cached: { at: number; status: UpdateStatus } | undefined;

// Installs without a Git checkout (such as a ZIP) cannot update in place.
export async function updateStatus(force = false): Promise<UpdateStatus> {
  if (!force && cached && Date.now() - cached.at < 10 * 60_000) return cached.status;
  let status: UpdateStatus;
  try {
    if (!existsSync(checkout + '.git')) throw Error('Not a Git checkout');
    const upstream = await git('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}');
    await git('fetch', '--quiet', upstream.split('/')[0]);
    const [behind, ahead] = (await git('rev-list', '--left-right', '--count', '@{u}...HEAD')).split(/\s+/).map(Number);
    status = { available: behind > 0, behind, ahead,
      reason: behind > 0 && ahead > 0 ? 'Local commits diverge from upstream. Update manually.' : undefined };
  } catch (error) {
    status = { available: false, behind: 0, ahead: 0, reason: (error as Error).message.split('\n')[0] };
  }
  cached = { at: Date.now(), status };
  return status;
}

export async function applyUpdate(port: number) {
  const status = await updateStatus(true);
  if (!status.available || status.reason) throw Error(status.reason ?? 'Already up to date.');
  const before = await git('rev-parse', 'HEAD:package-lock.json');
  await git('pull', '--ff-only');
  if (before !== await git('rev-parse', 'HEAD:package-lock.json'))
    await run('npm', ['ci'], { cwd: checkout, env, timeout: 300_000 });
  cached = undefined;
  // Replace this process once the response is sent so the new code is served.
  setTimeout(() => {
    spawn('sh', ['-c', 'sleep 1; exec "$0" "$@"', process.execPath,
      fileURLToPath(new URL('./cli.ts', import.meta.url)), 'ui', '--foreground', '--port', String(port)],
    { detached: true, stdio: 'ignore', env }).unref();
    process.exit(0);
  }, 500);
  return 'Updated ' + status.behind + ' commit(s). Restarting the dashboard…';
}
