import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect } from 'node:net';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const config = JSON.parse(process.argv[2]) as { services: number[]; prepare: string[][]; start: string[] };
let child: ReturnType<typeof spawn> | undefined;
for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.on(signal, () => child ? child.kill(signal) : process.exit(1));

async function run(argv: string[], env: NodeJS.ProcessEnv) {
  child = spawn(argv[0], argv.slice(1), { env, stdio: 'inherit' });
  const [code] = await once(child, 'exit');
  child = undefined;
  return code === 0;
}

async function main() {
  let origin = '';
  const deadline = Date.now() + 90000;
  while (!origin && Date.now() < deadline) {
    origin = await readFile('/devloop-preview/origin', 'utf8').catch(() => '');
    if (!origin) await delay(200);
  }
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d*$/.test(origin))
    throw Error('The workspace host port could not be allocated.');
  for (const port of config.services) {
    let ready = false;
    while (!ready && Date.now() < deadline) {
      ready = await new Promise<boolean>((resolve) => {
        const socket = connect({ host: '127.0.0.1', port });
        socket.setTimeout(1000, () => socket.destroy());
        socket.once('error', () => socket.destroy());
        socket.once('close', () => resolve(false));
        socket.once('connect', () => { resolve(true); socket.destroy(); });
      });
      if (!ready) await delay(250);
    }
    if (!ready) throw Error('Workspace service did not listen on loopback port ' + port);
  }
  const env = { ...process.env, DEVLOOP_APP_URL: origin };
  for (const command of config.prepare)
    if (!await run(command, env)) throw Error('Workspace preparation failed in ' + command[0]);
  if (!await run(config.start, env)) throw Error('Workspace application exited unsuccessfully.');
}

main().catch((e) => { console.error(e.message); process.exitCode = 1; });
