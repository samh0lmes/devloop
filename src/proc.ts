import { spawn } from 'node:child_process';
import { Infrastructure } from './contract.ts';
export type Result = { code: number; out: string; err: string };
export class CommandTimeout extends Infrastructure {
  out = '';
  err = '';
}

export async function command(
  bin: string,
  args: string[],
  opts: {
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    input?: string;
    ms?: number;
    signal?: AbortSignal;
    onLine?: (s: string) => void;
    limit?: number;
  } = {},
): Promise<Result> {
  opts.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: opts.env,
      detached: process.platform !== 'win32',
      stdio: 'pipe',
    });
    let out = '',
      err = '',
      pending = '',
      fault: Error | undefined,
      bytes = 0;
    function kill(e: Error) {
      fault ??= e;
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      }
    }
    const abort = () => kill(Error('Interrupted'));
    opts.signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(
      () => kill(new CommandTimeout(bin + ' timed out')),
      opts.ms ?? 60000,
    );
    function buffer(s: string) {
      bytes += Buffer.byteLength(s);
      if (bytes > (opts.limit ?? 4_000_000)) {
        kill(Error(bin + ' output limit exceeded'));
        return false;
      }
      return true;
    }
    child.stdout.setEncoding('utf8').on('data', (s: string) => {
      if (!buffer(s)) return;
      out += s;
      if (opts.onLine) {
        pending += s;
        const lines = pending.split('\n');
        pending = lines.pop()!;
        try {
          for (const line of lines) if (line) opts.onLine(line);
        } catch (e) {
          kill(e as Error);
        }
      }
    });
    child.stderr.setEncoding('utf8').on('data', (s: string) => {
      if (buffer(s)) err += s;
    });
    child.stdin.on('error', () => {});
    child.stdin.end(opts.input);
    child.on('error', (e: NodeJS.ErrnoException) => {
      fault ??= ['ENOENT', 'EACCES'].includes(e.code ?? '')
        ? new Infrastructure('Cannot start ' + bin + ': ' + e.message)
        : e;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', abort);
      if (!fault && pending && opts.onLine) {
        try { opts.onLine(pending); } catch (e) { fault = e as Error; }
      }
      if (fault instanceof CommandTimeout) {
        fault.out = out;
        fault.err = err;
      }
      if (fault) reject(fault);
      else resolve({ code: code ?? 128, out, err });
    });
  });
}
export function success(r: Result, what: string) {
  if (r.code)
    throw Error(
      what + ' exited ' + r.code + ': ' + (r.err || r.out).slice(-3000),
    );
  return r.out.trim();
}
