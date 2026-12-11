import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sweepId } from './container.ts';
import { withLease } from './leases.ts';
import type { Run } from './state.ts';

export function verifyExclusively<T>(
  leases: string, run: Run, signal: AbortSignal, verify: () => Promise<T>,
) {
  return withLease(leases, 'shared verification services', signal, async () => {
    // A killed controller loses its lease before Docker necessarily stops.
    const owner = join(leases, 'verification-owner');
    if (existsSync(owner)) await sweepId(readFileSync(owner, 'utf8'));
    const temp = owner + '.tmp';
    writeFileSync(temp, run.id, { mode: 0o600 });
    renameSync(temp, owner);
    const result = await verify();
    rmSync(owner);
    return result;
  });
}
