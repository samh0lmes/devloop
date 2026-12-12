import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { command } from '../src/proc.ts';
const chrome = process.env.DEVLOOP_TEST_CHROMIUM ?? '/usr/bin/chromium';
const playwright = createRequire(import.meta.url).resolve('playwright-core');
const worker = fileURLToPath(new URL('../src/browser-worker.ts', import.meta.url));

test('browser worker distinguishes a launched app exiting from an unavailable runner', async () => {
  const run = (start: string[][], readyUrl?: string) => command(
    process.execPath,
    [worker, JSON.stringify({ start, readyUrl, flows: [] })],
    { ms: 5000 },
  );
  const url = 'http://127.0.0.1:1';
  const crash = await run([[process.execPath, '-e', 'process.exit(7)']], url);
  assert.equal(crash.code, 1, crash.err);
  assert.match(crash.err, /exited during browser QA \(exit 7\)/);
  const unavailable = await run([['/missing-fixture-executable']], url);
  assert.equal(unavailable.code, 125);
  const invalid = await run([[process.execPath, '-e', '']], 'https://example.invalid');
  assert.equal(invalid.code, 125);
  assert.match(invalid.err, /must use loopback/);
});

test('browser setup waits for loopback services and shares the flow environment', async (t) => {
  const service = createServer((socket) => socket.end()).listen(0, '127.0.0.1');
  await once(service, 'listening');
  t.after(() => service.close());
  const { port } = service.address() as { port: number };
  const dir = mkdtempSync(join(tmpdir(), 'devloop-browser-prepare-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = await command(process.execPath, [worker, JSON.stringify({
    servicePorts: [port],
    prepare: [[process.execPath, '-e',
      'require("fs").writeFileSync("prepared",process.env.DEVLOOP_QA_SCENARIOS)']],
    start: [],
    flows: [[process.execPath, '-e',
      'require("assert").strictEqual(require("fs").readFileSync("prepared","utf8"),process.env.DEVLOOP_QA_SCENARIOS)']],
    scenarios: [{ id: 'fixture' }],
  })], { cwd: dir, ms: 10000 });
  assert.equal(run.code, 0, run.err);
});

test(
  'browser worker waits for the local app, runs a real Chromium check and reports failures',
  {
    skip: !existsSync(chrome) || spawnSync(chrome, ['--version']).status !== 0,
  },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'devloop-browser-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const socket = createServer().listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const { port } = socket.address() as { port: number };
    socket.close();
    await once(socket, 'close');
    const url = 'http://127.0.0.1:' + port;
    writeFileSync(
      join(dir, 'app.cjs'),
      "require('http').createServer((req,res)=>res.writeHead(200,{'Content-Type':'text/html'}).end('<main></main><script>document.querySelector(\"main\").textContent=40+2</script>')).listen(" +
        port +
        ",'127.0.0.1')",
    );
    writeFileSync(
      join(dir, 'flow.cjs'),
      `const {chromium}=require(${JSON.stringify(playwright)});(async()=>{const browser=await chromium.launch({executablePath:${JSON.stringify(chrome)},args:['--no-sandbox','--disable-dev-shm-usage','--disable-gpu']});try{const page=await browser.newPage();await page.goto(process.argv[2]);require('assert').equal(await page.locator('main').innerText(),'42');}finally{await browser.close();}})().catch(e=>{console.error(e);process.exit(1);});`,
    );
    const run = (flows: string[][]) =>
      command(
        process.execPath,
        [
          worker,
          JSON.stringify({
            start: [[process.execPath, 'app.cjs']],
            readyUrl: url,
            flows,
          }),
        ],
        { cwd: dir, ms: 20000 },
      );
    const passed = await run([[process.execPath, 'flow.cjs', url]]);
    assert.equal(passed.code, 0, passed.err);
    const failed = await run([[process.execPath, '-e', 'process.exit(1)']]);
    assert.equal(failed.code, 1);
  },
);
