import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute } from 'node:path';
import { git, work } from './git.ts';
import type { Run } from './state.ts';

const MAX_FILE = 40_000;
const MAX_TOTAL = 120_000;

type Kind = 'review' | 'implementation';
const auto: Record<Kind, string> = { review: '.devloop/review.md', implementation: '.devloop/implement.md' };

// Repository paths are read from the pinned base revision, never the branch under review,
// so a change cannot rewrite the rules it is judged against. Absolute and ~/ paths come from
// the private config and are read from disk by Devloop; agents still cannot read them.
async function readGuidanceFile(r: Run, path: string, s: AbortSignal) {
  if (path.startsWith('~/') || isAbsolute(path))
    return readFileSync(path.startsWith('~/') ? homedir() + path.slice(1) : path, 'utf8');
  return git(['show', r.base + ':' + path], s, work(r));
}

const MAX_SCOPED_DIRS = 40;
// Directory-specific files for the code a change touches: every ancestor directory of a changed file,
// shallowest first so a deeper rule reads as the more specific one.
export function scopedPaths(names: string[], changed: string[]) {
  const dirs = new Set<string>();
  for (const file of changed) {
    for (let dir = dirname(file); ; dir = dirname(dir)) {
      dirs.add(dir === '.' ? '' : dir);
      if (dir === '.' || dir === '/') break;
    }
  }
  const ordered = [...dirs].sort((a, b) => a.split('/').filter(Boolean).length - b.split('/').filter(Boolean).length || a.localeCompare(b))
    .slice(0, MAX_SCOPED_DIRS);
  return ordered.flatMap((dir) => names.map((name) => (dir ? dir + '/' + name : name)));
}

export async function guidance(r: Run, s: AbortSignal, kind: Kind, changed: string[] = []) {
  const config = kind === 'review' ? r.p.review : r.p.implementation;
  const parts: string[] = [];
  let total = 0;
  const listed = [auto[kind], ...(config?.files ?? [])];
  const scoped = scopedPaths(config?.scoped ?? [], changed).filter((path) => !listed.includes(path));
  for (const path of [...listed, ...scoped]) {
    let text: string;
    try {
      text = await readGuidanceFile(r, path, s);
    } catch {
      continue; // The auto-loaded file and optional paths may not exist.
    }
    if (total >= MAX_TOTAL) break;
    const body = text.slice(0, Math.min(MAX_FILE, MAX_TOTAL - total));
    total += body.length;
    parts.push('--- ' + path + (body.length < text.length ? ' (truncated)' : '') + ' ---\n' + body);
  }
  const extra = config?.instructions?.trim();
  if (!parts.length && !extra) return '';
  return [
    (kind === 'review' ? 'Reviewer' : 'Implementation') + ' guidance for this project. Apply it in addition to the standard instructions.',
    ...parts,
    extra,
  ].filter(Boolean).join('\n\n');
}
export const reviewGuidance = (r: Run, s: AbortSignal, changed: string[] = []) => guidance(r, s, 'review', changed);
