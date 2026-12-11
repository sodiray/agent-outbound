import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runPipelineDataflow } from '../dist/orchestrator/pipeline/dataflow.js';
import { configDigest, ensureFactorySchema, refusalCode } from '../dist/orchestrator/pipeline/factory-line.js';
import { ensureRecordColumns, openListDb, upsertRecord } from '../dist/orchestrator/runtime/db.js';

const cli = new URL('../dist/cli.js', import.meta.url).pathname;
const policy = { confidence: 0, batch_size: 5, pass_floor: 0.8, first_at: 10 };
const fixture = (t, pipeline, rows) => {
  const list = mkdtempSync(join(tmpdir(), 'ao-factory-line-'));
  t.after(() => rmSync(list, { recursive: true, force: true }));
  mkdirSync(join(list, 'global'));
  writeFileSync(join(list, 'global/models.json'), JSON.stringify({ providers: { openai: { models: ['gpt-4o-mini'] } } }));
  writeFileSync(join(list, 'outbound.yaml'), JSON.stringify({
    list: { name: 'factory-fixture' },
    ai: { default_model: 'openai/gpt-4o-mini' },
    canary: policy,
    pipeline,
  }));
  const db = openListDb({ listDir: list, readonly: false });
  ensureRecordColumns({ db, columns: ['fixture_tool'] });
  for (const row of rows) upsertRecord({ db, row: { business_name: row._row_id, ...row } });
  db.close();
  return list;
};
const command = (list, ...args) => spawnSync(process.execPath, [cli, ...args], {
  encoding: 'utf8', env: { ...process.env, AO_GLOBAL_ROOT: join(list, 'global') },
});
const inspect = (list, read) => {
  const db = openListDb({ listDir: list, readonly: true });
  try { return read(db); } finally { db.close(); }
};
const sample = (rows, prefix = 'row') => Array.from({ length: rows }, (_, index) => ({
  _row_id: `${prefix}-${String(index + 1).padStart(3, '0')}`,
}));

test('the recorded 119 contact and 7 verification denials are grouped, persisted and nonzero', (t) => {
  const log = process.env.AO_FACTORY_VETERINARY_LOG;
  const raw = log ? readFileSync(log, 'utf8') : '';
  const errors = log ? JSON.parse(raw.slice(raw.indexOf('\n{') + 1)).result.pipeline.errors : [
    ...sample(119, 'find').map((row) => ({ record_id: row._row_id, step: 'find_contact', error: 'spend ledger: cap $1 reached; fixture' })),
    ...sample(7, 'verify').map((row) => ({ record_id: row._row_id, step: 'verify_bounceban', error: 'spend ledger: cap $1 reached; fixture' })),
  ];
  assert.equal(errors.length, 126);
  assert.equal(new Set(errors.map((entry) => entry.record_id)).size, 126);
  const steps = ['find_contact', 'verify_bounceban'];
  assert.deepEqual(steps.map((step) => errors.filter((entry) => entry.step === step).length), [119, 7]);
  const list = fixture(t, steps.map((step) => ({
    kind: 'enrich', id: step, action: 'tool_call', inputs: ['fixture_tool', '_row_id'],
    tool: { server: 'refusals', tools: [step], effect: { class: 'data_enrichment' } },
    args_map: { row: '_row_id' }, when: { conditions: [{ field: 'fixture_tool', operator: 'eq', value: step }] },
    outputs: { [`${step}_result`]: { type: 'string', description: 'Fixture result' } },
  })), errors.map((entry) => ({ _row_id: entry.record_id, fixture_tool: entry.step })));
  writeFileSync(join(list, 'denials.json'), JSON.stringify(Object.fromEntries(errors.map((entry) => [entry.record_id, entry.error]))));
  writeFileSync(join(list, 'denial.mjs'), `
    import { readFileSync } from 'node:fs';
    const data = JSON.parse(readFileSync(new URL('./denials.json', import.meta.url), 'utf8'));
    const reason = data[process.argv[2]];
    if (!reason) throw Error('Missing recorded provider denial.');
    process.stderr.write(reason + '\\n');
    process.exitCode = 1;
  `);
  writeFileSync(join(list, 'mcp.json'), JSON.stringify({ mcpServers: { refusals: {
    type: 'command', command: process.execPath, args: [join(list, 'denial.mjs')],
    tools: steps.map((slug) => ({
      slug, input_schema: { type: 'object', properties: { row: { type: 'string' } }, required: ['row'] },
      invoke: { argv: ['{{row}}'], result: 'stdout_json' },
    })),
  } } }));
  const result = command(list, 'pipeline', list);
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.equal(result.stderr.match(/^refused:spend_cap 126$/gm)?.length, 1, result.stderr + result.stdout);
  assert.match(result.stderr, /^  .*spend ledger: cap/m);
  const data = JSON.parse(result.stdout).result.pipeline;
  assert.equal(data.refusals[0].count, 126);
  inspect(list, (db) => {
    for (const entry of errors) {
      const row = db.prepare('SELECT * FROM records WHERE _row_id=?').get(entry.record_id);
      assert.equal(row[`${entry.step}__status`], 'refused:spend_cap');
      assert.equal(row.disqualified_at || '', '');
    }
    assert.equal(db.prepare('SELECT count(*) AS n FROM refusals').get().n, 126);
  });
  const empty = command(list, 'pipeline', list, '--where', "_row_id='none'");
  assert.equal(empty.status, 1, empty.stdout);
  assert.match(empty.stderr, /Pipeline selected zero records/);
});

test('phase 2 observes an eight-hour stall at the recorded station and all status formats', async (t) => {
  const list = fixture(t, [{ kind: 'review', id: 'strict_email_gate' }], sample(50));
  await runPipelineDataflow({ listDir: list, clock: '2026-12-10T10:30:00.000Z' });
  const args = ['status', list, '--as-of', '2026-12-10T12:00-07:00'];
  const waiting = command(list, ...args, '--stages', '--stalls', '--refusals', '--json');
  assert.equal(waiting.status, 1, waiting.stderr + waiting.stdout);
  const sections = JSON.parse(waiting.stdout);
  assert.equal(sections.stages?.rows[0].waiting, 50, waiting.stdout);
  assert.equal(sections.stages.rows[0].oldest_age_min, 510);
  assert.equal(sections.stalls.rows[0].flag, 'STALL');
  assert.equal(sections.stages.as_of, '2026-12-10T19:00:00.000Z');
  const markdown = command(list, ...args, '--md');
  assert.match(markdown.stdout, /^## summary\n/m);
  assert.match(markdown.stdout, /\| Flow \| STALL strict_email_gate/);
  assert.doesNotMatch(markdown.stdout, /median_age_min|^## stages/m);
  assert.equal(sections.stages.rows[0].evidence, 'observed');
  assert.equal(JSON.parse(command(list, ...args, '--stage', 'strict_email_gate', '--json').stdout).stage.rows.length, 61);
});

test('historical status counts real passes and parks, with observation priority and as-of fences', (t) => {
  const steps = [
    { kind: 'filter', id: 'gate', type: 'field_check', on_fail: 'drop', conditions: [] },
    { kind: 'review', id: 'review' },
  ];
  const list = fixture(t, steps, ['waiting', 'drop', 'skip', 'new', 'projection', 'observed'].map((_row_id) => ({ _row_id })));
  const db = openListDb({ listDir: list, readonly: false });
  ensureFactorySchema(db);
  ensureRecordColumns({ db, columns: ['review__status'] });
  const event = (id, step, pass, reason, at) => db.prepare(`
    INSERT INTO pipeline_events(event_id,record_id,step_id,kind,passed,reason,occurred_at)
    VALUES (?,?,?,?,?,?,?)
  `).run(`${id}-${step}-${at}`, id, step, step === 'gate' ? 'filter' : 'review', pass, reason, at);
  const old = '2026-12-10T11:00:00.000Z';
  event('waiting', 'gate', 1, '', '2026-12-10T18:30:00.000Z');
  event('waiting', 'review', 0, 'awaiting_review', '2026-12-10T18:31:00.000Z');
  event('drop', 'gate', 0, 'failed business fit', old);
  event('drop', 'review', 0, 'skipped:record_dropped', old);
  event('skip', 'gate', 1, '', old);
  event('skip', 'review', 0, 'skipped:unresolved_dependencies:gate', old);
  event('new', 'review', 0, 'awaiting_review', '2026-12-10T19:00:01.000Z');
  event('observed', 'review', 0, 'awaiting_review', old);
  db.prepare('UPDATE records SET updated_at=?,_updated_at=?,review__status=? WHERE _row_id=?')
    .run(old, old, 'refused:review_hold', 'projection');
  db.prepare('INSERT INTO stage_transitions(record_id,stage,entered_at,config_sha) VALUES (?,?,?,?)')
    .run('observed', 'review', '2026-12-10T17:00:00.000Z', 'fixture');
  db.close();

  const args = ['status', list, '--as-of', '2026-12-10T19:00:00Z'];
  const out = JSON.parse(command(list, ...args, '--stage', 'review', '--stages', '--json').stdout);
  assert.equal(out.stages.rows[0].waiting, 1);
  assert.equal(out.stages.rows[0].advanced_1h, 1);
  assert.equal(out.stages.rows[0].yield, 2 / 3);
  assert.equal(out.stage.rows[0].waiting, 3);
  assert.equal(out.stage.rows[0].oldest_age_min, 480);
  assert.equal(out.stage.rows[0].evidence, 'mixed');
  assert.deepEqual(Object.fromEntries(out.stage.rows.slice(1).map((row) => [row.record_id, row.evidence])),
    { observed: 'observed', waiting: 'derived', projection: 'derived' });
});

test('status uses the enabled agency share and local calendar day', (t) => {
  const list = fixture(t, [], []);
  mkdirSync(join(list, 'agency', 'lanes', 'copy'), { recursive: true });
  mkdirSync(join(list, 'agency', 'shared'));
  writeFileSync(join(list, 'agency', 'shared', 'spend-caps.json'), JSON.stringify({
    day_cap_usd: 260, lanes: { 'factory-fixture': 30 }, timezone: 'America/Denver',
  }));
  const copy = join(list, 'agency', 'lanes', 'copy');
  writeFileSync(join(copy, 'outbound.yaml'), 'list: {name: factory-fixture}\n');
  const db = openListDb({ listDir: copy, readonly: false });
  const cost = db.prepare("INSERT INTO cost_events(id,step_id,usd_cost,occurred_at) VALUES (?,'fixture',?,?)");
  cost.run('prior-local-day', 9, '2026-12-10T06:59:00.000Z');
  cost.run('current-local-day', 1, '2026-12-10T07:00:00.000Z');
  cost.run('same-local-day-next-utc-day', 2, '2026-12-11T01:00:00.000Z');
  db.close();
  const spend = (enabled) => {
    const result = spawnSync(process.execPath, [cli, 'status', copy, '--spend', '--json', '--as-of', '2026-12-11T06:00:00Z'], {
      encoding: 'utf8', env: { ...process.env, AO_GLOBAL_ROOT: join(list, 'global'), AGENCY_SPEND_LEDGER: enabled },
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return JSON.parse(result.stdout).spend.rows[0];
  };
  assert.deepEqual(spend('1'), { day: '2026-12-10', timezone: 'America/Denver', spent_usd: 3, reserved_usd: 0, share_usd: 30 });
  assert.deepEqual(spend('0'), { day: '2026-12-11', timezone: 'UTC', spent_usd: 2, reserved_usd: 0, share_usd: null });
});

test('phase 3 samples disjoint batches at 10, 15, 20, 25 and 30, then decays, raises and stops', async (t) => {
  const all = sample(30);
  const list = fixture(t, [{ kind: 'filter', id: 'station', type: 'field_check', inputs: ['business_name'], conditions: [{ field: 'business_name', operator: 'is_not_empty' }] }], all);
  const run = async (start, end) => {
    const ids = all.slice(start, end).map((row) => `'${row._row_id}'`).join(',');
    return runPipelineDataflow({ listDir: list, where: `_row_id IN (${ids})` });
  };
  const canary = (action, ...args) => {
    const result = command(list, 'canary', action, list, ...args);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return JSON.parse(result.stdout).result;
  };
  await run(0, 9);
  assert.equal(canary('list').batches.length, 0);
  for (const end of [10, 15, 20, 25, 30]) {
    await run(end === 10 ? 9 : end - 5, end);
    const { batches } = canary('list');
    assert.equal(batches.length, (end - 5) / 5);
    assert.equal(batches.at(-1).size, 5);
    assert.equal(batches.at(-1).config_sha, configDigest(list));
  }
  const members = [1, 2, 3, 4, 5].flatMap((seq) => canary('show', String(seq)).members.map((row) => row.record_id));
  assert.equal(new Set(members).size, 25);
  const reviews = [1, 2, 3, 4, 5].map((seq) => canary('review', String(seq), '--verdict', 'pass'));
  assert.deepEqual(reviews.map((entry) => entry.fraction), [0.9, 0.8, 0.7, 0.6, 0.5]);
  const add = sample(20, 'later');
  {
    const db = openListDb({ listDir: list, readonly: false });
    for (const row of add) upsertRecord({ db, row: { business_name: row._row_id, ...row } });
    db.close();
  }
  await runPipelineDataflow({ listDir: list, where: "_row_id LIKE 'later-%'" });
  assert.equal(canary('review', '6', '--verdict', 'fail', '--note', 'one-off: fixture').fraction, 0.6);
  const stopped = canary('review', '7', '--verdict', 'fail', '--note', 'class: fixture');
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.fraction, 0.7);
  for (const name of ['run', 'pipeline']) {
    const refused = command(list, name, list);
    assert.equal(refused.status, 1);
    assert.match(refused.stdout + refused.stderr, /ANDON stopped/);
  }
  assert.equal(command(list, 'status', list, '--spend', '--json').status, 1);
  assert.equal(canary('resume', '--decision', 'Lead checked the class', '--reviewer', 'lead').stopped, false);
  inspect(list, (db) => {
    assert.equal(db.prepare("SELECT count(*) AS n FROM records WHERE coalesce(disqualified_at,'')!=''").get().n, 0);
    assert.equal(db.prepare("SELECT decided_by FROM canary_decisions").get().decided_by, 'lead');
  });
});

test('refusal recognition is closed and preserves ordinary terminal rejects', () => {
  for (const [reason, code] of [
    ['spend ledger: cap $8 reached', 'spend_cap'],
    ['Tool budget exceeded for provider', 'spend_cap'],
    ['skipped:enrichment_ceiling', 'spend_cap'],
    ['wallet floor: insufficient balance', 'wallet_floor'],
    ['HTTP 429: Too Many Requests', 'rate_limited'],
    ['Monid submit is awaiting an acknowledged run ID', 'monid_ack_pending'],
    ['monid_lease_expired: reconcile original', 'monid_lease_expired'],
    ['awaiting_review', 'review_hold'],
    ['timed out waiting for contact lock', 'lock_wait'],
    ['Email address failed verification', undefined],
  ]) assert.equal(refusalCode(reason), code);
});
