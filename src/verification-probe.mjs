import { accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import { connect, createServer } from 'node:net';
import { spawnSync } from 'node:child_process';

const spec = JSON.parse(process.argv[1]);
function installed(name) {
  return process.env.PATH.split(':').some((dir) => {
    try {
      accessSync(join(dir, name), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}
async function checkService(name) {
  const value = process.env[name];
  if (!value || !/^(postgres(ql)?|rediss?):\/\//i.test(value)) return;
  const url = new URL(value);
  // Socket-based URLs omit the hostname. libpq handles those when available.
  const pg = url.protocol.startsWith('postgres');
  if (pg && installed('psql')) {
    const p = spawnSync('psql', ['-XAt', '-w', '-d', value, '-c', 'SELECT 1'], {
      env: { ...process.env, PGCONNECT_TIMEOUT: '4' },
      stdio: 'ignore',
      timeout: 6000,
    });
    if (p.status !== 0)
      throw Error(name + ' failed the PostgreSQL SELECT 1 probe');
  } else if (url.hostname) {
    await new Promise((resolve, reject) => {
      const socket = connect({
        host: url.hostname.replace(/^\[|\]$/g, ''),
        port: Number(url.port || (pg ? 5432 : 6379)),
      });
      socket.setTimeout(4000, () => socket.destroy(Error('timeout')));
      socket.once('error', () =>
        reject(Error(name + ' failed the TCP reachability probe')),
      );
      socket.once('connect', () => {
        socket.destroy();
        resolve();
      });
    });
  }
}
try {
  for (const name of spec.bins)
    if (!installed(name))
      throw Error('Missing verification executable ' + name);
  for (const name of spec.env) await checkService(name);
  if (spec.browser)
    await new Promise((resolve, reject) => {
      const server = createServer((socket) => socket.end());
      server.once('error', () =>
        reject(Error('Browser runner cannot listen on loopback')),
      );
      server.listen(0, '127.0.0.1', () => {
        const socket = connect(server.address().port, '127.0.0.1');
        socket.setTimeout(3000, () => socket.destroy(Error('timeout')));
        socket.once('error', () => {
          server.close();
          reject(Error('Browser runner cannot connect to loopback'));
        });
        socket.once('connect', () => {
          socket.destroy();
          server.close(resolve);
        });
      });
    });
} catch (error) {
  console.error(
    error instanceof TypeError
      ? 'Invalid service URL in verification environment'
      : error.message,
  );
  process.exitCode = 1;
}
