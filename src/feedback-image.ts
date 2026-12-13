import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

export function feedbackImageType(bytes: Buffer) {
  if (bytes.length > 2_000_000) throw Error('Use a screenshot below 2 MB.');
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png';
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'jpg';
  throw Error('Attach a PNG or JPEG screenshot.');
}

export function saveFeedbackImage(source: string, runDir: string) {
  const stat = lstatSync(source);
  if (!stat.isFile() || stat.size > 2_000_000) throw Error('Use a PNG or JPEG file below 2 MB.');
  const bytes = readFileSync(source);
  const extension = feedbackImageType(bytes);
  const directory = join(runDir, 'feedback-images');
  mkdirSync(directory, { mode: 0o700, recursive: true });
  if (!lstatSync(directory).isDirectory()) throw Error('The private feedback folder is unavailable.');
  const path = join(directory, randomUUID() + '.' + extension);
  writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' });
  return path;
}
