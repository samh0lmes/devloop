import { createHash } from 'node:crypto';
import { browserQA, browserQAPassed, outstandingVerification } from './browser-evidence.ts';
import { verificationMode } from './decisions.ts';
import { redact } from './redact.ts';
import type { Run } from './state.ts';

function line(value: string, max = 260) {
  const cleaned = redact(value).replace(/\s+/g, ' ').trim();
  const excerpt = cleaned.length > max ? cleaned.slice(0, max - 1).trimEnd() + '…' : cleaned;
  return excerpt.replace(/[\\`*_\[\]]/g, '\\$&').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
const list = (items: string[]) => items.map((item) => '- ' + item).join('\n');
const unique = (items: string[]) => [...new Set(items.filter(Boolean))];
function shortAction(value: string) {
  const sentences = value.match(/^.+?[.!?](?=\s|$)/u);
  return line(sentences?.[0] ?? value, 240);
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 16);

function link(value?: string) {
  try {
    const url = new URL(value ?? '');
    if (url.protocol === 'https:' && !url.username && !url.password && redact(url.href) === url.href)
      return '<' + url.href + '>';
  } catch { /* Work can originate from a local task. */ }
}

function checklist(r: Run) {
  const evidence = browserQA(r);
  const items = new Map<string, string>();
  const scenarios = new Map(evidence?.scenarios.map((scenario) => [scenario.id, scenario]));
  for (const scenario of scenarios.values()) {
    if (scenario.status !== 'passed')
      items.set(scenario.id, shortAction(scenario.steps) + ' Expected: ' + shortAction(scenario.expected));
  }
  if (!evidence && r.p && !r.p.browser)
    for (const scenario of r.review?.browserScenarios ?? [])
      items.set(scenario.id, shortAction(scenario.steps) + ' Expected: ' + shortAction(scenario.expected));
  for (const item of r.review?.manualQA ?? [])
    items.set(item.id, line(item.action, 340) + ' Expected: ' + line(item.expected, 220));
  if (!items.size) {
    for (const item of r.review?.humanQA ?? []) {
      if (!/^exercise (?:the )?acceptance criteria/i.test(item))
        items.set(item, line(item, 350));
    }
  }
  return [...items].slice(0, 8).map(([id, description]) =>
    '- [ ] ' + description + ' <!-- devloop-check:' + hash(id) + ':' + hash(description) + ' -->',
  ).join('\n');
}

function commandLabel(argv: string[]) {
  const text = redact(argv.map((arg) => /\s/.test(arg) ? JSON.stringify(arg) : arg).join(' '));
  const excerpt = text.length > 180 ? text.slice(0, 177) + '…' : text;
  return ' (' + '`' + excerpt.replaceAll('`', 'ꞌ').replace(/[\r\n]/g, ' ') + '`' + ')';
}

function sections(r: Run, earlyDraft: boolean) {
  const entries = new Map<string, string>();
  const template = r.p?.prFormat === 'template';
  let testing = false;
  const put = (key: string, title: string, content: string) => {
    if (!template) return entries.set(key, '## ' + title + '\n\n' + content);
    const level = key === 'summary' ? '### Description' : key === 'reason' ? '### Reason/Reference' : '#### ' + title;
    const lead = key === 'summary' || key === 'reason' || testing ? '' : '### Testing\n\n';
    if (lead) testing = true;
    return entries.set(key, lead + level + '\n\n' + content);
  };
  const ticket = link(r.ticket?.url);
  const proposed = earlyDraft ? undefined : r.review?.prSummary;
  const summary = proposed?.length ? proposed : [r.ticket?.title ?? r.summary?.summary ?? r.key];
  put('summary', 'Summary', [
    ticket ? '[' + line(r.key ?? r.ticket?.identifier ?? 'Issue') + '](' + ticket + ')' : line(r.ticket?.title ?? r.key),
    list(summary.slice(0, 4).map((item) => line(item))),
  ].join('\n\n'));

  if (template)
    put('reason', 'Reason/Reference', ticket
      ? 'Implements [' + line(r.key ?? r.ticket?.identifier ?? 'Issue') + '](' + ticket + ')' +
        (r.ticket?.title ? ': ' + line(r.ticket.title) : '.')
      : line(r.ticket?.title ?? r.key));

  if (earlyDraft) {
    put('verification', 'Verification',
      'Draft revision `' + line(r.head ?? '') + '`. Independent review and verification are pending.');
    return entries;
  }

  const evidence = browserQA(r);
  const browserPassed = browserQAPassed(r);
  const qa = r.head && r.qaArtifacts?.head === r.head ? r.qaArtifacts : undefined;
  if (evidence) {
    const images = (qa?.images ?? []).filter((image) => link(image.url));
    const imageIssues = unique([
      ...qa?.issues ?? [],
      ...qa?.uploadIssues ?? [],
      ...(!images.length && !qa?.issues.length && !qa?.uploadIssues?.length
        ? [qa?.images.length ? 'Screenshots are saved in DevLoop and have not been published.'
          : evidence.attempted ? 'No eligible screenshot was captured. See the browser results for setup or execution errors.' : 'No screenshot was captured because browser execution did not run.']
        : []),
    ]);
    // The external browser runner captures no screenshots, so an empty section would only repeat that.
    if (!r.p?.browser?.external || images.length || qa?.issues.length || qa?.uploadIssues?.length) put('screenshots', 'Screenshots', [
      ...images.map(({ label, url }) => '**' + line(label) + '**\n\n![' + line(label) + '](' + link(url) + ')'),
      ...(imageIssues.length ? [list(imageIssues.map((issue) => line(issue)))] : []),
    ].join('\n\n'));

    const count = (status: string) => evidence.scenarios.filter((scenario) => scenario.status === status).length;
    const counts = ['passed', 'failed', 'blocked', 'unverified'].map((status) => count(status) + ' ' + status).join(' · ');
    const groups = new Map<string, string[]>();
    for (const scenario of evidence.scenarios) {
      if (!scenario.observed) continue;
      const observation = scenario.observed.startsWith('Deferred: ')
        ? 'Prerequisites are listed under Known issues / blockers.'
        : line(scenario.observed, 240);
      const key = scenario.status + ' · ' + observation;
      groups.set(key, [...groups.get(key) ?? [], line(scenario.id, 70)]);
    }
    const observations = [...groups].sort(([a], [b]) => Number(a.startsWith('passed')) - Number(b.startsWith('passed')));
    const displayed = observations.slice(0, 8).map(([detail, ids]) =>
      ids.slice(0, 4).join(', ') + (ids.length > 4 ? ' and ' + (ids.length - 4) + ' more' : '') + ' — ' + detail,
    );
    if (observations.length > displayed.length) displayed.push('Additional observations are in the DevLoop run details.');
    for (const issue of evidence.issues.slice(0, 2)) displayed.push(line(issue));
    put('browser', 'Browser QA results', [
      '**' + counts + '**',
      browserPassed ? 'All required browser scenarios passed on this revision.'
        : 'Required browser scenarios remain unverified. DevLoop retains the scenario-level evidence for this run.',
      ...(displayed.length ? [list(displayed)] : []),
    ].join('\n\n'));
  } else {
    put('browser', 'Browser QA results', !r.p || r.p.browser
      ? 'Browser QA did not apply to this change.'
      : 'Browser QA is not configured for this project. Proposed scenarios are in the manual QA checklist.');
  }

  const manual = checklist(r);
  if (manual) put('manual', 'Manual QA checklist', manual);

  const exact = !!r.head && r.verified === r.head;
  const checks = exact ? r.checks ?? [] : [];
  const ci = r.head && r.ci?.head === r.head ? r.ci : undefined;
  const ciLink = link(ci?.url);
  put('verification', 'Verification', [
    r.head ? (exact ? 'Tested revision ' : 'Target revision ') + '`' + line(r.head) + '`.' : 'No tested revision recorded.',
    list([
      ...(r.approval === r.head && r.head ? ['Static review — ' + (r.review?.summary && r.review.summary.length <= 160 ? line(r.review.summary) : 'approved')] : []),
      ...checks.filter(({ name }) => !['Browser QA', 'Independent browser QA'].includes(name)).map((check) => {
        const status = check.exit === 0 ? 'passed' : check.exit === null ? check.status ?? 'unverified' : 'failed, exit ' + check.exit;
        const argv = check.command ?? r.p?.checks.find(({ name }) => name === check.name)?.argv;
        return line(check.name) + ' — ' + status + (argv ? commandLabel(argv) : '');
      }),
      ...(ciLink ? ['[GitHub Actions](' + ciLink + ') — ' + line(ci?.conclusion ?? 'pending')] : []),
    ]),
  ].filter(Boolean).join('\n\n'));

  const outstanding = outstandingVerification(r);
  const issues = unique([
    ...(evidence && !browserPassed ? ['Merge blocker — required browser evidence is incomplete.'] : []),
    ...(r.p?.github.workflow && ci?.conclusion !== 'success' ? ['Merge blocker — required GitHub Actions workflow has not passed on this revision.'] : []),
    ...(checks.some(({ status }) => status === 'blocked') ? ['Merge blocker — a configured verification command could not start.'] : []),
    ...outstanding.map((entry) => {
      const mode = verificationMode(r, entry);
      return (mode === 'runner' ? 'Runner setup' : mode === 'provider' ? 'Provider setup' : 'Deferred verification') + ' — ' + line(entry.description);
    }),
    ...(r.dependencies ?? []).filter(({ scope }) => scope !== 'verification')
      .map(({ description }) => 'Dependency — ' + line(description)),
    ...(r.summary?.limitations ?? []).filter((item) =>
      !/\b(?:browser scenarios?|browser runner|verification runner|tests? passed|checks? passed|syntax checks?|sandbox evidence|browser qa|tests? (?:were |was )?not run|no shell)\b/i.test(item))
      .map((item) => 'Implementation limitation — ' + line(item)),
    ...(r.review?.findings ?? []).filter(({ kind }) => kind !== 'dependency')
      .map(({ file, explanation }) => 'Review finding — ' + line(file + ' · ' + explanation)),
  ]);
  if (issues.length) put('issues', 'Known issues / blockers', list(issues.slice(0, 10)));
  return entries;
}

const section = (key: string, content: string) =>
  '<!-- devloop-section:' + key + ':' + hash(content) + ' -->\n' + content + '\n<!-- /devloop-section:' + key + ' -->';

export function body(r: Run, earlyDraft = false) {
  return ['<!-- devloop-run:' + r.id + ' -->',
    ...[...sections(r, earlyDraft)].map(([key, value]) => section(key, value)),
  ].join('\n\n');
}

const task = /^- \[([ xX])\] (.+) <!-- devloop-check:([\da-f]+):([\da-f]+) -->$/;
function updateChecklist(previous: string, next: string) {
  const oldLines = previous.split('\n');
  const nextItems = new Map(next.split('\n').flatMap((text) => {
    const match = task.exec(text);
    return match ? [[match[3], text] as const] : [];
  }));
  const kept = oldLines.flatMap((text) => {
    const match = task.exec(text);
    if (!match) return [text];
    const [, checked, description, id, checksum] = match;
    const replacement = nextItems.get(id);
    nextItems.delete(id);
    if (hash(description) !== checksum || checked.toLowerCase() === 'x') return [text];
    return replacement ? [replacement] : [];
  });
  return [...kept, ...nextItems.values()].join('\n').trimEnd();
}

export function updatePRBody(r: Run, existing: string, earlyDraft = false) {
  const generated = sections(r, earlyDraft);
  const blocks = /<!-- devloop-section:([a-z]+):([\da-f]+) -->\n([\s\S]*?)\n<!-- \/devloop-section:\1 -->/g;
  const matches = [...existing.matchAll(blocks)];
  if (!matches.length) {
    const marker = '<!-- devloop-run:' + r.id + ' -->';
    const previous = existing.replace(marker, '').trim();
    return body(r, earlyDraft) + (previous ? '\n\n<details>\n<summary>Previous PR description</summary>\n\n' + previous + '\n\n</details>' : '');
  }
  const order = [...generated.keys()];
  return existing.replace(blocks, (block, key: string, checksum: string, previous: string) => {
    const next = generated.get(key);
    generated.delete(key);
    const additions = [...generated].filter(([name]) =>
      order.indexOf(name) < order.indexOf(key) && !matches.some((match) => match[1] === name),
    );
    const prefix = additions.map(([name, content]) => {
      generated.delete(name);
      return section(name, content) + '\n\n';
    }).join('');
    if (key === 'manual' && !earlyDraft) {
      const checklist = updateChecklist(previous, next ?? '');
      return prefix + (next || /^- \[[ xX]\] /m.test(checklist) ? section(key, checklist) : '');
    }
    if (key === 'manual') return prefix + block;
    return prefix + (hash(previous) === checksum ? next ? section(key, next) : '' : block);
  }).trimEnd() + (generated.size ? '\n\n' + [...generated].map(([key, value]) => section(key, value)).join('\n\n') : '');
}
