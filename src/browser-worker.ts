import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import type { BrowserScenario } from './contract.ts';

// Startup and browser processes share one container and one network namespace.
const cfg = JSON.parse(process.argv[2]) as {
  start: string[][];
  prepare?: string[][];
  servicePorts?: number[];
  flows: string[][];
  readyUrl?: string;
  scenarios?: BrowserScenario[];
};
async function waitForService(port: number) {
  const until = Date.now() + 90000;
  do {
    const ready = await new Promise<boolean>((resolve) => {
      const socket = connect({ host: '127.0.0.1', port });
      socket.setTimeout(1000, () => socket.destroy());
      socket.once('error', () => socket.destroy());
      socket.once('close', () => resolve(false));
      socket.once('connect', () => {
        resolve(true);
        socket.destroy();
      });
    });
    if (ready) return;
    await wait(250);
  } while (Date.now() < until);
  throw Error('Browser service did not come up on loopback port ' + port);
}
async function run() {
  let url: URL | undefined;
  if (cfg.start.length) {
    if (!cfg.readyUrl) throw Error('Set browser.readyUrl for application startup');
    url = new URL(cfg.readyUrl);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    )
      throw Error('Browser readiness URL must use loopback');
  }
  const env = {
    ...process.env,
    DEVLOOP_QA_SCENARIOS: JSON.stringify(cfg.scenarios ?? []),
  };
  await Promise.all((cfg.servicePorts ?? []).map(waitForService));
  for (const [bin, ...args] of cfg.prepare ?? []) {
    const child = spawn(bin, args, { stdio: ['inherit', process.stderr, 'inherit'], env });
    const [code, signal] = await once(child, 'close');
    if (code !== 0) throw Error('Browser setup command ' + bin + ' failed (' + (signal ?? 'exit ' + code) + ')');
  }
  const servers = cfg.start.map(([bin, ...args]) =>
    spawn(bin, args, { stdio: ['inherit', process.stderr, 'inherit'], env }),
  );
  const serverExit = servers.map((child, index) =>
    once(child, 'close').then(([code, signal]) => {
      console.error(
        'Application command ' + cfg.start[index][0] + ' exited during browser QA (' +
          (signal ?? 'exit ' + code) + ')',
      );
      return 1;
    }),
  );
  let flow: ReturnType<typeof spawn> | undefined;
  async function exercise() {
    if (url) {
      const until = Date.now() + 90000;
      for (;;) {
        const response = await fetch(url, {
          signal: AbortSignal.timeout(1500),
          redirect: 'manual',
        }).catch(() => undefined);
        if (response && response.status >= 200 && response.status < 400) {
          await response.body?.cancel();
          break;
        }
        await response?.body?.cancel();
        if (Date.now() >= until) {
          if (response && response.status >= 500) {
            console.error('Application readiness returned HTTP ' + response.status);
            return 1;
          }
          throw Error('App did not become ready');
        }
        await wait(300);
      }
    }
    for (const [bin, ...args] of cfg.flows) {
      flow = spawn(bin, args, { stdio: 'inherit', env });
      const [code] = await once(flow, 'close');
      flow = undefined;
      if (code !== 0) return 1;
    }
    return 0;
  }
  try {
    return await Promise.race([exercise(), ...serverExit]);
  } finally {
    flow?.kill();
    for (const server of servers) server.kill();
  }
}
run()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(e.message);
    process.exit(125);
  });
