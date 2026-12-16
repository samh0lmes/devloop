import { accessSync, constants, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { z } from 'zod';
import type { Run } from './state.ts';
import { command, success } from './proc.ts';
import { checkRepo, hostEnv } from './git.ts';
import { gh, identity } from './github.ts';
import { agentProvider, liveLoginDefaults, loginCredential, missingLoginMessage } from './config.ts';
import { agentStatus, codexMcp, runAgent, type Provider } from './agent.ts';
import { checkedTicket, ticketContextSchema, ticketPrompt } from './linear.ts';

export function installed() {
  return (['codex', 'claude'] as const).filter((provider) =>
    (process.env.PATH ?? '').split(delimiter).some((dir) => {
      try { accessSync(join(dir, provider), constants.X_OK); return true; }
      catch { return false; }
    }));
}

type Row = { name: string; ok: boolean; status: string; detail?: string; installed?: boolean; authenticated?: boolean };
export async function doctor(r: Run, key?: string): Promise<Row[]> {
  const signal = AbortSignal.timeout(60000);
  const scratch = mkdtempSync(join(tmpdir(), 'devloop-doctor-'));
  try {
    const rows: Promise<Row>[] = [];
    const check = (name: string, fn: () => Promise<unknown>) => rows.push((async () => {
      try { await fn(); return { name, ok: true, status: 'operational' }; }
      catch (e) { return { name, ok: false, status: 'unavailable', detail: (e as Error).message }; }
    })());
    check('Local repository', () => checkRepo(r, signal));
    check('GitHub repository access', async () => {
      await identity(r, signal);
      await gh(r, ['repo', 'view', r.p.github.repo, '--json', 'nameWithOwner'], signal);
    });
    check('Verification image', async () => {
      success(await command('docker', ['image', 'inspect', '--format', '{{.Id}}', r.p.image],
        { signal, env: hostEnv() }), 'docker image inspect');
    });
    const models = [r.models.implementation, r.models.review, r.models.remediation, r.qaAgent ? r.models.qa : undefined];
    const providers = new Map<Provider, (typeof r.models)['implementation']>();
    for (const model of models) if (model && !providers.has(agentProvider(model))) providers.set(agentProvider(model), model);
    for (const [provider, model] of providers) {
      rows.push((async () => {
        const name = provider + ' headless execution';
        let installed = false;
        let authenticated = false;
        try {
          const state = await agentStatus(provider, scratch, signal);
          ({ installed, authenticated } = state);
          if (!installed || (!authenticated && !state.enterprise))
            return { name, installed, authenticated, ok: false, status: installed ? 'sign-in required' : 'missing', detail: state.detail };
          await runAgent({
            model, role: 'probe', cwd: scratch, signal, timeout: 45000,
            prompt: 'Return {"ok":true}. Do not use any tools.',
            schema: z.strictObject({ ok: z.literal(true) }),
          });
          return { name, installed, authenticated: true, ok: true, status: 'operational' };
        } catch (e) {
          return { name, installed, authenticated, ok: false, status: 'unavailable', detail: (e as Error).message };
        }
      })());
    }
    const provider = agentProvider(r.models.implementation);
    const server = r.p.linear.mcp ?? 'linear';
    const name = 'Linear MCP (' + provider + ')';
    if (key) {
      check(name, async () => {
        const result = await runAgent({ model: r.models.implementation, role: 'ticket', cwd: scratch,
          prompt: ticketPrompt(key), schema: ticketContextSchema, linearMcp: server, signal, timeout: 45000 });
        checkedTicket(r.p, key, result.value, result.calls);
      });
    } else if (r.p.linear.prefixes.length || r.p.linear.workspace || r.p.linear.teamIds?.length) {
      rows.push((async () => {
        if (provider === 'codex' && installed().includes('codex')) {
          try {
            if (!(await codexMcp(scratch, signal)).some((item) => item.enabled && item.name === server))
              return { name, ok: true, status: 'not configured', detail: 'Ticket runs need the ' + server + ' server. Verify with --linear-ticket.' };
          } catch { /* CLI status is shown separately */ }
        }
        return { name, ok: true, status: 'unverified', detail: 'Pass --linear-ticket with a ticket you can read to verify headless access.' };
      })());
    }
    if (r.p.browser?.external) {
      check('External browser QA prerequisites', async () => {
        const external = r.p.browser!.external!;
        const problems: string[] = [];
        if (!external.remoteRevision) problems.push('Configure an independent remoteRevision probe.');
        if ((r.models.qa ?? r.models.implementation).provider !== 'claude') problems.push('the Claude provider is required');
        for (const field of external.login ? (['email', 'password'] as const) : [])
          if (!loginCredential(external.login!, field, r.project)) problems.push(missingLoginMessage(external.login!, field, r.project));
        if (liveLoginDefaults(r.project)?.password) {
          const file = join(process.env.DEVLOOP_HOME ?? join(homedir(), '.devloop'), 'config.json');
          if (((statSync(file, { throwIfNoEntry: false })?.mode ?? 0) & 0o077) !== 0)
            problems.push(file + ' holds a login password and must be owner-only (chmod 600)');
        }
        const chrome = process.platform === 'darwin'
          ? (await command('test', ['-d', '/Applications/Google Chrome.app'], { env: hostEnv(), signal })).code === 0
          : (await command('sh', ['-c', 'command -v google-chrome || command -v chromium'], { env: hostEnv(), signal })).code === 0;
        if (!chrome) problems.push('Google Chrome is not installed');
        for (const bin of [...new Set(['npx', ...external.prepare.map((argv) => argv[0])])]) {
          if ((await command('sh', ['-c', 'command -v "$0"', bin], { env: hostEnv(), signal })).code) problems.push(bin + ' is not on PATH');
        }
        if (problems.length) throw new Error(problems.join('; '));
      });
    } else if (r.p.browser?.flows.length) {
      check('Browser runner prerequisites', async () => {
        const browser = r.p.browser!;
        const probe = readFileSync(new URL('./verification-probe.mjs', import.meta.url), 'utf8');
        const bins = [...(browser.isolated?.prepare ?? []), ...browser.start, ...browser.flows]
          .map((argv) => argv[0]).filter((bin) => !bin.includes('/'));
        success(await command('docker', ['run', '--rm', '--pull=never', '--network=none',
          '--entrypoint', 'node', r.p.image, '--input-type=module', '-e', probe, '--',
          JSON.stringify({ bins: [...new Set(bins)], env: [], browser: !!browser.readyUrl })],
          { signal, env: hostEnv() }), 'Browser runner probe');
      });
    } else {
      rows.push(Promise.resolve({ name: 'Browser QA', ok: true, status: 'not configured',
        detail: 'Configure browser.flows for workflows that require browser verification.' }));
    }
    return await Promise.all(rows);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
