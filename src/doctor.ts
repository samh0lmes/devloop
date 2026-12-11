import type { Run } from './state.ts';
import { command, success } from './proc.ts';
import { checkRepo } from './git.ts';
import { identity } from './github.ts';
import { accessSync } from 'node:fs';
import { agentProvider } from './config.ts';
export async function doctor(r: Run) {
  const s = AbortSignal.timeout(30000);
  const probes: Record<string, () => unknown> = {
    'Local repository': () => checkRepo(r, s),
    'GitHub account': () => identity(r, s),
    'Linear credential reference': () => {
      if (!process.env[r.p.linear.authEnv])
        throw Error('Missing ' + r.p.linear.authEnv);
    },
    'Local runner image': async () => {
      success(
        await command(
          'docker',
          ['image', 'inspect', '--format', '{{.Id}}', r.p.image],
          { signal: s },
        ),
        'docker image inspect',
      );
    },
  };
  const selected = [r.models.implementation, r.models.review, r.models.remediation,
    r.qaAgent ? r.models.qa : undefined];
  if (selected.some((m) => m && agentProvider(m) === 'codex'))
    probes['Codex credential reference'] = () => {
      const auth = r.p.codex;
      if (!auth) throw Error('Missing Codex credential configuration');
      if ('authFile' in auth) accessSync(auth.authFile);
      else if (!process.env[auth.apiKeyEnv]) throw Error('Missing ' + auth.apiKeyEnv);
    };
  if (selected.some((m) => m && agentProvider(m) === 'claude'))
    probes['Claude Code credential reference'] = () => {
      const auth = r.p.claude;
      if (!auth || !process.env[auth.apiKeyEnv])
        throw Error('Missing Claude Code API key reference');
    };
  const rows = await Promise.all(
    Object.entries(probes).map(async ([name, probe]) => {
      try {
        await probe();
        return { name, ok: true };
      } catch (e) {
        return { name, ok: false, detail: (e as Error).message };
      }
    }),
  );
  return rows;
}
