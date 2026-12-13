import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright-core';
import { configSchema, example, resolveModels } from '../src/config.ts';
import { newRun, Store } from '../src/state.ts';
import { startWorkspace, stopWorkspace, workspacePath, workspaceReady, workspaceURL } from '../src/workspace.ts';

const image = process.env.DEVLOOP_TEST_WORKSPACE_IMAGE;
const redis = process.env.DEVLOOP_TEST_WORKSPACE_REDIS;

test('two worktree apps keep isolated service instances and survive reopening state', {
  skip: !image || !redis,
}, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'devloop-workspaces-')));
  const cfg = configSchema.parse(example), p = cfg.projects.demo;
  p.image = image!;
  p.development = {
    port: 3000, readyPath: '/health',
    services: [{ image: redis!, port: 6379 }],
    start: ['node', '-e', `
      const { createServer } = require('node:http');
      const { createConnection } = require('node:net');
      const { readFileSync, writeFileSync } = require('node:fs');
      const value = readFileSync('ticket.txt', 'utf8');
      writeFileSync(process.env.DEVLOOP_WORKSPACE_DIR + '/startup.txt', value);
      const db = createConnection(6379, '127.0.0.1');
      db.write('INCR workspace-count\\r\\n');
      db.once('data', (count) => {
        db.end();
        createServer((req, res) => res.end(JSON.stringify({ value, count: count.toString().trim(),
          origin: process.env.DEVLOOP_APP_URL }))).listen(3000, '0.0.0.0');
      });
    `],
  };
  let db = new Store(join(root, 'demo'));
  const runs = ['DEMO-42', 'DEMO-43'].map((key) => {
    const r = newRun(root, 'demo', key, p, resolveModels(cfg, p, {}), cfg.limits);
    const path = join(r.dir, 'work');
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, '.git'), 'private fixture metadata');
    writeFileSync(join(path, 'ticket.txt'), key);
    r.head = key;
    return r;
  });
  try {
    const results = await Promise.allSettled(runs.map(async (r) => {
      const url = await startWorkspace(r, workspacePath(r, db.path), AbortSignal.timeout(90000));
      db.save(r, 'workspace_started');
      return url;
    }));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    const urls = runs.map(workspaceURL);
    assert.notEqual(urls[0], urls[1]);
    for (const [i, url] of urls.entries()) {
      const response = await fetch(url!);
      assert.deepEqual(await response.json(), { value: runs[i].key, count: ':1', origin: url });
    }
    if (process.env.DEVLOOP_TEST_CHROMIUM) {
      const browser = await chromium.launch({ executablePath: process.env.DEVLOOP_TEST_CHROMIUM });
      try {
        const tabs = await Promise.all(urls.map(async (url, i) => {
          const page = await browser.newPage();
          await page.goto(url!);
          assert.match(await page.locator('body').innerText(), new RegExp(runs[i].key));
          return page;
        }));
        await tabs[0].bringToFront();
        await tabs[1].bringToFront();
      } finally {
        await browser.close();
      }
    }
    db.db.close();
    db = new Store(join(root, 'demo'));
    const [first, second] = runs.map(({ key }) => db.load(key)!);
    assert.equal(await workspaceReady(first), true);
    assert.equal(await workspaceReady(second), true);
    assert.equal(await startWorkspace(second, workspacePath(second, db.path), AbortSignal.timeout(10000)), urls[1]);
    await stopWorkspace(first);
    assert.equal(await workspaceReady(second), true);
    await assert.rejects(fetch(urls[0]!));
    const restarted = await startWorkspace(first, workspacePath(first, db.path), AbortSignal.timeout(90000));
    const response = await fetch(restarted);
    assert.equal((await response.json()).count, ':1');
  } finally {
    await Promise.allSettled(runs.map((r) => stopWorkspace(r)));
    db.db.close();
    rmSync(root, { force: true, recursive: true });
  }
});
