import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  appendFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import {
  configSchema,
  example,
  resolveModels,
  runLimits,
} from '../src/config.ts';
import { newRun, Store } from '../src/state.ts';
import {
  BudgetPause,
  checkUsage,
  meterAgent,
  reconcile,
  RolloutMeter,
  totals,
  usageReport,
} from '../src/usage.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'devloop-meter-'));
  const cfg = configSchema.parse(example),
    p = cfg.projects.demo;
  const r = newRun(
    root,
    'demo',
    'DEMO-1',
    p,
    resolveModels(cfg, p, {}),
    cfg.limits,
  );
  const db = new Store(join(root, 'demo'));
  t.after(() => {
    db.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const file = (role = 'implementation') => {
    const path = join(r.dir, 'sessions', role, 'sessions', '2026', '12', '10');
    mkdirSync(path, { recursive: true });
    return join(path, 'rollout.jsonl');
  };
  function reserve(
    attempt: number,
    stage: 'implement' | 'review' = 'implement',
  ) {
    r.stage = stage;
    r.turns++;
    r.implementationAttempt = attempt;
    db.save(r, 'reserve_agent_turn', { turn: r.turns, attempt });
  }
  function line(
    id: string,
    input: number,
    cached: number,
    output: number,
    turn = 'one',
    model = 'sol',
    thread = 'impl',
  ) {
    return JSON.stringify({
      timestamp: new Date().toISOString(),
      type: 'token_usage_record',
      payload: {
        response_id: id,
        thread_id: thread,
        turn_id: turn,
        model,
        usage: {
          input_tokens: input,
          cached_input_tokens: cached,
          output_tokens: output,
        },
      },
    });
  }
  return { r, db, reserve, line, file };
}
test('deduplicates incremental, replayed and partial records across attempts, sessions and actual models', (t) => {
  const { r, db, reserve, line, file } = fixture(t);
  reserve(1);
  const first = line('r1', 1107200 + 92072, 1107200, 5734);
  appendFileSync(file(), first + '\n' + first + '\n');
  new RolloutMeter(r, db).scan();
  assert.equal(totals(r, db).grossTokens, 1205006);
  reserve(1);
  const second = line('r2', 2373120 + 57054, 2373120, 13341, 'two', 'astra');
  const meter = new RolloutMeter(r, db);
  appendFileSync(file(), second.slice(0, 30));
  meter.scan();
  assert.equal(totals(r, db).responses, 1);
  appendFileSync(file(), second.slice(30) + '\n');
  meter.scan();
  meter.scan();
  assert.deepEqual(
    { ...totals(r, db) },
    {
      responses: 2,
      grossInput: 3629446,
      cachedInput: 3480320,
      uncachedInput: 149126,
      output: 19075,
      uncachedPlusOutput: 168201,
      grossTokens: 3648521,
    },
  );
  reserve(3, 'review');
  appendFileSync(
    file('review-3'),
    line('r3', 100, 80, 7, 'three', 'sol', 'review') + '\n',
  );
  new RolloutMeter(r, db).scan();
  const summary = usageReport(r, db);
  assert.deepEqual(
    summary.byStage.map((x) => [x.stage, x.grossTokens]),
    [
      ['implement', 3648521],
      ['review', 107],
    ],
  );
  assert.deepEqual(
    summary.byModel.map((x) => [x.model, x.grossTokens]),
    [
      ['astra', 2443515],
      ['sol', 1205113],
    ],
  );
  appendFileSync(file(), line('r1', 100, 80, 7) + '\n');
  assert.throws(() => new RolloutMeter(r, db).scan(), /Conflicting/);
});
test('pauses a live model process at each independent usage limit and preserves the final response', async (t) => {
  for (const metric of [
    'uncachedPlusOutput',
    'grossTokens',
    'outputTokens',
    'responsesPerAttempt',
  ] as const) {
    const { r, db, reserve, line, file } = fixture(t);
    reserve(1);
    const key = metric === 'grossTokens' ? 'tokens' : metric;
    r.limits[key] = {
      uncachedPlusOutput: 10,
      grossTokens: 18,
      outputTokens: 3,
      responsesPerAttempt: 2,
    }[metric];
    const err = await meterAgent(
      r,
      db,
      'implementation',
      new AbortController().signal,
      async (signal) => {
        appendFileSync(file(), line('r1', 7, 4, 1) + '\n');
        await wait(250, undefined, { signal });
        assert.equal(totals(r, db).responses, 1);
        appendFileSync(file(), line('r2', 8, 4, 2) + '\n');
        await wait(5000, undefined, { signal });
        assert.fail('live agent should be interrupted');
      },
    ).then(
      () => null,
      (e) => e,
    );
    assert.ok(err instanceof BudgetPause, String(err));
    assert.equal(err.detail.metric, metric);
    assert.equal(totals(r, db).responses, 2);
    assert.equal(
      db
        .logs(r.key)
        .filter((e) => JSON.parse(String(e.payload)).metric === metric).length,
      1,
    );
    // A resumed SDK turn still belongs to the interrupted implementation attempt.
    assert.throws(() => checkUsage(r, db), new RegExp(metric));
  }
});
test('warns once at 80 percent before the ceiling; completion totals never add usage', async (t) => {
  const { r, db, reserve, line, file } = fixture(t);
  reserve(1);
  r.limits.outputTokens = 10;
  await meterAgent(
    r,
    db,
    'implementation',
    new AbortController().signal,
    async (_s, complete) => {
      appendFileSync(file(), line('r1', 100, 80, 8) + '\n');
      complete('impl', {
        input_tokens: 100,
        cached_input_tokens: 80,
        output_tokens: 8,
      });
    },
  );
  checkUsage(r, db);
  checkUsage(r, db);
  const warnings = db
    .logs(r.key)
    .map((x) => JSON.parse(String(x.payload)))
    .filter((x) => x.event === 'budget_warning');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].used, 8);
  reserve(1);
  await meterAgent(
    r,
    db,
    'implementation',
    new AbortController().signal,
    async (_s, complete) => {
      appendFileSync(file(), line('r2', 40, 35, 1, 'two') + '\n');
      complete('impl', {
        input_tokens: 140,
        cached_input_tokens: 115,
        output_tokens: 9,
      });
    },
  );
  assert.equal(totals(r, db).grossTokens, 149);
  assert.equal(totals(r, db).uncachedPlusOutput, 34);
});
test('never treats missing completion telemetry as zero and retains partial usage from failed turns', async (t) => {
  const { r, db, reserve, file, line } = fixture(t);
  reserve(1);
  await assert.rejects(
    () =>
      meterAgent(
        r,
        db,
        'implementation',
        new AbortController().signal,
        async () => {
          appendFileSync(file(), line('r1', 12, 5, 3) + '\n');
          throw Error('runner offline');
        },
      ),
    /offline/,
  );
  assert.equal(totals(r, db).grossTokens, 15);
  await assert.rejects(
    () =>
      meterAgent(
        r,
        db,
        'implementation',
        new AbortController().signal,
        async (_s, complete) => {
          complete('impl', {
            input_tokens: 20,
            cached_input_tokens: 5,
            output_tokens: 4,
          });
        },
      ),
    /ledger differs/,
  );
  assert.throws(() => reconcile(r, db), /missing retained/);
  appendFileSync(file(), line('r2', 8, 0, 1, 'two') + '\n');
  reconcile(r, db);
});
test('reconciles legacy cumulative completions once; missing source records block migration', (t) => {
  const { r, db, reserve, file, line } = fixture(t);
  delete r.ledgerVersion;
  const emit = (
    input_tokens: number,
    cached_input_tokens: number,
    output_tokens: number,
  ) => {
    db.save(r, 'agent_session', { session: 'impl' });
    db.save(r, 'usage', {
      usage: { input_tokens, cached_input_tokens, output_tokens },
    });
    r.tokens += input_tokens + output_tokens;
  };
  reserve(1);
  emit(100, 40, 10);
  appendFileSync(file(), line('r1', 100, 40, 10) + '\n');
  reserve(2);
  emit(160, 90, 15);
  assert.equal(r.tokens, 285);
  assert.throws(() => reconcile(r, db), /missing retained/);
  assert.equal(r.ledgerVersion, undefined);
  appendFileSync(file(), line('r2', 60, 50, 5, 'two') + '\n');
  reconcile(r, db);
  reconcile(r, db);
  assert.equal(r.tokens, 175);
  assert.equal(totals(r, db).responses, 2);
});
test('provisional defaults and global, project and run overrides resolve independently', () => {
  const { limits, ...base } = example;
  const cfg = configSchema.parse({
    ...base,
    projects: {
      demo: {
        ...base.projects.demo,
        limits: { responsesPerAttempt: 17 },
      },
    },
  });
  assert.deepEqual(
    [
      cfg.limits.uncachedPlusOutput,
      cfg.limits.tokens,
      cfg.limits.outputTokens,
      cfg.limits.agentTurns,
      cfg.limits.responsesPerAttempt,
      cfg.limits.reviews,
      cfg.limits.minutes,
    ],
    [5_000_000, 300_000_000, 500_000, 25, 50, 3, 90],
  );
  const global = configSchema.parse({
    ...base,
    limits: { grossTokens: 5500000, outputTokens: 12345 },
  });
  const resolved = {
    ...global.limits,
    ...cfg.projects.demo.limits,
    ...runLimits(['grossTokens=6000000', 'minutes=35', 'reviews=4']),
  };
  assert.deepEqual(
    [
      resolved.tokens,
      resolved.outputTokens,
      resolved.responsesPerAttempt,
      resolved.minutes,
      resolved.reviews,
    ],
    [6000000, 12345, 17, 35, 4],
  );
  assert.throws(() => runLimits(['grossTokens=0']));
  assert.throws(() => runLimits(['grossTokens=55', 'tokens=99']));
});
