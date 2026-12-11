import { spawnSync } from 'node:child_process';
import type { Run } from './state.ts';

type Notice = { title: string; body: string };
export function runNotice(r: Run, event: string): Notice | undefined {
  const title = 'Devloop · ' + r.project + ' · ' + r.key;
  if (event === 'awaiting_human_input' && r.pendingInput) {
    const { question, example, reason, recommendation } = r.pendingInput;
    const brief = (s: string, limit: number) =>
      s.length <= limit ? s : s.slice(0, limit - 1) + '…';
    const body = [
      brief(question, 140),
      example && 'Example: ' + brief(example, 105),
      reason && 'Why: ' + brief(reason, 95),
      recommendation && 'Recommended: ' + brief(recommendation, 125),
    ]
      .filter(Boolean)
      .join('\n');
    return { title, body };
  }
  if (
    event === 'blocked' ||
    event === 'accounting_blocked' ||
    (event === 'paused' && r.failureKind === 'budget')
  )
    return { title, body: 'Stopped at ' + r.stage + '. ' + r.reason };
  if (event === 'done' && r.pr)
    return { title, body: 'PR ready for your review. ' + r.pr };
}
// AppleScript is constant; ticket content is passed as literal argv.
export function sendMacNotification(
  notice: Notice,
  platform: string = process.platform,
  run = spawnSync,
) {
  if (platform !== 'darwin') return;
  const script =
    'on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run';
  const result = run(
    '/usr/bin/osascript',
    [
      '-e',
      script,
      '--',
      notice.title,
      notice.body.replaceAll('\0', '').slice(0, 512),
    ],
    { encoding: 'utf8', timeout: 2500 },
  );
  if (result.error || result.status !== 0)
    return result.error?.message || 'osascript exit ' + result.status;
}
