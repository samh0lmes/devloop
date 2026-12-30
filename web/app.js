'use strict';
const $ = (s) => document.querySelector(s);
const panel = $('#panel'),
  body = $('#panel-body');
const modelStages = {
  implementation: 'Implementation',
  review: 'Review',
  remediation: 'Remediation',
  qa: 'Browser QA',
};
const providerLabels = { codex: 'Codex', claude: 'Claude Code' };
const needsInput = (r) =>
  ['awaiting_human_input', 'awaiting_manual_qa', 'paused', 'blocked'].includes(r.status);
const active = (r) => ['running', 'ready'].includes(r.status);
const keyOf = (r) => r.project + '/' + r.ticket;
const fmt = (n) => (n == null ? '—' : Number(n).toLocaleString());
const labels = {
  uncachedPlusOutput: 'Uncached input + output',
  tokens: 'Gross tokens',
  outputTokens: 'Output tokens',
  responsesPerAttempt: 'Responses per implementation attempt',
  reviews: 'Review rounds',
  minutes: 'Active minutes',
  agentTurns: 'Agent launches',
  infraRetries: 'Infrastructure retries',
  commandSeconds: 'Seconds per command',
};
const steps = [
  ['Prepare', ['preflight', 'fetch', 'prepare', 'setup']],
  ['Code', ['implement', 'snapshot', 'draft', 'precheck']],
  ['Review', ['review']],
  ['Tests & QA', ['checks']],
  ['PR & CI', ['publish', 'ci', 'teardown', 'handoff', 'done']],
];
let state,
  refreshId = 0,
  modalId = 0;
const drafts = new Map(),
  cards = new Map(),
  busy = new Set();
function el(tag, cls, content) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (content != null) e.textContent = content;
  return e;
}
function button(label, fn, cls) {
  const b = el('button', cls, label);
  b.type = 'button';
  b.onclick = fn;
  return b;
}
function field(label, input) {
  input.setAttribute('aria-label', label);
  const l = el('label', 'field', label);
  l.append(input);
  return l;
}
function select(values, initial) {
  const s = el('select');
  for (const v of values) s.add(new Option(v, v));
  s.value = initial;
  return s;
}
function githubLink(value, path, label) {
  try {
    const url = new URL(value);
    if (url.origin !== 'https://github.com' || url.username || url.password || !path.test(url.pathname))
      return null;
    const a = el('a', 'button', label);
    a.href = url.href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    return a;
  } catch {
    return null;
  }
}
function renderPR(r) {
  return githubLink(r.pr, /^\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*\/?$/, 'Open PR ↗');
}
function resumeGuidance(r, stop) {
  const advice = r.resumeAdvice ?? (stop && {
    title: 'Continue only with a clear next step',
    detail: 'Increase the limit if you can name the next fix or check. Address missing setup or access before retrying.',
  });
  if (!advice) return;
  const box = el('div', 'resume-advice');
  box.append(el('strong', '', advice.title));
  if (r.findingAttemptStop) textLine(box, 'Suggested fix:', advice.detail);
  else box.append(el('p', 'context', advice.detail));
  const ci = githubLink(advice.ciURL, /^\/[\w.-]+\/[\w.-]+\/actions\/runs\/[1-9]\d*\/?$/, 'Open failing CI ↗');
  if (ci) box.append(ci);
  return box;
}
function nextRunAction(r) {
  if (r.findingAttemptStop) return r.findingAttemptStop.retry
    ? { label: 'Continue', action: 'retry-findings', extra: { confirmed: true } }
    : { label: 'Open workspace' };
  if (r.manualQAContinuation) return {
    label: 'Continue to manual QA', action: 'defer-verification', extra: { confirmed: true },
  };
  if (r.continuation) return {
    label: r.continuation.gaps.length ? 'Add tests and continue' : 'Continue fixing',
    action: 'continue-to-handoff',
    extra: { confirmed: true },
  };
  if (r.recovery?.action === 'extend-fixes') return {
    label: r.recovery.attempts ? 'Raise both limits and resume' : 'Allow one more fix',
    action: r.recovery.action,
    extra: r.recovery.attempts ? { confirmed: true } : {},
  };
  if (r.recovery?.action === 'revalidate-fixes')
    return { label: 'Retry verification', action: r.recovery.action, extra: {} };
  if (r.budgetResume) return {
    label: 'Raise limit and resume',
    action: 'resume',
    extra: { limits: r.budgetResume },
  };
  if (r.question) return { label: 'Answer and resume', action: 'respond', extra: {} };
  if (r.status === 'blocked' && ['checks', 'handoff'].includes(r.stage) && r.reason?.startsWith('Browser QA is unverified'))
    return { label: 'Retry browser QA', action: 'resume', extra: {} };
  return { label: r.status === 'blocked' ? 'Retry this step' : 'Resume run', action: 'resume', extra: {} };
}
function findingDecision(r, close = false) {
  const form = el('form', 'space');
  const direction = el('textarea');
  direction.maxLength = 16000;
  direction.placeholder = 'Leave blank to use the suggested fix';
  const key = keyOf(r);
  const draft = drafts.get(key);
  direction.value = draft?.findingHead === r.head ? draft.text : '';
  direction.oninput = () => drafts.set(key, { findingHead: r.head, text: direction.value });
  const actions = el('div', 'actions');
  const submit = button('Continue', undefined, 'primary');
  submit.type = 'submit';
  actions.append(submit);
  form.append(field('What should Devloop do?', direction), actions);
  form.onsubmit = async (event) => {
    event.preventDefault();
    submit.disabled = true;
    try {
      const response = direction.value.trim() || undefined;
      if (await control(r, 'retry-findings', { confirmed: true, response }, close)) drafts.delete(key);
    } finally {
      submit.disabled = false;
    }
  };
  return form;
}
async function api(path, opts) {
  const res = await fetch(path, opts),
    j = await res.json();
  if (!res.ok) throw Error(j.error || 'Request failed');
  return j;
}
function modal(title) {
  modalId++;
  $('#panel-title').textContent = title;
  $('#panel-msg').textContent = '';
  body.replaceChildren();
  if (!panel.open) panel.showModal();
  return modalId;
}
$('#close').onclick = () => panel.close();
panel.onclose = () => {
  modalId++;
};
function msg(text, error = false) {
  const target = panel.open ? $('#panel-msg') : $('#feedback');
  target.classList.toggle('err', error);
  target.textContent = text;
}
async function control(r, action, extra = {}, close = false) {
  const key = keyOf(r);
  if (busy.has(key)) return;
  busy.add(key);
  try {
    const result = await api('/api/control', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Devloop-Control': '1' },
      body: JSON.stringify({
        action,
        project: r.project,
        ticket: r.ticket,
        version: r.version,
        ...extra,
      }),
    });
    if (action === 'respond') drafts.delete(key);
    if (close && panel.open) panel.close();
    const [message, plan] = action === 'run' ? result.message.split('\nExecution plan ') : [result.message];
    if (plan) {
      const resolved = JSON.parse(plan);
      msg([message, presetLabels[resolved.preset], planSummary(resolved), ...resolved.warnings].join(' · '));
    } else msg(message);
    await refresh();
    return true;
  } catch (e) {
    msg(e.message, true);
    await refresh();
    return false;
  } finally {
    busy.delete(key);
  }
}
function progress(r) {
  const d = el('div', 'stages');
  const index = steps.findIndex(([, names]) => names.includes(r.stage));
  d.setAttribute('aria-label', 'Current stage: ' + r.stage);
  steps.forEach(([label], i) =>
    d.append(
      el(
        'span',
        ['done', 'completed'].includes(r.status) || i < index
          ? 'past'
          : i === index
            ? 'current'
            : '',
        label,
      ),
    ),
  );
  return d;
}
function stoppedBudget(r) {
  if (r.status !== 'paused' || r.kind !== 'budget') return;
  const saved = r.limitStop;
  const legacy = saved ? undefined : /^(\w+) limit reached \(([\d.]+) \/ [\d.]+\)$/.exec(r.reason);
  const metric = saved?.metric ?? legacy?.[1];
  const used = saved?.used ?? Number(legacy?.[2]);
  const name = metric === 'grossTokens' ? 'tokens' : metric;
  if (Object.hasOwn(labels, name) && Number.isFinite(used)) return { name, used };
}

function budgetEditor(r, stop) {
  const { name, used } = stop;
  const form = el('form', 'space');
  const input = el('input');
  input.type = 'number';
  input.required = true;
  input.step = '1';
  input.min = String(Math.floor(used) + 1);
  input.value = String(r.limits[name]);
  const save = el('button', '', 'Save limit');
  save.type = 'submit';
  const update = () => {
    save.disabled =
      !Number.isSafeInteger(input.valueAsNumber) ||
      !input.validity.valid ||
      input.valueAsNumber === r.limits[name];
  };
  input.oninput = update;
  update();
  form.append(
    field(labels[name] + ' limit', input),
    el(
      'small',
      'muted',
      fmt(used) + ' used · Enter ' + fmt(Math.floor(used) + 1) + ' or more.',
    ),
    el('div', 'actions'),
  );
  form.lastElementChild.append(save);
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (save.disabled || !input.reportValidity()) return;
    save.disabled = true;
    try {
      if (
        await control(r, 'budget', { limits: { [name]: input.valueAsNumber } })
      )
        msg('Limit saved for ' + r.ticket + '. Resume when ready.');
    } finally {
      update();
    }
  };
  return form;
}
function currentActivity(r) {
  if (r.stage === 'implement') return r.manualFeedback || r.remediating ? 'Addressing feedback' : 'Implementing';
  if (r.stage === 'precheck') return 'Running checks before review';
  if (r.stage === 'review') return 'Reviewing';
  if (r.stage === 'checks') return r.phase === 'browser' ? 'Running browser QA' : 'Running tests';
  if (r.stage === 'ci') return 'Waiting for CI';
  if (r.stage === 'draft' || r.stage === 'publish') return 'Updating draft PR';
  if (r.stage === 'teardown' || r.stage === 'handoff') return 'Verifying handoff';
  return 'Preparing';
}
function elapsed(ms) {
  const seconds = Math.floor((ms ?? 0) / 1000);
  return Math.floor(seconds / 60) + 'm ' + (seconds % 60) + 's';
}
function badge(r) {
  if (r.workspaceAgent) return 'Agent session open';
  if (r.cancelRequested && active(r)) return 'Cancelling';
  if (r.pauseRequested) return 'Pausing';
  if (r.status === 'awaiting_human_input') return 'Decision needed';
  if (r.status === 'awaiting_manual_qa') return 'Awaiting manual QA';
  if (r.recovery?.action === 'revalidate-fixes') return 'Needs verification';
  if (r.kind === 'budget' && r.status === 'paused') {
    const stop = stoppedBudget(r);
    return stop && r.limits[stop.name] > stop.used
      ? 'Paused'
      : 'Budget reached';
  }
  return (
    {
      running: currentActivity(r),
      completed: 'Completed',
      done: r.manualApproval ? 'Approved' : r.pr ? 'PR ready' : 'Completed',
      ready: 'Ready',
      paused: 'Paused',
      blocked: r.kind === 'implementation' ? 'Failed' : 'Blocked',
      cancelled: 'Cancelled',
    }[r.status] ?? r.status
  );
}
function textLine(node, label, text) {
  if (!text) return;
  const p = el('p', 'context');
  p.append(el('strong', '', label + ' '), document.createTextNode(text));
  node.append(p);
}
const findingLabels = {
  blocking: ['Blocker', 'blockers'],
  dependency: ['Dependency', 'dependencies'],
  optional: ['Cleanup', 'cleanup items'],
};
function reviewOverview(review, showFindings = false) {
  const section = el('section', 'review-overview');
  const round = review.round ? 'Review ' + review.round : 'Latest review';
  const revision = review.head ? ' · ' + review.head.slice(0, 8) : '';
  section.append(el('h4', '', round + revision));
  if (!review.current)
    section.append(el('p', 'muted context', 'This review covers an earlier revision or set of decisions.'));
  section.append(el('p', 'context', review.summary));
  const counts = el('div', 'row review-counts');
  for (const [kind, [label, plural]] of Object.entries(findingLabels)) {
    const count = review.counts[kind];
    if (!count && kind !== 'blocking') continue;
    const singular = kind === 'optional' ? 'Cleanup item' : label;
    counts.append(el('span', count && kind === 'blocking' ? 'tag warm' : 'tag',
      count + ' ' + (count === 1 ? singular.toLowerCase() : plural)));
  }
  section.append(counts);
  if (showFindings && review.findings.length) {
    const list = el('ul', 'review-findings');
    for (const [kind, [label]] of Object.entries(findingLabels)) {
      for (const finding of review.findings.filter((item) => item.kind === kind)) {
        const item = el('li');
        const header = el('div', 'row');
        header.append(
          el('span', kind === 'blocking' ? 'tag warm' : 'tag', label),
          el('small', 'muted', finding.file + (finding.line ? ':' + finding.line : '') + ' · ' + finding.severity),
        );
        item.append(header, el('p', 'context', finding.explanation));
        textLine(item, 'Suggested fix', finding.remediation);
        list.append(item);
      }
    }
    section.append(list);
  }
  return section;
}
function reviewFromLogs(logs, detail) {
  // Old dashboard processes serve updated assets before their API is restarted.
  for (const row of logs) {
    let event;
    try {
      event = JSON.parse(row.payload);
    } catch {
      continue;
    }
    if (event.event !== 'review' || !event.result) continue;
    const { summary, findings } = event.result;
    const counts = { blocking: 0, dependency: 0, optional: 0 };
    for (const finding of findings) counts[finding.kind]++;
    return {
      round: event.round,
      head: event.head,
      current: event.head === detail.head &&
        (event.decisionCount ?? 0) === (detail.decisions?.length ?? 0),
      summary,
      counts,
      findings,
    };
  }
}
function buildCard(r) {
  const attention = needsInput(r),
    d = el('article', 'card' + (attention ? ' attention-card' : '')),
    head = el('div', 'card-head'),
    id = el('h3');
  id.append(button(r.ticket, () => details(r), 'card-title'));
  d.addEventListener('click', (event) => {
    if (!event.target.closest('button,a,input,textarea,select,label,summary,form') && !window.getSelection()?.toString())
      details(r);
  });
  head.append(id, el('small', 'muted', r.project));
  d.append(head);
  if (r.title) d.append(el('p', 'title', r.title));
  d.append(
    el(
      'span',
      'tag ' + (attention ? 'warm' : r.status === 'done' ? 'green' : ''),
      badge(r),
    ),
  );
  const metadata = [presetLabels[r.preset], r.branch, r.pr && ('PR #' + r.pr.split('/').at(-1)), r.environment && ('App ' + r.environment.toLowerCase())].filter(Boolean);
  if (metadata.length) d.append(el('p', 'muted workspace-meta', metadata.join(' · ')));
  const complete = () => button('Mark complete', () => {
    if (confirm('Move ' + r.ticket + ' to Finished runs and stop automatic reviews? This ends Devloop work permanently. QA and the PR stay unchanged.'))
      control(r, 'complete', { confirmed: true });
  });
  if (r.status === 'awaiting_manual_qa') {
    const row = el('div', 'actions');
    row.append(button('Review workspace', () => details(r), 'primary'));
    const pr = renderPR(r);
    if (pr) row.append(pr);
    row.append(complete());
    d.append(row);
  } else if (r.verificationQuestions?.length) {
    const questions = r.verificationQuestions;
    const left = questions.filter(q => !q.answer).length;
    d.append(el('h4', '', left + (left === 1 ? ' confirmation needed' : ' confirmations needed')),
      el('p', 'context', 'Confirm each prerequisite you have verified, then resume review.'));
    const next = questions.find(item => !item.answer);
    for (const [index, item] of questions.entries()) {
      const section = el('section', 'review-overview');
      section.append(el('h4', '', (index + 1) + '. ' + item.question), el('p', 'context', item.detail));
      if (item.checks.length) {
        const list = el('ul', 'context');
        for (const check of item.checks) list.append(el('li', '', check));
        section.append(list);
      }
      const row = el('div', 'actions');
      for (const [value, label] of [[true, 'Confirm prerequisite'], [false, 'Not yet']]) {
        const choice = button(label, () => control(r, 'answer-verification', {
          answer: item.id + (value ? ':yes' : ':no'),
        }), item === next && value ? 'primary' : '');
        choice.setAttribute('aria-pressed', String(item.answer === value));
        row.append(choice);
      }
      if (item.answer !== undefined) row.append(el('small', 'muted', item.answer ? 'Confirmed' : 'Waiting for confirmation'));
      section.append(row);
      d.append(section);
    }
    const row = el('div', 'actions');
    row.append(button('Run details', () => details(r)));
    const pr = renderPR(r);
    if (pr) row.append(pr);
    d.append(row);
  } else if (attention) {
    const q = r.question;
    const stop = stoppedBudget(r);
    const pauseMessage = stop
      ? r.limits[stop.name] > stop.used
        ? 'Limit updated. Resume when ready.'
        : labels[stop.name] + ' limit reached'
      : r.reason;
    const plan = r.continuation;
    const next = nextRunAction(r);
    const guidance = resumeGuidance(r, stop);
    const prompt = guidance ?? el('div', 'resume-advice');
    const recovery = r.recovery;
    if (q || (!recovery && !r.manualQAContinuation && !r.findingAttemptStop && pauseMessage)) {
      prompt.append(el('p', 'question', q?.question || pauseMessage));
    }
    if (r.budgetResume) {
      const [[name, value]] = Object.entries(r.budgetResume);
      prompt.append(el('p', 'context', (labels[name] ?? name) + ' limit will rise to ' + fmt(value) + '.'));
    }
    if (q) textLine(prompt, 'Recommendation', q.recommendation);
    d.append(prompt);
    const history = el('details');
    history.append(el('summary', '', q ? 'Decision details' : 'Review and finding details'));
    if ((recovery || r.manualQAContinuation) && r.reason) history.append(el('p', 'context', r.reason));
    if (r.findingAttemptStop?.retry) history.append(el('p', 'context',
      'Continuing raises the per-finding attempt limit from ' + r.findingAttemptStop.limit + ' to ' + r.findingAttemptStop.retry.findingAttempts + '.'));
    if (plan?.gaps.length) {
      const list = el('ul', 'context');
      for (const outcome of plan.gaps) list.append(el('li', '', outcome));
      history.append(list);
    }
    if (r.latestReview) history.append(reviewOverview(r.latestReview));
    if (r.tracking?.unresolved.length) {
      const section = el('section', 'review-overview');
      const { open, deferred, addressed = 0, verified = 0, unresolved = 0, dismissed } = r.tracking.counts;
      section.append(el('h4', '', 'Findings across rounds'),
        el('p', 'muted context', open + ' open · ' + addressed + ' addressed · ' + verified + ' independently verified · ' + unresolved + ' unresolved · ' + deferred + ' deferred · ' + dismissed + ' dismissed'));
      const list = el('ul', 'review-findings');
      for (const finding of r.tracking.unresolved) {
        const item = el('li');
        const header = el('div', 'row');
        header.append(
          el('span', finding.status === 'deferred' ? 'tag' : 'tag warm', finding.status === 'deferred' ? 'Deferred' : finding.status === 'open' ? 'Open' : 'Unresolved blocker'),
          el('small', 'muted', finding.id + ' · ' + finding.file + (finding.line ? ':' + finding.line : '') + ' · ' + finding.severity),
        );
        item.append(header, el('p', 'context', finding.explanation));
        if (finding.status === 'unresolved' && finding.rationale) textLine(item, 'Latest evidence', finding.rationale);
        list.append(item);
      }
      section.append(list);
      history.append(section);
    }
    if (q) {
      textLine(history, 'Example', q.example);
      textLine(history, 'Why it matters', q.reason);
      textLine(history, 'Context', q.context);
    }
    if (next.action === 'retry-findings') {
      prompt.append(findingDecision(r));
    } else {
      const notes = q ? prompt : el('details');
      if (!q) notes.append(el('summary', '', 'Additional instructions'));
      const box = el('textarea');
      box.placeholder = q
        ? 'Your decision…'
        : 'Additional instructions (optional)…';
      box.setAttribute('aria-label', 'Instructions for ' + r.ticket);
      box.maxLength = 16000;
      const key = keyOf(r),
        draft = drafts.get(key);
      box.value = draft?.question === q?.question ? (draft?.text ?? '') : '';
      box.oninput = () =>
        drafts.set(key, { question: q?.question, text: box.value });
      notes.append(box);
      const answer = (resume) => {
        const response = box.value.trim();
        if (!response) {
          box.focus();
          msg(q ? 'Enter your decision to continue.' : 'Enter instructions to save.', true);
          return;
        }
        return control(r, 'respond', { response, resume, ...(resume && next.extra) });
      };
      const actions = el('div', 'actions');
      actions.append(button(next.label, () => {
        if (!next.action) return details(r, true);
        if (q || (next.action === 'resume' && box.value.trim())) return answer(true);
        if (box.value.trim()) {
          notes.open = true;
          box.focus();
          return msg('Save your instructions before continuing.', true);
        }
        return control(r, next.action, next.extra);
      }, 'primary'));
      prompt.append(actions);
      (q ? actions : notes).append(button(q ? 'Save decision' : 'Save instructions', () => answer(false)));
      if (!q) d.append(notes);
      if (plan && recovery?.action === 'extend-fixes')
        history.append(button(recovery.attempts ? 'Raise both limits & resume' : 'Allow one more fix & resume', () => {
          if (box.value.trim()) {
            notes.open = true;
            box.focus();
            return msg('Save your instructions before continuing.', true);
          }
          return control(r, recovery.action, recovery.attempts ? { confirmed: true } : {});
        }));
    }
    if (stop) d.append(budgetEditor(r, stop));
    if (
      ['implement', 'review'].includes(r.stage) &&
      r.turns >= r.limits.agentTurns &&
      stop?.name !== 'agentTurns'
    ) {
      d.append(budgetEditor(r, { name: 'agentTurns', used: r.turns }));
    }
    const row = el('div', 'actions');
    if (history.childElementCount > 1) prompt.after(history);
    row.append(button('Budgets & details', () => details(r), 'link'));
    if (r.deferrable?.length) row.append(button('Defer unavailable checks', () => {
      if (confirm('Leave these criteria unverified on ' + r.head.slice(0, 8) + '? ' +
          r.deferrable.join(', ') + '. Devloop will retry configured checks and require manual QA before readiness.'))
        control(r, 'defer-verification', { confirmed: true });
    }));
    const link = renderPR(r);
    if (link) row.append(link);
    d.append(row);
  } else {
    d.append(progress(r));
    const footer = el('div', 'footer'),
      currentModel = r.stage === 'review' ? r.models.review :
        (r.remediating && r.models.remediation) || r.models.implementation;
    footer.append(
      el('small', 'muted', [
        providerLabels[currentModel.provider ?? 'codex'],
        currentModel.model,
        currentModel.effort,
        active(r) ? elapsed(r.elapsedMs) : undefined,
      ].filter(Boolean).join(' · ')),
    );
    const controls = el('div', 'actions'),
      link = renderPR(r);
    if (link) controls.append(link);
    controls.append(button('Run details', () => details(r)));
    if (r.status === 'done' && r.pr) controls.append(complete());
    footer.append(controls);
    d.append(footer);
  }
  return d;
}
function section(id, title, runs, empty) {
  const root = $(id);
  if (!runs.length && !empty) {
    root.replaceChildren();
    return;
  }
  let h = root.querySelector('h2');
  if (!h) {
    h = el('h2');
    root.prepend(h);
  }
  h.textContent = title;
  if (id === '#attention' && runs.length)
    h.append(el('span', 'tag warm pill-count', runs.length));
  const kept = new Set([h]);
  let prev = h;
  for (const r of runs) {
    const key = keyOf(r),
      sig = JSON.stringify({ ...r, elapsedMs: active(r) ? Math.floor((r.elapsedMs ?? 0) / 15000) : undefined });
    let entry = cards.get(key);
    if (entry?.sig !== sig) {
      entry = { sig, node: buildCard(r) };
      cards.set(key, entry);
    }
    if (prev.nextElementSibling !== entry.node) prev.after(entry.node);
    prev = entry.node;
    kept.add(entry.node);
  }
  for (const c of [...root.children]) if (!kept.has(c)) c.remove();
  if (!runs.length && empty) root.append(el('p', 'empty', empty));
}
async function refresh() {
  const id = ++refreshId;
  try {
    const next = await api('/api/runs');
    if (id !== refreshId) return;
    state = next;
    $('#error').hidden = true;
    $('#new').disabled = !next.projects.length;
    $('#settings').disabled = !next.projects.length;
    const readyForReview = (r) => r.status === 'awaiting_manual_qa' || (r.status === 'done' && r.pr);
    const review = next.runs.filter(readyForReview),
      att = next.runs.filter((r) => needsInput(r) && !readyForReview(r)),
      running = next.runs.filter(active),
      past = next.runs.filter((r) => !needsInput(r) && !active(r) && !readyForReview(r));
    $('#count-running').textContent = running.filter(
      (r) => r.status === 'running',
    ).length;
    $('#count-attention').textContent = att.length;
    $('#count-pr').textContent = review.length;
    document.title = (att.length ? '(' + att.length + ') ' : '') + 'Devloop';
    section('#attention', 'Needs your attention', att);
    section('#active', 'Active runs', running, 'No active runs.');
    section(
      '#prs',
      'Ready for human review',
      review,
    );
    section(
      '#history',
      'Finished runs',
      past,
    );
  } catch (e) {
    if (id !== refreshId) return;
    $('#error').hidden = false;
    $('#error').textContent = 'Could not refresh saved runs. ' + e.message;
  }
}
function budgets(limits, includeReviews = true) {
  const section = el('details'),
    grid = el('div', 'grid'),
    inputs = {};
  section.append(el('summary', '', 'Execution budgets'));
  for (const [k, label] of Object.entries(labels)) {
    if (!includeReviews && k === 'reviews') continue;
    const input = el('input');
    input.type = 'number';
    input.min = k === 'infraRetries' ? 0 : 1;
    input.step = 1;
    input.value = limits[k] ?? '';
    inputs[k] = input;
    grid.append(field(label, input));
  }
  section.append(grid);
  return {
    section,
    values() {
      const out = {};
      for (const [k, i] of Object.entries(inputs)) {
        if (i.value !== String(limits[k] ?? '')) {
          if (!i.value || !i.checkValidity())
            throw Error('Enter a valid ' + labels[k].toLowerCase());
          out[k] = Number(i.value);
        }
      }
      return out;
    },
  };
}
const presetLabels = { lightweight: 'Lightweight', standard: 'Standard', 'high-assurance': 'High assurance' };
function planSummary(plan) {
  return [
    plan.reviews + (plan.reviews === 1 ? ' review' : ' reviews') + ' max',
    plan.fixes == null ? 'Existing fix budgets' : plan.fixes + (plan.fixes === 1 ? ' fix' : ' fixes') + ' max',
    plan.browserQA ? 'Browser QA on' + (plan.browserIterations == null ? '' : ' (max ' + plan.browserIterations + ')') : 'Browser QA off',
    plan.tests ? (plan.testScope === 'all' ? 'All tests' : 'Relevant tests') : 'Tests off',
    'Optional validation ' + (plan.optionalValidation ? 'on' : 'off'),
  ].join(' · ');
}
function executionControls(project, parent) {
  const box = el('section', 'execution'),
    preset = el('select'),
    preview = el('p', 'context'),
    warning = el('p', 'execution-warning'),
    more = el('details'),
    grid = el('div', 'grid'),
    inputs = {};
  for (const key of Object.keys(project.presets)) preset.add(new Option(presetLabels[key], key));
  preset.value = project.preset;
  preview.setAttribute('aria-live', 'polite');
  more.append(el('summary', '', 'Workflow overrides'), grid);
  box.append(field('Execution preset', preset), preview, warning, more);
  parent.append(box);
  for (const [key, label, min, max] of [
    ['reviews', 'Maximum review rounds', 1, 20], ['fixes', 'Maximum fix iterations', 0, 100],
    ['browserQA', 'Browser QA'], ['browserIterations', 'Maximum browser iterations', 1, 100],
    ['tests', 'Automated tests'], ['testScope', 'Test scope'], ['optionalValidation', 'Optional validation'],
  ]) {
    const input = el(min == null ? 'select' : 'input');
    if (min != null) Object.assign(input, { type: 'number', min, max, step: 1 });
    else {
      input.add(new Option('', ''));
      const choices = key === 'testScope' ? { relevant: 'Relevant', all: 'All' } : { true: 'On', false: 'Off' };
      for (const [value, name] of Object.entries(choices)) input.add(new Option(name, value));
    }
    input.oninvalid = () => { more.open = true; };
    inputs[key] = input;
    grid.append(field(label, input));
  }
  inputs.browserQA.disabled = !project.browserConfigured;
  more.append(button('Reset overrides', () => {
    for (const input of Object.values(inputs)) input.value = '';
    preset.dispatchEvent(new Event('change', { bubbles: true }));
  }, 'link'));
  function values() {
    const result = { preset: preset.value };
    for (const [key, input] of Object.entries(inputs)) {
      if (input.disabled || !input.value) continue;
      result[key] = input.type === 'number' ? input.valueAsNumber : key === 'testScope' ? input.value : input.value === 'true';
    }
    return result;
  }
  function update() {
    const defaults = project.presets[preset.value];
    for (const [key, input] of Object.entries(inputs)) {
      if (input.type === 'number') input.placeholder = defaults[key] ?? 'Existing budgets';
      else input.options[0].text = 'Default · ' + (typeof defaults[key] === 'boolean' ? defaults[key] ? 'On' : 'Off' : defaults[key]);
    }
    const plan = { ...defaults, ...values() };
    inputs.browserIterations.disabled = !plan.browserQA;
    inputs.testScope.disabled = !plan.tests;
    preview.textContent = planSummary(plan) + (plan.fixes === 0 ? '' : '. DevLoop fixes failed tests automatically within these limits.');
    warning.textContent = [
      !plan.browserQA && (project.browserConfigured ? 'Verify UI changes manually.' : 'Browser QA is not configured for this project.'),
      !plan.tests && 'Regression tests will be skipped.',
      !plan.optionalValidation && 'Optional checks and QA assessment will be skipped.',
    ].filter(Boolean).join(' ');
    warning.hidden = !warning.textContent;
    return plan;
  }
  return { values, update };
}

function newRun() {
  modal('New run');
  updateBanner(body);
  const projects = state?.projects ?? [];
  if (!projects.length) {
    body.append(el('p', 'muted', 'Add a project to your DevLoop configuration to start a run.'));
    return;
  }
  const taskRuns = state.taskRuns === true;
  const form = el('form'),
    project = select(
      projects.map((p) => p.name),
      projects[0].name,
    ),
    ticket = el('input');
  const source = select(taskRuns ? ['Linear ticket', 'Task description'] : ['Linear ticket'], 'Linear ticket');
  const task = el('textarea');
  task.maxLength = 16000;
  const ticketField = field('Linear ticket', ticket);
  const taskField = field('Task description', task);
  function drawSource() {
    const local = source.value === 'Task description';
    ticketField.hidden = local;
    taskField.hidden = !local;
    ticket.required = !local;
    task.required = local;
  }
  source.onchange = drawSource;
  drawSource();
  ticket.autocapitalize = 'characters';
  const top = el('div', 'grid');
  top.append(field('Project', project));
  if (taskRuns) top.append(field('Input', source));
  const base = el('input');
  base.placeholder = 'Project default';
  base.autocomplete = 'off';
  top.append(field('Starting branch (optional)', base));
  form.append(top, ticketField, taskField);
  const runInput = () => source.value === 'Task description'
    ? { task: task.value.trim() } : { ticket: ticket.value.trim().toUpperCase() };
  const settings = el('div');
  form.append(settings);
  const resolved = el('p', 'context');
  form.append(resolved);
  let getValues;
  function draw() {
    const p = projects.find((p) => p.name === project.value);
    ticket.placeholder = (p.prefixes[0] || 'DEMO') + '-123';
    settings.replaceChildren();
    const workflow = taskRuns && p.presets ? executionControls(p, settings) : null;
    if (!workflow) settings.append(el('p', 'execution-warning', 'Restart the Devloop dashboard server to enable execution presets.'));
    let qaGrid;
    const configuredModels = p.models ?? {};
    const providers = p.providers ?? [...new Set(Object.values(configuredModels).map((m) => m.provider ?? 'codex'))];
    const get = {};
    for (const [stage, label] of Object.entries(modelStages)) {
      if (!taskRuns && stage !== 'implementation' && stage !== 'review') continue;
      const m = configuredModels[stage] ?? {},
        grid = el('div', 'grid'),
        provider = el('select'),
        model = el('input'),
        list = el('datalist');
      if (stage === 'qa') provider.append(new Option('Scripted browser flows', 'scripted'));
      if (stage === 'remediation' && !p.customRemediation)
        provider.append(new Option('Use implementation settings', 'inherit'));
      const preferred = m.provider ?? 'codex';
      const defaultProvider = providers.includes(preferred) ? preferred : (providers[0] || preferred);
      for (const value of new Set([...providers, defaultProvider]))
        provider.append(new Option(providerLabels[value], value));
      provider.value = stage === 'qa' && !p.qaAgent ? 'scripted' :
        stage === 'remediation' && !p.customRemediation ? 'inherit' : defaultProvider;
      list.id = 'suggest-' + stage;
      model.setAttribute('list', list.id);
      const effort = select(['default', ...state.efforts], m.effort ?? 'default');
      const modelField = field(label + ' model', model);
      const effortField = field('Reasoning effort', effort);
      function drawProvider() {
        const active = provider.value === 'codex' || provider.value === 'claude';
        modelField.hidden = !active;
        effortField.hidden = !active;
        effort.replaceChildren(...['default', ...state.efforts.filter((e) =>
          provider.value !== 'claude' || ['low', 'medium', 'high', 'xhigh', 'max'].includes(e))]
          .map((e) => new Option(e === 'default' ? 'CLI default' : e, e)));
        if (provider.value === preferred) effort.value = m.effort ?? 'default';
        model.value = provider.value === preferred && m.model !== 'default' ? (m.model ?? '') : '';
        model.placeholder = 'CLI default';
        list.replaceChildren();
        const values = Object.values(configuredModels)
          .filter((v) => (v.provider ?? 'codex') === provider.value)
          .map((v) => v.model);
        if (provider.value === 'codex') values.push(...state.aliases);
        for (const value of new Set(values)) list.append(new Option(value, value));
      }
      provider.onchange = drawProvider;
      drawProvider();
      if (taskRuns) grid.append(field(label + ' provider', provider));
      grid.append(
        modelField,
        effortField,
        list,
      );
      settings.append(grid);
      if (stage === 'qa') qaGrid = grid;
      get[stage] = () => grid.hidden || ['inherit', 'scripted'].includes(provider.value) ? undefined : ({
        provider: provider.value,
        model: model.value.trim() || 'default',
        ...(effort.value && effort.value !== 'default' && { effort: effort.value }),
      });
    }
    const budget = budgets(p.limits, !workflow);
    settings.append(budget.section);
    const readModels = () => Object.fromEntries(Object.entries(get).map(([stage, read]) => [stage, read()]));
    getValues = () => {
      const models = readModels();
      return {
        models,
        scriptedQA: !models.qa,
        ...(workflow && { execution: workflow.values() }),
        limits: budget.values(),
      };
    };
    const update = () => {
      const plan = workflow?.update();
      if (qaGrid) qaGrid.hidden = !!plan && (!plan.browserQA || !plan.optionalValidation);
      const models = readModels();
      const selection = (m) => [providerLabels[m.provider], m.model].filter(Boolean).join(' ');
      resolved.textContent = [
        p.name,
        'Implementation ' + selection(models.implementation),
        'Review ' + selection(models.review),
        ...(taskRuns ? [
          'Remediation ' + selection(models.remediation ?? models.implementation),
          ...(qaGrid?.hidden ? [] : ['Browser QA ' + (models.qa ? selection(models.qa) : 'scripted')]),
        ] : []),
      ].join(' · ');
    };
    settings.oninput = update;
    settings.onchange = update;
    update();
  }
  project.onchange = draw;
  draw();
  const start = el('button', 'primary', 'Start run');
  start.type = 'submit';
  const actions = el('div', 'actions');
  const copy = button('Copy run command', async () => {
    if (!form.reportValidity()) return;
    const { models, limits, scriptedQA, execution } = getValues();
    const input = runInput();
    const args = ['devloop', 'run', '--project', project.value, ...(input.task !== undefined ? ['--task=' + input.task] : [input.ticket])];
    for (const [stage, selection] of Object.entries(models)) {
      const prefix = stage === 'implementation' ? '' : stage + '-';
      for (const [key, value] of Object.entries(selection ?? {}))
        args.push('--' + prefix + key, value);
    }
    if (scriptedQA) args.push('--scripted-qa');
    for (const [key, value] of Object.entries(execution ?? {})) {
      args.push('--' + (value === false ? 'no-' : '') + state.executionNames[key]);
      if (typeof value !== 'boolean') args.push(String(value));
    }
    if (base.value.trim()) args.push('--base', base.value.trim());
    for (const [key, value] of Object.entries(limits)) args.push('--limit', key + '=' + value);
    try {
      const command = args.map((arg) => /^[\w./:=-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'").join(' ');
      await navigator.clipboard.writeText(command);
      msg('Run command copied.');
    } catch (error) {
      msg(error.message, true);
    }
  });
  actions.append(start, copy);
  form.append(el('p', 'context', 'Starting a run authorizes a push and draft PR before human QA. Repository automation may start immediately.'));
  form.append(actions);
  form.onsubmit = async (e) => {
    e.preventDefault();
    start.disabled = true;
    try {
      const values = getValues();
      const input = runInput();
      const { implementation, review } = values.models;
      const overrides = taskRuns ? values : {
        model: implementation.model === 'default' ? undefined : implementation.model,
        effort: implementation.effort,
        reviewModel: review.model === 'default' ? undefined : review.model,
        reviewEffort: review.effort,
        limits: values.limits,
      };
      await control({ project: project.value, ...input }, 'run', { ...overrides, ...input, ...(base.value.trim() && { base: base.value.trim() }) }, true);
    } catch (err) {
      msg(err.message, true);
    } finally {
      start.disabled = false;
    }
  };
  body.append(form);
  ticket.focus();
}
$('#new').onclick = newRun;

let updateInfo;
function updateBanner(parent) {
  if (!updateInfo?.available) return;
  const box = el('div', 'update-card');
  box.append(el('strong', '', 'Devloop update available'));
  box.append(el('span', 'muted', ' Your local version is ' + updateInfo.behind + ' commit' +
    (updateInfo.behind === 1 ? '' : 's') + ' behind. Updating before a new run is recommended.' +
    (updateInfo.reason ? ' ' + updateInfo.reason : '')));
  if (!updateInfo.reason) {
    const go = button('Update now', async () => {
      go.disabled = true;
      try {
        const result = await api('/api/update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Devloop-Control': '1' },
          body: '{}',
        });
        msg(result.message);
        // The dashboard restarts itself; reload once it answers again.
        const wait = setInterval(async () => {
          try { await api('/api/identity'); clearInterval(wait); location.reload(); } catch { /* restarting */ }
        }, 1500);
      } catch (e) {
        go.disabled = false;
        msg(e.message, true);
      }
    }, 'primary');
    box.append(go);
  }
  parent.append(box);
}
async function checkUpdate() {
  try { updateInfo = await api('/api/update'); } catch { return; }
  const target = $('#update');
  target.replaceChildren();
  updateBanner(target);
  target.hidden = !updateInfo.available;
}
checkUpdate();
setInterval(checkUpdate, 10 * 60_000);

function settings() {
  modal('Settings');
  const defaults = state?.defaultLimits ?? {};
  const budget = budgets(defaults);
  budget.section.open = true;
  budget.section.querySelector('summary').textContent = 'Default budgets for future runs';
  const form = el('form');
  form.append(budget.section);
  const boxes = {};
  const reviews = el('div', 'grid');
  for (const p of state?.projects ?? []) {
    const box = el('input');
    box.type = 'checkbox';
    box.checked = !!p.autoReviews;
    boxes[p.name] = box;
    reviews.append(field(p.name + ': auto-fix and resolve PR review comments', box));
  }
  form.append(el('h3', '', 'PR review comments'));
  form.append(el('p', 'muted', 'Polls GitHub every minute. New feedback can reopen a draft and spend the remaining run budget. Only independently verified fixes receive replies and resolution after required QA.'));
  form.append(reviews);
  const overrides = (state?.projects ?? []).filter((p) => p.limitOverrides?.length);
  if (overrides.length)
    form.append(el('p', 'muted', 'Project-level budget overrides take precedence: ' +
      overrides.map((p) => p.name + ' (' + p.limitOverrides.join(', ') + ')').join('; ') + '.'));
  const save = el('button', 'primary', 'Save settings');
  save.type = 'submit';
  form.append(el('div', 'actions').appendChild(save).parentNode);
  form.onsubmit = async (e) => {
    e.preventDefault();
    save.disabled = true;
    try {
      const limits = budget.values();
      const projects = Object.fromEntries(Object.entries(boxes)
        .filter(([name, box]) => box.checked !== !!state.projects.find((p) => p.name === name)?.autoReviews)
        .map(([name, box]) => [name, { autoReviews: box.checked }]));
      const result = await api('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Devloop-Control': '1' },
        body: JSON.stringify({ limits, projects }),
      });
      await refresh();
      msg(result.message);
    } catch (err) {
      msg(err.message, true);
    } finally {
      save.disabled = false;
    }
  };
  body.append(form);
}
$('#settings').onclick = settings;
function table(rows) {
  const wrap = el('div', 'usage'),
    t = el('table');
  wrap.append(t);
  const cols = [
    'Group',
    'Responses',
    'Gross input',
    'Cached input',
    'Uncached input',
    'Output',
    'Uncached + output',
    'Gross',
  ];
  const hr = t.createTHead().insertRow();
  cols.forEach((c) => hr.append(el('th', '', c)));
  const tb = t.createTBody();
  for (const [key, r] of rows) {
    const tr = tb.insertRow();
    [
      key,
      ...[
        'responses',
        'grossInput',
        'cachedInput',
        'uncachedInput',
        'output',
        'uncachedPlusOutput',
        'grossTokens',
      ].map((k) => fmt(r[k])),
    ].forEach((v) => (tr.insertCell().textContent = v));
  }
  return wrap;
}
function workspaceSections(r, data) {
  const w = data.workspace;
  if (!w) return;
  const section = el('section', 'workspace-section');
  section.append(el('h3', '', 'Workspace'));
  textLine(section, 'Branch', data.detail.branch);
  textLine(section, 'Worktree', w.path ?? 'The saved worktree is missing or not prepared yet.');
  textLine(section, 'Agent', providerLabels[(r.remediating ? r.models?.remediation : r.models?.implementation)?.provider ?? 'codex']);
  textLine(section, 'Environment', w.development ? w.environment : 'Configure a local development profile to open the app.');
  if (w.url) textLine(section, 'App URL', w.url);
  if (w.error) section.append(el('p', 'context err', w.error));
  if (active(r) || r.workspaceAgent) section.append(el('p', 'context', 'An agent may be editing this worktree. Editing actions unlock after the worker stops.'));
  const actions = el('div', 'actions');
  const whyReadOnly = w.path ? 'Wait for the current worker to stop.' : 'Prepare or restore the saved worktree.';
  function add(label, enabled, reason, handler) {
    const item = button(label, handler);
    item.disabled = !enabled;
    if (!enabled) {
      item.title = reason;
      item.setAttribute('aria-description', reason);
    }
    actions.append(item);
    return item;
  }
  add('Open in VS Code', w.editable && w.editor, w.editable ? 'Install the VS Code code command in PATH.' : whyReadOnly,
    () => control(r, 'open-editor'));
  add('Open Terminal', w.editable && w.terminal, w.editable ? 'Install a supported terminal application.' : whyReadOnly,
    () => control(r, 'open-terminal'));
  if (r.status !== 'completed') add('Resume Agent', w.editable && w.terminal && w.session,
    !w.editable ? whyReadOnly : !w.session ? 'The implementation session is unavailable in the current CLI profile.' : 'Install a supported terminal application.',
    () => confirm('Interactive resume uses native CLI permissions, hooks and tools. Headless restrictions do not apply. Continue?') && control(r, 'resume-agent'));
  add('Copy Worktree Path', !!w.path, whyReadOnly, async () => {
    try { await navigator.clipboard.writeText(w.path); msg('Worktree path copied.'); }
    catch { msg('Copy the worktree path shown above.', true); }
  });
  if (w.url && /^http:\/\/127\.0\.0\.1:[1-9]\d*$/.test(w.url)) {
    const app = el('a', 'button', 'Open App');
    app.href = w.url;
    app.target = '_blank';
    app.rel = 'noopener noreferrer';
    actions.append(app);
  } else add('Open App', false, w.development ? 'Start this environment first.' : 'Configure a development profile.');
  if (w.development) {
    const refreshAction = (action, label) => add(label, w.editable, whyReadOnly, async () => {
      msg(label + ' in progress…');
      if (await control(r, action)) await details(r);
    });
    if (w.environment === 'Running' || w.environment === 'Unavailable') {
      refreshAction('workspace-restart', 'Restart environment');
      refreshAction('workspace-stop', 'Stop environment');
    } else refreshAction('workspace-start', 'Start environment');
  }
  section.append(actions);
  body.append(section);
}
function acceptanceSection(data) {
  const report = data.detail.acceptanceVerification;
  if (!report?.criteria.length) return;
  const section = el('section');
  section.append(el('h3', '', 'Acceptance verification'));
  if (report.head) section.append(el('p', '', 'Revision ' + report.head));
  const list = el('ul');
  for (const criterion of report.criteria) {
    const label = criterion.reported ? 'confirmed by developer · automation incomplete' : criterion.status;
    const item = el('li', '', criterion.id + ' · ' + label + ' — ' + criterion.outcome);
    const evidence = el('ul');
    for (const entry of criterion.evidence) {
      evidence.append(el('li', '', entry.name + ' · ' + entry.status + ' — ' + entry.assertion +
        (entry.reason ? ' (' + entry.reason + ')' : '')));
    }
    if (criterion.report) item.append(el('p', 'context', criterion.report));
    if (criterion.skipReason) evidence.append(el('li', '', criterion.skipReason));
    if (criterion.gap) evidence.append(el('li', '', criterion.gap));
    if (evidence.childElementCount) item.append(evidence);
    list.append(item);
  }
  section.append(list);
  body.append(section);
}
function manualQASection(r, data) {
  const items = data.detail.manualChecklist ?? [];
  const images = data.images ?? [];
  if (r.status !== 'awaiting_manual_qa' && !items.length && !images.length) return;
  const section = el('section');
  section.append(el('h3', '', 'Manual QA'));
  if (items.length) {
    const list = el('ul');
    for (const item of items) list.append(el('li', '', typeof item === 'string' ? item : item.action + ' Look for ' + item.expected +
      (item.kind === 'functional-exception' && item.reason ? ' Automation gap — ' + item.reason : '')));
    section.append(list);
  }
  if (images.length) {
    const gallery = el('div', 'workspace-images');
    for (const image of images) {
      const params = new URLSearchParams({ ticket: r.ticket, project: r.project, file: image.file });
      const figure = el('figure'), link = el('a'), thumb = el('img');
      link.href = '/api/workspace-image?' + params;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      thumb.src = link.href;
      thumb.alt = image.label;
      thumb.loading = 'lazy';
      link.append(thumb);
      figure.append(link, el('figcaption', '', image.label));
      gallery.append(figure);
    }
    section.append(gallery);
  }
  if (r.status === 'awaiting_manual_qa') {
    const key = keyOf(r) + ':manual';
    const input = el('textarea');
    input.maxLength = 16000;
    input.value = drafts.get(key)?.text ?? '';
    input.oninput = () => drafts.set(key, { text: input.value });
    const screenshot = el('input');
    screenshot.type = 'file';
    screenshot.accept = 'image/png,image/jpeg';
    const controls = el('div', 'actions');
    const send = button('Send feedback & resume', async () => {
      if (!input.value.trim()) { msg('Enter feedback first.', true); input.focus(); return; }
      send.disabled = true;
      try {
        const file = screenshot.files?.[0];
        let image;
        if (file) {
          if (file.size > 2_000_000) throw Error('Use a screenshot below 2 MB.');
          image = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result).split(',')[1]);
            reader.onerror = () => reject(Error('Could not read the chosen screenshot.'));
            reader.readAsDataURL(file);
          });
        }
        if (await control(r, 'respond', { response: input.value.trim(), edits: true, resume: true, image }, true)) drafts.delete(key);
      } catch (error) { msg(error.message, true); }
      finally { send.disabled = false; }
    });
    controls.append(send, button('Approve revision', () => control(r, 'approve', {}, true), 'primary'));
    section.append(field('Implementation feedback', input));
    if ((r.models?.implementation?.provider ?? 'codex') === 'codex')
      section.append(field('Attach a screenshot for Codex (PNG or JPEG, up to 2 MB)', screenshot));
    section.append(controls);
  }
  body.append(section);
}
async function details(input, focusWorkspace = false) {
  const r = state.runs.find((v) => keyOf(v) === keyOf(input));
  if (!r) return;
  const id = modal(r.ticket + ' · ' + r.project),
    path =
      '/api/detail?' +
      new URLSearchParams({ ticket: r.ticket, project: r.project });
  body.append(el('p', 'muted', 'Loading…'));
  try {
    const data = await api(path);
    if (modalId !== id) return;
    const d = data.detail;
    body.replaceChildren();
    const line = el('div', 'row');
    line.append(
      el('strong', '', badge(r)),
      el(
        'small',
        'muted',
        d.stage + ' · ' + (d.head?.slice(0, 8) ?? 'Preparing'),
      ),
    );
    body.append(line);
    if (d.reason && !r.manualQAContinuation && !r.findingAttemptStop) textLine(body, '', d.reason);
    const guidance = resumeGuidance(r, stoppedBudget(r));
    if (guidance) body.append(guidance);
    const controls = el('div', 'actions');
    const pr = renderPR(r);
    if (pr) controls.append(pr);
    if (r.status === 'running' && !r.pauseRequested)
      controls.append(button('Pause run', () => control(r, 'pause', {}, true)));
    if (needsInput(r) && !r.question && !r.verificationQuestions?.length && r.status !== 'awaiting_manual_qa') {
      const next = nextRunAction(r);
      if (next.action === 'retry-findings') guidance?.append(findingDecision(r, true));
      else if (next.action) controls.prepend(button(next.label, () => control(r, next.action, next.extra, true), 'primary'));
    }
    if (r.status === 'blocked' && ['checks', 'handoff'].includes(r.stage) && /browser/i.test(r.reason ?? '') && d.execution?.browserQA)
      controls.append(button('Skip browser QA', () => {
        if (confirm('Finish ' + r.ticket + ' without browser QA? The PR will say browser QA was skipped. Then retry the current stage.'))
          control(r, 'skip-browser-qa', {}, true);
      }));
    if (!['cancelled', 'done', 'completed'].includes(r.status))
      controls.append(
        button(
          'Cancel run',
          () => {
            if (
              confirm(
                'Cancel ' + r.ticket + '? A cancelled run cannot be resumed.',
              )
            )
              control(r, 'cancel', {}, true);
          },
          'danger',
        ),
      );
    if (r.status !== 'running')
      controls.append(button('Delete run', () => {
        if (confirm('Delete ' + r.ticket + ' from history and remove temporary files? The worktree and Git branches will be kept.'))
          control(r, 'delete', { confirmed: true }, true);
      }, 'danger'));
    controls.append(button('Refresh details', () => details(r), 'link'));
    body.append(controls);
    if (r.manualQAContinuation && d.reason) {
      const notes = el('details');
      notes.append(el('summary', '', 'Verification details'), el('p', 'context', d.reason));
      body.append(notes);
    }
    if (d.execution?.preset) {
      const section = el('section', 'execution');
      const plan = d.execution;
      section.append(el('h3', '', 'Execution · ' + presetLabels[plan.preset]), el('p', 'context', planSummary(plan)));
      textLine(section, 'Iterations', d.iterations.reviews + ' reviews · ' + d.iterations.fixes + ' fixes · ' +
        d.iterations.browserQA + ' browser runs');
      if (d.completedStages.length) textLine(section, 'Completed', d.completedStages.join(', '));
      if (d.skippedStages.length) textLine(section, 'Skipped', d.skippedStages.join(', '));
      if (plan.checks.length) textLine(section, 'Configured checks', plan.checks.join(', '));
      for (const check of d.checks ?? [])
        textLine(section, check.name, check.exit === 0 ? 'Passed' : check.exit == null ? check.status ?? 'Unverified' : 'Failed (exit ' + check.exit + ')');
      for (const warning of plan.warnings) section.append(el('p', 'execution-warning', warning));
      for (const dependency of d.dependencies ?? [])
        if (dependency.verificationMode === 'provider') textLine(section, 'Provider dependency', dependency.description);
      for (const finding of [d.addressedFindings, d.verifiedFindings, d.unresolvedFindings, d.deferredFindings].flat().filter(Boolean)) {
        const status = finding.status === 'verified' ? 'independently verified' : finding.status;
        textLine(section, finding.id + ' · ' + status, finding.file + ' — ' + (finding.rationale ?? finding.explanation));
        if (finding.checks?.length && finding.status !== 'verified') textLine(section, 'Checks', finding.checks.join(', '));
      }
      body.append(section);
    }
    workspaceSections(r, data);
    if (focusWorkspace) body.querySelector('.workspace-section')?.scrollIntoView();
    acceptanceSection(data);
    manualQASection(r, data);
    const review = data.latestReview ?? reviewFromLogs(data.logs, d);
    if (review) body.append(reviewOverview(review, true));
    if (data.orchestration) {
      const o = data.orchestration,
        section = el('details');
      section.append(el('summary', '', 'Progress & handoff'));
      for (const step of o.progress.steps) textLine(section, step.done ? 'Done' : 'Pending', step.label);
      textLine(section, 'Next step', o.progress.next);
      for (const note of o.notes) textLine(section, '', note);
      section.append(el('h4', '', 'Prompt to give an agent'));
      section.append(el('pre', '', o.prompt));
      section.append(button('Copy prompt', () => navigator.clipboard.writeText(o.prompt), 'link'));
      body.append(section);
    }
    if (d.deferredVerification?.length) {
      body.append(el('h3', '', 'Deferred verification'));
      for (const item of d.deferredVerification)
        textLine(body, 'Blocked', item.description + (item.checks.length ? ' · ' + item.checks.join(', ') : ''));
    }
    if (d.browserRerun || d.browserRerunError || d.canRerunBrowserQA) {
      body.append(el('h3', '', 'Browser QA rerun'));
      if (d.browserRerunError) textLine(body, '', d.browserRerunError);
      if (d.browserRerun) {
        const qa = d.browserRerun;
        textLine(body, qa.source === 'pull-request' ? 'PR commit' : 'Local commit', qa.evidence.head);
        textLine(body, '', qa.passed ? 'All required scenarios passed.' : 'Required scenarios remain unverified.');
        textLine(body, 'Artifacts', qa.artifacts);
        for (const issue of qa.evidence.issues) textLine(body, '', issue);
        for (const scenario of qa.evidence.scenarios)
          textLine(body, scenario.id, scenario.status + (scenario.observed ? ' · ' + scenario.observed : ''));
      }
      if (d.canRerunBrowserQA)
        body.append(button('Run Browser QA', async () => {
          if (await control(r, 'browser-qa')) msg('Browser QA started. Refresh details for the result.');
        }));
    }
    if (d.browserQA) {
      const qa = d.browserQA;
      body.append(el('h3', '', d.browserRerun ? 'Browser QA at the saved run commit' : 'Browser QA'));
      if (d.browserRerun) textLine(body, 'Saved run commit', qa.head);
      textLine(body, '', qa.passed ? 'All required scenarios passed.' : 'Required scenarios remain unverified.');
      for (const issue of qa.issues) textLine(body, '', issue);
      for (const scenario of qa.scenarios) {
        textLine(body, scenario.id, scenario.status);
        textLine(body, 'Steps', scenario.steps);
        textLine(body, 'Expected', scenario.expected);
        textLine(body, 'Observed', scenario.observed ?? 'No recorded observation.');
      }
      for (const finding of d.qaAssessment?.findings ?? []) textLine(body, 'Evidence finding', finding);
      for (const note of d.qaAssessment?.notes ?? []) textLine(body, 'Evidence note', note);
    }
    const budget = budgets(d.limits);
    body.append(budget.section);
    if (needsInput(r)) {
      budget.section.append(
        button('Save budget changes', async () => {
          try {
            const limits = budget.values();
            if (!Object.keys(limits).length) {
              msg('Choose a budget to change.');
              return;
            }
            if (await control(r, 'budget', { limits })) {
              await details(r);
              msg('Budgets saved.');
            }
          } catch (e) {
            msg(e.message, true);
          }
        }),
      );
    } else {
      budget.section
        .querySelectorAll('input')
        .forEach((i) => (i.disabled = true));
      if (active(r))
        budget.section.append(
          el('small', 'muted', 'Pause to change this run’s budgets.'),
        );
    }
    if (needsInput(r) && r.editsAvailable && r.stage !== 'implement') {
      const box = el('details');
      box.append(el('summary', '', 'Request implementation edits'));
      const input = el('textarea');
      input.setAttribute('aria-label', 'Requested edits');
      box.append(
        input,
        button('Save edits & resume implementation', () =>
          control(
            r,
            'respond',
            { response: input.value, resume: true, edits: true },
            true,
          ),
        ),
      );
      body.append(box);
    }
    body.append(
      el('h3', '', 'Usage'),
      el(
        'p',
        'muted',
        fmt(d.primaryBudget.used) +
          ' / ' +
          fmt(d.primaryBudget.limit) +
          ' uncached input + output · ' +
          d.agentTurns.used +
          '/' +
          d.agentTurns.limit +
          ' launches · ' +
          d.rounds +
          '/' +
          d.limits.reviews +
          ' reviews · ' +
          Math.round(d.activeMinutes) +
          ' min',
      ),
    );
    body.append(
      table([
        ['Total', d.usage.total],
        ...(d.usage.byProvider ?? []).map((v) => [providerLabels[v.provider], v]),
        ...d.usage.byStage.map((v) => [v.stage, v]),
        ...d.usage.byModel.map((v) => [v.model, v]),
      ]),
    );
    if (d.usage.incompleteClaudeInvocations)
      textLine(body, 'Claude Code', 'Some invocations ended before all usage could be recorded.');
    if (d.decisions?.length) {
      const saved = el('details');
      saved.append(
        el('summary', '', 'Saved decisions (' + d.decisions.length + ')'),
      );
      for (const a of d.decisions) {
        if (a.question) textLine(saved, 'Question', a.question.question);
        textLine(saved, 'Answer', a.response);
      }
      body.append(saved);
    }
    if (d.implementationSummary?.summary) {
      const sum = el('details');
      sum.append(
        el('summary', '', 'Implementation summary'),
        el('p', 'context', d.implementationSummary.summary),
      );
      body.append(sum);
    }
    body.append(el('h3', '', 'Execution log'));
    const log = el('pre', 'log'),
      more = button('Load older events', async () => {
        try {
          more.disabled = true;
          const older = await api(path + '&before=' + cursor);
          if (modalId === id) append(older);
        } catch (e) {
          msg(e.message, true);
        } finally {
          more.disabled = false;
        }
      });
    let cursor;
    function append(page) {
      cursor = page.older;
      log.textContent += page.logs
        .map((e) => e.time + '  ' + e.stage + '  ' + e.payload + '\n')
        .join('');
      more.hidden = !cursor;
    }
    body.append(log, more);
    append(data);
  } catch (e) {
    if (id === modalId) body.textContent = e.message;
  }
}
refresh();
setInterval(() => {
  if (!document.hidden) refresh();
}, 3000);
// Keep the attention badge current even while another tab has focus.
setInterval(() => {
  if (document.hidden) refresh();
}, 8000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refresh();
});
