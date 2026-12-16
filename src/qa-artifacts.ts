import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { command } from './proc.ts';
import { hostEnv } from './git.ts';
import { redact } from './redact.ts';
import type { BrowserEvidence, QAArtifacts, Run } from './state.ts';

const manifest = z.object({
  scenario: z.string(),
  label: z.string().trim().min(1).max(100),
  file: z.string().regex(/^[\w-][\w.-]*\.(png|jpe?g|webp)$/i),
  sanitized: z.literal(true),
});
const prefix = 'DEVLOOP_SCREENSHOT ';

function digest(directory: string, file: string) {
  const screenshots = join(directory, 'screenshots');
  const path = join(screenshots, file);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 10_000_000 || dirname(realpathSync(path)) !== join(realpathSync(directory), 'screenshots'))
    throw Error('Invalid screenshot file.');
  const bytes = readFileSync(path);
  const png = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  const jpeg = bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'));
  const webp = bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  if (!(png || jpeg || webp)) throw Error('Invalid screenshot format.');
  return createHash('sha256').update(bytes).digest('hex');
}

export function collectScreenshots(head: string, directory: string, stdout: string, evidence: BrowserEvidence): QAArtifacts {
  const result: QAArtifacts = { head, directory, images: [], issues: [] };
  if (evidence.head !== head) return result;
  const observed = new Set(evidence.scenarios.filter((row) =>
    row.observed && (row.status === 'passed' || row.evidence === 'synthetic' && row.status === 'blocked'),
  ).map(({ id }) => id));
  let invalid = false;
  for (const line of stdout.split('\n')) {
    if (!line.startsWith(prefix)) continue;
    try {
      const { scenario, label, file } = manifest.parse(JSON.parse(line.slice(prefix.length)));
      if (!observed.has(scenario) || result.images.some((image) => image.file === file)) {
        invalid = true;
        continue;
      }
      if (result.images.length === 5) break;
      result.images.push({ scenario, label: redact(label), file, digest: digest(directory, file) });
    } catch {
      invalid = true;
    }
  }
  if (invalid) result.issues.push('Some screenshot reports were invalid, missing files, or lacked a browser observation.');
  if (!result.images.length) result.issues.push('The browser run produced no eligible sanitized screenshots.');
  return result;
}

async function imageAvailable(url: URL, signal: AbortSignal) {
  const response = await fetch(url, {
    method: 'HEAD',
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
  });
  return response.ok && /^image\/(png|jpeg|webp)(?:;|$)/i.test(response.headers.get('content-type') ?? '');
}

export async function publishScreenshots(r: Run, signal: AbortSignal, approvedHead: string, available = imageAvailable) {
  if (!approvedHead || approvedHead !== r.head || r.p.browser?.external || r.approval !== approvedHead)
    throw Error('Screenshot publication requires explicit approval of a reviewed scripted revision.');
  const qa = r.qaArtifacts;
  if (!r.head || qa?.head !== r.head || r.verified !== r.head || !qa.images.length) return;
  const publisher = r.p.browser?.screenshotPublisher;
  if (!publisher) {
    qa.uploadIssues = ['Screenshots were saved in DevLoop. No screenshot publisher is configured.'];
    return;
  }
  const images = qa.images.filter((image) => !image.url);
  if (!images.length) return;
  qa.uploadIssues = [];
  const eligible = images.filter((image) => {
    try {
      if (manifest.shape.file.safeParse(image.file).success && digest(qa.directory, image.file) === image.digest)
        return true;
    } catch { /* Files can be removed between capture and publication. */ }
    qa.uploadIssues!.push('A screenshot was missing or changed after capture.');
    return false;
  });
  if (!eligible.length) return;
  try {
    const [bin, ...args] = publisher.argv;
    const result = await command(bin, args, {
      signal, cwd: join(qa.directory, 'screenshots'), env: hostEnv(), ms: 60000, limit: 100000,
      input: JSON.stringify({
        repository: r.p.github.repo, run: r.id, head: r.head, images: eligible,
      }),
    });
    if (result.code) throw Error('Screenshot publisher failed.');
    const urls = z.record(z.string(), z.string()).parse(JSON.parse(result.out));
    for (const image of eligible) {
      try {
        const raw = Object.hasOwn(urls, image.file) ? urls[image.file] : '';
        const url = new URL(raw);
        if (url.origin !== publisher.origin || url.username || url.password || url.search || url.hash ||
          url.href.includes('>') || redact(url.href) !== url.href || !await available(url, signal))
          throw Error('Invalid image URL.');
        image.url = url.href;
      } catch {
        signal.throwIfAborted();
        qa.uploadIssues.push('The publisher did not return a reachable, durable image URL for ' + image.label + '.');
      }
    }
  } catch {
    signal.throwIfAborted();
    qa.uploadIssues.push('The screenshot publisher failed or returned an invalid response. Check its configuration in DevLoop.');
  }
}

// Only successful scripted checks can retain images for later human approval.
export function discardScreenshots(r: Run, force = false) {
  const qa = r.qaArtifacts;
  if (!qa || (!force && !r.p.browser?.external && r.p.browser?.screenshotPublisher)) return;
  rmSync(join(qa.directory, 'screenshots'), { recursive: true, force: true });
  qa.images = [];
  qa.issues = [];
}
