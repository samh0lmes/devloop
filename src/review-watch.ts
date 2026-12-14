import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configSchema } from './config.ts';
import { pullState } from './reviews.ts';
import { Store } from './state.ts';

const RETRY_AFTER_FAILURE_MS = 15 * 60_000;

// Polls GitHub (free) and only starts an agent when an open PR has a new unresolved thread.
export function startReviewWatch(root: string, intervalMs = 60_000) {
  const finished = new Set<string>();
  const failed = new Map<string, number>();
  let busy = false;

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const cfg = configSchema.parse(JSON.parse(readFileSync(join(root, 'config.json'), 'utf8')));
      for (const [name, project] of Object.entries(cfg.projects)) {
        if (!project.autoReviews || !existsSync(join(root, name, 'state.sqlite'))) continue;
        const db = new Store(join(root, name), true);
        const runs = db.all().filter((r) => r.pr && ['done', 'awaiting_manual_qa'].includes(r.status));
        db.db.close();
        for (const r of runs) {
          if (finished.has(r.id) || (failed.get(r.id) ?? 0) > Date.now()) continue;
          try {
            const seen = await pullState(r, AbortSignal.timeout(30_000), project.reviewSignature);
            if (seen.state === 'MERGED' || seen.state === 'CLOSED') { finished.add(r.id); continue; }
            if (!seen.threads.length) continue;
            await new Promise<void>((resolve, reject) => execFile(process.execPath, [
              fileURLToPath(new URL('./cli.ts', import.meta.url)), 'address-reviews', '--project', name, '--', r.key,
            ], { env: { ...process.env, DEVLOOP_HOME: root }, timeout: 35 * 60_000 },
            (error, _out, err) => error ? reject(Error(err.trim().slice(-500) || error.message)) : resolve()));
          } catch (error) {
            failed.set(r.id, Date.now() + RETRY_AFTER_FAILURE_MS);
            console.error('review watch ' + r.key + ': ' + (error as Error).message);
          }
        }
      }
    } catch (error) {
      console.error('review watch: ' + (error as Error).message);
    } finally {
      busy = false;
    }
  }
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}
