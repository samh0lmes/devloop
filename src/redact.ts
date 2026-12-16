import type { Project } from './config.ts';

const secrets = new Set<string>();
export function protectSecret(value?: string) {
  if (value && value.length >= 4) {
    secrets.add(value);
    secrets.add(encodeURIComponent(value));
  }
}

export function protectProject(p: Project) {
  const refs = [
    p.linear?.authEnv,
    p.github.tokenEnv,
    p.codex && 'apiKeyEnv' in p.codex ? p.codex.apiKeyEnv : undefined,
    p.claude?.apiKeyEnv,
  ];
  for (const ref of refs) if (ref) protectSecret(process.env[ref]);
  const login = p.browser?.external?.login;
  protectSecret(login?.defaults?.password);
  if (login) protectSecret(process.env[login.password]);
  for (const refs of [p.development?.env, ...p.development?.services?.map(s => s.env) ?? [],
    p.browser?.external?.hostEnv, ...p.checks.map(c => c.hostEnv)])
    for (const ref of Object.values(refs ?? {})) protectSecret(process.env[ref]);
  const isolated = p.browser?.isolated;
  for (const env of [p.checkEnv, isolated?.env, ...(isolated?.services.map((service) => service.env) ?? [])]) {
    for (const [name, ref] of Object.entries(env ?? {})) {
      if (/URL|URI|PASS|TOKEN|KEY|SECRET/i.test(name)) protectSecret(process.env[ref]);
    }
  }
}

export function redact(text: string) {
  for (const secret of [...secrets].sort((a, b) => b.length - a.length))
    text = text.replaceAll(secret, '[redacted]');
  return text
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:sk-ant-|sk-proj-|lin_api_)[A-Za-z0-9_-]{20,})\b/g, '[redacted]')
    .replace(/\b((?:https?|postgres(?:ql)?|rediss?):\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[redacted]@')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[redacted]');
}

export const privateJSON = (value: unknown, space?: number) =>
  JSON.stringify(value, (_key, v) => typeof v === 'string' ? redact(v) : v, space);
