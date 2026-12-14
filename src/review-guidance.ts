import { git, work } from './git.ts';
import type { Run } from './state.ts';

const MAX_FILE = 40_000;
const MAX_TOTAL = 120_000;

// Guidance is read from the pinned base revision, never the branch under review,
// so a change cannot rewrite the rules it is reviewed against.
export async function reviewGuidance(r: Run, s: AbortSignal) {
  const paths = ['.devloop/review.md', ...(r.p.review?.files ?? [])];
  const parts: string[] = [];
  let total = 0;
  for (const path of paths) {
    let text: string;
    try {
      text = await git(['show', r.base + ':' + path], s, work(r));
    } catch {
      continue; // The auto-loaded file and optional paths may not exist in this repository.
    }
    if (total >= MAX_TOTAL) break;
    const body = text.slice(0, Math.min(MAX_FILE, MAX_TOTAL - total));
    total += body.length;
    parts.push('--- ' + path + (body.length < text.length ? ' (truncated)' : '') + ' ---\n' + body);
  }
  const extra = r.p.review?.instructions?.trim();
  if (!parts.length && !extra) return '';
  return [
    'Reviewer guidance for this repository. Apply it in addition to the standard review criteria.',
    ...parts,
    extra,
  ].filter(Boolean).join('\n\n');
}
