import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

export function tryLease(root: string, name: string, waitMs = 0) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const path = join(root, createHash('sha256').update(name).digest('hex') + '.sqlite');
  const db = new DatabaseSync(path);
  try {
    if (waitMs) db.exec('PRAGMA busy_timeout=' + waitMs);
    db.exec('BEGIN IMMEDIATE');
  } catch (error) {
    db.close();
    if ((Number((error as { errcode?: number }).errcode) & 255) === 5) return;
    throw error;
  }
  return () => db.close();
}

export function executionSlot(root: string, max: number) {
  const leave = tryLease(root, 'slot admission', 3000);
  if (!leave) throw Error('Worker admission is busy. Try again.');
  let selected: (() => void) | undefined;
  try {
    let occupied = 0;
    // Count all leases so lowering the limit also counts workers already running.
    for (let slot = 0; slot < 32; slot++) {
      const release = tryLease(root, 'slot:' + slot);
      if (!release) occupied++;
      else if (!selected) selected = release;
      else release();
    }
    if (occupied < max && selected) {
      const release = selected;
      selected = undefined;
      return release;
    }
    throw Error('Execution limit reached (' + max + '). Resume or start a run when a slot is free.');
  } finally {
    selected?.();
    leave();
  }
}

export async function withLease<T>(
  root: string,
  name: string,
  signal: AbortSignal,
  fn: () => Promise<T>,
) {
  for (;;) {
    signal.throwIfAborted();
    const release = tryLease(root, name);
    if (release) {
      try {
        return await fn();
      } finally {
        release();
      }
    }
    await wait(200, undefined, { signal });
  }
}
