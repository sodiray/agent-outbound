import { createHash } from 'node:crypto';
import { factoryPreparation } from '../dist/orchestrator/pipeline/factory-preparation.js';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { estimateFactorySlice, factorySliceSpend } from '../dist/commands/factory-budget.js';
import { assessSliceToolFailures, classifyToolFailure } from '../dist/orchestrator/pipeline/factory-tool-errors.js';
import { watchFactory } from '../dist/commands/factory-watch.js';
import { readWalletObservations, refreshWalletObservations } from '../dist/commands/factory-observations.js';
import { contactQueue, readContactQueue, withFactoryQueue } from '../dist/orchestrator/runtime/factory-queue.js';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runPipelineDataflow } from '../dist/orchestrator/pipeline/dataflow.js';
import { configDigest, ensureFactorySchema, refusalCode, terminalArrival } from '../dist/orchestrator/pipeline/factory-line.js';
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

test('cold backlog, active stall and ended-run grace retain station ages', async (t) => {
  const list = fixture(t, [{ kind: 'review', id: 'strict_email_gate' }], sample(50));
  await runPipelineDataflow({ listDir: list, clock: '2026-12-10T10:30:00.000Z' });
  const args = ['status', list, '--as-of', '2026-12-10T12:00-07:00'];
  const waiting = command(list, ...args, '--stages', '--stalls', '--refusals', '--json');
  assert.equal(waiting.status, 0, waiting.stderr + waiting.stdout);
  const sections = JSON.parse(waiting.stdout);
  assert.equal(sections.stages?.rows[0].waiting, 50, waiting.stdout);
  assert.equal(sections.stages.rows[0].oldest_age_min, 510);
  assert.equal(sections.stalls.rows[0].flag, 'BACKLOG');
  assert.equal(sections.stages.as_of, '2026-12-10T19:00:00.000Z');
  const markdown = command(list, ...args, '--md');
  assert.match(markdown.stdout, /^## summary\n/m);
  assert.match(markdown.stdout, /\| Backlog \| 50 waiting outside live slice/);
  assert.doesNotMatch(markdown.stdout, /median_age_min|^## stages/m);
  const all = command(list, ...args, '--all', '--json');
  assert.equal(all.status, 0, all.stdout + all.stderr);
  assert.ok(JSON.parse(all.stdout).summary.rows.every((row) => typeof row.lane === 'string'));
  assert.equal(sections.stages.rows[0].evidence, 'observed');
  assert.equal(JSON.parse(command(list, ...args, '--stage', 'strict_email_gate', '--json').stdout).stage.rows.length, 61);
  const active = join(list, '.outbound/factory-run-active.json');
  const started_at = '2026-12-10T18:40:00.000Z';
  const writeRun = (ended_at, stall) => writeFileSync(active, JSON.stringify({ pid: process.pid, started_at, ended_at, stall,
    slice:{phase:'pipeline',ids:['row-001'],count:1,started_at} }));
  const flowAt = (time) => command(list, 'status', list, '--as-of', `2026-12-10T${time}:00Z`);
  writeRun();
  assert.match(flowAt('18:40').stdout, /\| Flow \| clear/);
  assert.equal(flowAt('18:49').status, 0);
  assert.equal(flowAt('18:50').status, 1);
  assert.match(flowAt('18:50').stdout, /STALL strict_email_gate/);
  const observed = JSON.parse(command(list,'status',list,'--as-of','2026-12-10T18:50:00Z','--stalls','--json').stdout);
  const stall = observed.stalls.rows.find((row) => row.flag === 'STALL');
  assert.equal(stall.waiting,1);
  assert.equal(observed.stalls.rows.find((row) => row.flag==='BACKLOG').waiting,49);
  writeRun('2026-12-10T18:51:00.000Z',stall);
  assert.equal(flowAt('19:01').status, 1);
  assert.match(flowAt('19:02').stdout, /Backlog/);
  writeRun('2026-12-10T18:45:00.000Z');
  assert.equal(flowAt('18:52').status, 0);
});

test('wallet reads cache success, preserve the last good timestamp through failure and recover', async (t) => {
  const list = fixture(t, [], []);
  const state = { now: Date.now(), calls: 0, fail: false };
  const clock = () => state.now;
  const stamp = () => new Date(clock()).toISOString();
  const observe = { monid: async () => {
    state.calls++;
    if (state.fail) throw new Error('fixture unreachable');
    return 7;
  } };
  const refresh = () => refreshWalletObservations(list, ['monid'], observe, clock);
  await refresh();
  const observed = stamp();
  state.now += 599_000;
  await refresh();
  assert.equal(state.calls, 1);
  state.fail = true;
  state.now += 1_000;
  await refresh();
  const outage = stamp();
  assert.deepEqual(readWalletObservations(list, stamp()), [
    { wallet: 'monid', balance_usd: 7, observed_at: observed, state: `unreachable since ${outage}` },
  ]);
  state.now += 600_000;
  await refresh();
  assert.match(readWalletObservations(list, stamp())[0].state, new RegExp(outage.replace('.', '\\.')));
  state.fail = false;
  state.now += 600_000;
  await refresh();
  assert.deepEqual(readWalletObservations(list, stamp()), [
    { wallet: 'monid', balance_usd: 7, observed_at: stamp(), state: 'observed' },
  ]);
});

test('slice estimator uses local row medians, parent fallback, and actual spend after settlement', (t) => {
  const rows = sample(4, 'estimate');
  const step = { kind: 'enrich', id: 'contact', model: 'openai/gpt-4o-mini', outputs: { email: { type: 'string' } } };
  const list = fixture(t, [step], rows);
  const db = openListDb({ listDir: list, readonly: false });
  t.after(() => db.close());
  const at = new Date().toISOString();
  const add = db.prepare('INSERT INTO cost_events(id,step_id,record_id,usd_cost,provider,occurred_at) VALUES (?,?,?,?,?,?)');
  for (const [index, price] of [.01,.03,.14].entries()) add.run(String(index),'pipeline_enrich:legacy',`historic-${index}`,price,'openai',at);
  const policy = { default_row_estimate_usd: .10, contact_steps: ['contact'], cost_history: { contact: { history_step_ids: ['legacy'] } } };
  const args = { db, listDir:list, lane:'factory-fixture', steps:[step],rows,additional:0,sourceUsd:0,policy };
  const priced = estimateFactorySlice(args);
  assert.deepEqual(priced.basis.steps, [{ step:'contact', rows:4,basis:'lane',history_rows:3,usd_per_row:.03 }]);
  assert.equal(priced.estimate_usd,.12);
  const parent = fixture(t, [step], []);
  const template = parent.split('/').at(-1);
  const parentDb = openListDb({ listDir: parent, readonly: false });
  parentDb.prepare('INSERT INTO cost_events(id,step_id,record_id,usd_cost,occurred_at) VALUES (?,?,?,?,?)')
    .run('parent','contact','parent-row',.05,at);
  parentDb.close();
  // Force the local database to lack the current step's history.
  const inherited = estimateFactorySlice({ ...args, template, policy: { ...policy, cost_history: {} } });
  assert.equal(inherited.basis.steps[0].basis, 'template');
  assert.equal(inherited.estimate_usd,.20);
  const spent = factorySliceSpend({ db,listDir:list,lane:'factory-fixture',since:at });
  assert.ok(Math.abs(spent.actual_usd-.18)<1e-9);
  assert.equal(spent.open_usd,0);
});

test('blocking watch sees a batch formed after start, immediately sees an open batch, and times out', async (t) => {
  const steps = [{ id: 'qualify', kind: 'filter', type: 'field_check', conditions: [] }];
  const list = fixture(t, steps, sample(10));
  const child = spawn(process.execPath, [cli, 'watch', list, 'next-canary', '--timeout', '10s', '--interval', '30ms', '--json'], {
    env: { ...process.env, AO_GLOBAL_ROOT: join(list, 'global') },
  });
  const output = { stdout: '', stderr: '' };
  child.stdout.on('data', (chunk) => { output.stdout += chunk; });
  child.stderr.on('data', (chunk) => { output.stderr += chunk; });
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.once('close', resolve);
  });
  await sleep(500);
  assert.equal(child.exitCode, null);
  await runPipelineDataflow({ listDir: list });
  assert.equal(await done, 0, output.stderr);
  const event = JSON.parse(output.stdout);
  assert.equal(event.condition, 'next-canary');
  assert.equal(event.result.members.length, 5);
  assert.ok(event.result.evidence.length >= 5);
  const immediate = command(list, 'watch', list, 'next-canary', '--timeout', '10ms', '--json');
  assert.equal(immediate.status, 0, immediate.stderr);
  assert.deepEqual(JSON.parse(immediate.stdout).result, event.result);
  const timeout = command(list, 'watch', list, 'stall', '--timeout', '30ms', '--interval', '10ms', '--md');
  assert.equal(timeout.status, 2, timeout.stderr);
  assert.match(timeout.stdout, /nothing happened[\s\S]*## summary/);
});

test('canary show and watch render cleared record-level mailboxes and respect the selected contact row', (t) => {
  const rows = ['shared', 'named', 'active', 'primary', 'blank'].map((_row_id) => ({ _row_id }));
  const list = fixture(t, [], rows);
  const file = join(list, 'outbound.yaml');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  const canary = { ...policy, first_at: 5 };
  writeFileSync(file, JSON.stringify({ ...config, canary }));
  const db = openListDb({ listDir: list, readonly: false });
  ensureFactorySchema(db);
  ensureRecordColumns({ db, columns: [
    'lead_email', 'lead_name', 'lead_title', 'contact_type', 'shared_inbox_email', 'email_readiness',
    'bounceban_verdict', 'verification_verdict', 'cms_match_basis', 'operating_model', 'active_contact_id',
  ] });
  db.prepare(`UPDATE records SET lead_email='info@clinic.test', shared_inbox_email='info@clinic.test',
    contact_type='shared_inbox', email_readiness='strict', bounceban_verdict='valid',
    verification_verdict='old-person-verdict', cms_match_basis='name_zip', operating_model='skilled_home_health'
    WHERE _row_id='shared'`).run();
  db.prepare(`UPDATE records SET lead_email='buyer@clinic.test', lead_name='Named Buyer', lead_title='COO',
    email_readiness='strict', bounceban_verdict='valid', verification_verdict='confirmed'
    WHERE _row_id IN ('named','active','blank')`).run();
  db.prepare("UPDATE records SET active_contact_id='selected' WHERE _row_id='active'").run();
  const contact = db.prepare(`INSERT INTO contacts
    (contact_id,row_id,full_name,title,email,email_verification_status,is_primary,created_at,updated_at)
    VALUES (?, ?, ?, 'Director', ?, ?, ?, '2026-01-01', '2026-01-01')`);
  contact.run('wrong', 'active', 'Primary Person', 'primary@clinic.test', 'valid', 1);
  contact.run('selected', 'active', 'Active Person', 'active@clinic.test', 'verified', 0);
  contact.run('small', 'primary', 'Primary Choice', 'primary@clinic.test', 'valid', 1);
  contact.run('empty', 'blank', 'Blank Contact', '', '', 1);
  const sha = configDigest(list);
  for (const { _row_id } of rows) terminalArrival(db, list, _row_id, canary, sha, new Date().toISOString());
  db.close();
  const show = command(list, 'canary', 'show', list, '1', '--json');
  assert.equal(show.status, 0, show.stderr + show.stdout);
  const result = JSON.parse(show.stdout).result;
  const members = Object.fromEntries(result.members.map((row) => [row.record_id, row]));
  assert.deepEqual(
    [members.shared.contact_email, members.shared.contact_type, members.shared.email_readiness,
      members.shared.email_verification_status, members.shared.identity_verdict,
      members.shared.cms_match_basis, members.shared.operating_model],
    ['info@clinic.test', 'shared_inbox', 'strict', 'valid', '', 'name_zip', 'skilled_home_health'],
  );
  assert.deepEqual([members.named.contact_name, members.named.contact_title, members.named.contact_type, members.named.identity_verdict],
    ['Named Buyer', 'COO', 'person', 'confirmed']);
  assert.deepEqual([members.active.contact_name, members.active.contact_email, members.active.email_verification_status,
    members.active.email_readiness, members.active.identity_verdict], ['Active Person', 'active@clinic.test', 'verified', '', '']);
  assert.equal(members.primary.contact_name, 'Primary Choice');
  assert.equal(members.blank.contact_email, '');
  const watch = command(list, 'watch', list, 'next-canary', '--timeout', '50ms', '--json');
  assert.equal(watch.status, 0, watch.stderr + watch.stdout);
  assert.deepEqual(JSON.parse(watch.stdout).result, result);
  const md = command(list, 'watch', list, 'next-canary', '--timeout', '50ms', '--md');
  assert.equal(md.status, 0, md.stderr + md.stdout);
  assert.match(md.stdout, /info@clinic\.test \| shared_inbox \| strict \| valid/);
});

test('blocking watch returns a new journal refusal and the final active-run slice', async (t) => {
  const list = fixture(t, [], []);
  const log = join(list, '.outbound/logs/factory-run-abc123.jsonl');
  const marker = join(list, '.outbound/factory-run-active.json');
  const old = new Date(Date.now() - 60_000).toISOString();
  const activeAt = new Date(Date.now() - 30_000).toISOString();
  const historicalStop = { event: 'stop', at: old, reason: 'target', exit: 0 };
  writeFileSync(join(list, '.outbound/logs/factory-run-abb123.jsonl'), JSON.stringify(historicalStop) + '\n');
  const append = (event) => {
    const at = new Date().toISOString();
    appendFileSync(log, JSON.stringify({ ...event, at }) + '\n');
    return at;
  };
  append({ event:'refusal',code:'wallet_floor',detail:'older refusal' });
  const idle = command(list, 'watch', list, 'run-end', '--timeout', '20ms', '--json');
  assert.equal(idle.status, 0, idle.stderr + idle.stdout);
  assert.equal(JSON.parse(idle.stdout).result.run.at, old);
  const since = command(list, 'watch', list, 'refusal', '--code', 'wallet_floor', '--since', old, '--timeout', '20ms', '--json');
  assert.equal(since.status, 0, since.stderr + since.stdout);
  assert.equal(JSON.parse(since.stdout).result.refusal.detail, 'older refusal');
  writeFileSync(marker, JSON.stringify({ started_at: activeAt, run_id: 'abc123', pid: process.pid }));
  const existing = command(list, 'watch', list, 'refusal', '--code', 'wallet_floor', '--timeout', '20ms', '--json');
  assert.equal(existing.status, 0, existing.stderr + existing.stdout);
  assert.equal(JSON.parse(existing.stdout).result.refusal.detail, 'older refusal');
  const start = (...args) => {
    const child = spawn(process.execPath, [cli,'watch',list,...args,'--timeout','8s','--interval','30ms','--json']);
    const result = { out:'',err:'' };
    child.stdout.on('data', (chunk) => { result.out += chunk; });
    child.stderr.on('data', (chunk) => { result.err += chunk; });
    return new Promise((resolve, reject) => {
      child.on('error',reject);
      child.once('close',(code) => {
        if (code !== 0) reject(new Error(result.err + result.out));
        else resolve(JSON.parse(result.out));
      });
    });
  };
  const refusal = start('refusal','--code','wallet_floor','--since',new Date().toISOString());
  const run = start('run-end').then((hit) => { assert.equal(hit.result.run.run_id, 'abc123'); return hit; });
  await sleep(600);
  writeFileSync(join(list, '.outbound/logs/factory-run-abc124.jsonl'),
    JSON.stringify({ ...historicalStop, at: new Date().toISOString() }) + '\n');
  await sleep(50);
  append({ event:'refusal',code:'spend_cap',detail:'other code' });
  append({ event:'refusal',code:'wallet_floor',detail:'new refusal' });
  append({ event:'slice',slice:2,ready:23,target:50 });
  const endedAt = append({ event:'stop',reason:'budget_preflight',exit:1 });
  writeFileSync(marker, JSON.stringify({ started_at: activeAt, ended_at: endedAt, run_id: 'abc123', pid: process.pid }));
  assert.equal((await refusal).result.refusal.detail,'new refusal');
  assert.equal((await run).result.final_slice.line,'Slice 2: 23/50 ready');
  assert.equal((await run).result.run.reason,'budget_preflight');
  const idleAny = command(list, 'watch', list, 'any', '--timeout', '20ms', '--json');
  assert.equal(idleAny.status, 2, idleAny.stderr + idleAny.stdout);
  const late = command(list, 'watch', list, 'run-end', '--timeout', '20ms', '--json');
  assert.equal(late.status, 0, late.stderr + late.stdout);
  assert.equal(JSON.parse(late.stdout).result.run.at, endedAt);
  assert.equal(JSON.parse(late.stdout).result.run.run_id, 'abc123');
});

test('watch any applies one cutoff to every event class and old canaries cannot mask new ones', async (t) => {
  const older = new Date(Date.now() - 21 * 60_000).toISOString();
  const olderStop = { event:'stop', at:older, reason:'no_candidates', exit:0 };
  const report = (list, since = '') => watchFactory({ list, condition:'any', since, timeout:'25ms', interval:'10ms', code:'' });
  const addBatch = (list, seq, at, verdict = null) => {
    const db = openListDb({ listDir:list, readonly:false });
    try {
      ensureFactorySchema(db);
      db.prepare(`INSERT INTO canary_batches(lane,seq,config_sha,created_at,size,through_transition,pass_floor,verdict,reviewed_at)
        VALUES ('fixture',?,'fixture',?,1,?,0.8,?,?)`).run(seq,at,seq,verdict,verdict ? at : null);
    } finally { db.close(); }
  };
  const inactive = fixture(t,[],[]);
  writeFileSync(join(inactive,'.outbound/logs/factory-run-90c180d3.jsonl'), JSON.stringify(olderStop)+'\n');
  const canary = fixture(t,[],[]);
  addBatch(canary,1,older);
  const andon = fixture(t,[],[]);
  addBatch(andon,1,older,'fail');
  addBatch(andon,2,older,'fail');
  const stall = fixture(t,[{kind:'review',id:'strict_email_gate'}],sample(1));
  await runPipelineDataflow({listDir:stall,clock:older});
  writeFileSync(join(stall,'.outbound/factory-run-active.json'),JSON.stringify({pid:process.pid,started_at:older,slice:{phase:'pipeline',ids:['row-001'],count:1,started_at:older}}));
  for (const [list,type] of [[inactive,'run-end'],[canary,'next-canary'],[andon,'andon'],[stall,'stall']]) {
    assert.equal((await report(list)).exit,2,type);
    assert.equal((await report(list,'1h')).condition,type);
  }
  const watch = watchFactory({ list:canary, condition:'any', timeout:'1s',interval:'10ms',code:'' });
  await sleep(30);
  addBatch(canary,2,new Date().toISOString());
  assert.equal((await watch).result.batch.seq,2);
});

test('watch any skips row deferrals and stale refusals, while explicit watches can read them', async (t) => {
  const list = fixture(t, [], [{ _row_id: 'pending' }]);
  const log = join(list, '.outbound/logs/factory-run-abc125.jsonl');
  const marker = join(list, '.outbound/factory-run-active.json');
  const activeAt = new Date(Date.now() - 60_000).toISOString();
  const older = new Date(Date.now() - 30_000).toISOString();
  writeFileSync(marker, JSON.stringify({ started_at: activeAt, run_id: 'abc125', pid: process.pid }));
  writeFileSync(log, JSON.stringify({ event:'refusal', code:'wallet_floor', detail:'old wallet', at:older }) + '\n');
  const insert = (code, detail, at) => {
    const db = openListDb({ listDir: list, readonly: false });
    try {
      ensureFactorySchema(db);
      db.prepare("INSERT INTO refusals(record_id,step_id,code,detail,occurred_at,run_id) VALUES ('pending','contact',?,?,?,'abc125')")
        .run(code, detail, at);
    } finally { db.close(); }
    appendFileSync(log, JSON.stringify({ event:'refusal',code,detail,at }) + '\n');
  };
  insert('monid_ack_pending','old row',older);
  const rearmed = command(list,'watch',list,'any','--timeout','30ms','--json');
  assert.equal(rearmed.status,2,rearmed.stderr + rearmed.stdout);
  const replay = command(list,'watch',list,'any','--since',activeAt,'--timeout','30ms','--json');
  assert.equal(JSON.parse(replay.stdout).result.refusal.code,'wallet_floor');
  const explicit = command(list,'watch',list,'refusal','--code','monid_ack_pending','--timeout','30ms','--json');
  assert.equal(JSON.parse(explicit.stdout).result.refusal.code,'monid_ack_pending');
  const child = spawn(process.execPath,[cli,'watch',list,'any','--timeout','8s','--interval','20ms','--json']);
  const done = new Promise((resolve,reject) => {
    const captured = { out:'',err:'' };
    child.stdout.on('data',(chunk) => { captured.out += chunk; });
    child.stderr.on('data',(chunk) => { captured.err += chunk; });
    child.on('error',reject);
    child.on('close',(code) => code === 0 ? resolve(JSON.parse(captured.out)) : reject(new Error(captured.err + captured.out)));
  });
  await sleep(650);
  insert('monid_lease_expired','new row',new Date().toISOString());
  await sleep(100);
  insert('wallet_floor','new wallet',new Date().toISOString());
  assert.equal((await done).result.refusal.detail,'new wallet');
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
  const dir = join(list, 'agency/shared/state');
  mkdirSync(dir);
  const ledger = new DatabaseSync(join(dir, 'spend.db'));
  ledger.exec(`CREATE TABLE reservations (lane TEXT,day TEXT,provider TEXT,state TEXT,estimate_usd REAL,
     billed_usd REAL,nominal_usd REAL,reserved_at TEXT,settled_at TEXT)`);
  const add = ledger.prepare(`INSERT INTO reservations VALUES (?,'2026-12-10',?,'settled',?,?,?,
    '2026-12-11T01:00:00Z',?)`);
  add.run('factory-fixture','monid:anyapi',3,2.5,3,'2026-12-11T01:30:00Z');
  add.run('factory-fixture','monid:hunterio',.5,null,.5,'2026-12-11T02:30:00Z');
  add.run('factory-fixture','openrouter',2,1.5,2,'2026-12-11T02:30:00Z');
  add.run('factory-fixture','monid:exa',.25,.2,.25,'2026-12-11T06:01:00Z');
  add.run('another-lane','monid:exa',3,3,3,'2026-12-11T02:30:00Z');
  ledger.close();
  assert.deepEqual(spend('1'), {
    day:'2026-12-10',timezone:'America/Denver',spent_usd:7.5,reserved_usd:.25,share_usd:30,
    ao_spend_usd:3,ledger_billed_usd:4,ledger_unbilled_usd:.5,monid_billed_usd:2.5,monid_unbilled_usd:.5,ledger_requests:4,
  });
  assert.equal(spend('0').spent_usd,2);

});

test('explicit enrichment rerun overrides only its own when and previews the same selected work', (t) => {
  const condition = { conditions: [{field:'business_name',operator:'is_empty'}] };
  const steps = ['qualify','downstream'].map((id) => ({
    id,kind:'enrich',action:'tool_call',inputs:['business_name'],when:condition,
    tool:{server:'fake',tools:[id.toUpperCase()],effect:{class:'data_lookup'}},
    output_map:{[id]:'verdict'},outputs:{[id]:{type:'string',description:'Fixture verdict'}},
    ...(id==='downstream' ? {depends_on:['qualify']} : {}),
  }));
  const list=fixture(t,steps,[{_row_id:'chosen'},{_row_id:'other'}]);
  const executable=join(list,'rerun.cjs');
  writeFileSync(executable,"require('node:fs').appendFileSync('rerun.calls',process.argv[2]+'\\n'); console.log(JSON.stringify({verdict:'recomputed'}));");
  writeFileSync(join(list,'mcp.json'),JSON.stringify({mcpServers:{fake:{
    type:'command',command:process.execPath,args:[executable],cwd:list,
    tools:steps.map(({id})=>({slug:id.toUpperCase(),input_schema:{type:'object'},invoke:{argv:[id],result:'stdout_json'}})),
  }}}));
  const scope=['pipeline',list,'--where',"_row_id='chosen'"];
  const before=command(list,...scope,'--dry-run');
  const dry=command(list,...scope,'--rerun-step','qualify','--dry-run');
  assert.equal(before.status,0,before.stderr);
  assert.equal(dry.status,0,dry.stderr);
  const counts=(r)=>JSON.parse(r.stdout).result.steps;
  assert.equal(counts(before)[0].would_enrich,0);
  assert.equal(counts(dry)[0].would_enrich,1);
  assert.equal(counts(dry)[1].would_enrich,0);
  const result=command(list,...scope,'--rerun-step','qualify');
  assert.equal(result.status,0,result.stderr+result.stdout);
  assert.equal(readFileSync(join(list,'rerun.calls'),'utf8'),'qualify\n');
  inspect(list,(db)=>{
    assert.deepEqual(db.prepare("SELECT qualify,downstream FROM records WHERE _row_id='chosen'").get(),{qualify:'recomputed',downstream:''});
    assert.equal(db.prepare("SELECT qualify FROM records WHERE _row_id='other'").get().qualify,'');
  });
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

test('a recorded clear survives rerun and configuration changes; park and restore produce one new arrival', async (t) => {
  const step = {
    id:'qualify',kind:'enrich',action:'tool_call',inputs:['business_name'],
    tool:{server:'fake',tools:['FIT'],effect:{class:'data_lookup'}},
    output_map:{fixture_tool:'verdict'},outputs:{fixture_tool:{type:'string',description:'Fixture verdict'}},
  };
  const list=fixture(t,[step],[{_row_id:'one'}]);
  const configPath=join(list,'outbound.yaml');
  const config=JSON.parse(readFileSync(configPath,'utf8'));
  writeFileSync(configPath,JSON.stringify({...config,canary:{...policy,batch_size:1,first_at:1}}));
  const fake = join(list,'fit.cjs');
  writeFileSync(fake,"console.log(JSON.stringify({verdict:'qualified'}));");
  writeFileSync(join(list,'mcp.json'),JSON.stringify({mcpServers:{fake:{
    type:'command',command:process.execPath,args:[fake],cwd:list,
    tools:[{slug:'FIT',input_schema:{type:'object'},invoke:{argv:[],result:'stdout_json'}}],
  }}}));
  const pipeline=(...args)=>command(list,'pipeline',list,...args);
  const batches=()=>JSON.parse(command(list,'canary','list',list).stdout).result;
  const first=pipeline();
  assert.equal(first.status,0,first.stdout+first.stderr);
  assert.equal(batches().batches.length,1);
  const beforeDigest=configDigest(list);
  appendFileSync(configPath,'\n');
  assert.notEqual(configDigest(list),beforeDigest);
  const rerun=pipeline('--rerun-step','qualify');
  assert.equal(rerun.status,0,rerun.stdout+rerun.stderr);
  assert.equal(JSON.parse(rerun.stdout).result.pipeline.by_step.qualify,1);
  assert.equal(batches().batches.length,1);
  const voided=command(list,'canary','void',list,'1','--note','fixture void');
  assert.equal(voided.status,0,voided.stdout+voided.stderr);
  assert.equal(JSON.parse(voided.stdout).result.released_records,1);
  assert.equal(batches().voided_count,1);
  assert.equal(batches().pending_count,0);
  const shown=JSON.parse(command(list,'canary','show',list,'1').stdout).result;
  assert.equal(shown.batch.verdict,'void');
  assert.deepEqual(shown.members.map(({record_id})=>record_id),['one']);
  assert.equal(pipeline('--rerun-step','qualify').status,0);
  assert.equal(batches().batches.length,0);
  const db=openListDb({listDir:list,readonly:false});
  db.prepare("UPDATE records SET disqualified_gate='park_fixture',disqualified_at=? WHERE _row_id='one'").run(new Date().toISOString());
  db.close();
  const restore=command(list,'rejected','restore',list,'--gate','park_fixture','--reason','Fixture evidence');
  assert.equal(restore.status,0,restore.stdout+restore.stderr);
  assert.equal(pipeline().status,0);
  assert.deepEqual(batches().batches.map(({seq})=>seq),[2]);
  assert.equal(pipeline().status,0);
  assert.deepEqual(batches().batches.map(({seq})=>seq),[2]);
});

test('a voided acquisition window is not re-used for an unrelated first arrival', async (t) => {
  const list=fixture(t,[{id:'qualify',kind:'filter',type:'field_check',inputs:['business_name'],
    conditions:[{field:'business_name',operator:'is_not_empty'}]}],[{_row_id:'one'},{_row_id:'two'}]);
  const configPath=join(list,'outbound.yaml');
  const config=JSON.parse(readFileSync(configPath,'utf8'));
  writeFileSync(configPath,JSON.stringify({...config,canary:{...policy,batch_size:1,first_at:1}}));
  await runPipelineDataflow({listDir:list,where:"_row_id='one'"});
  const result=command(list,'canary','void',list,'--from-seq','1','--through-seq','1','--note','fixture void');
  assert.equal(result.status,0,result.stdout+result.stderr);
  const out=JSON.parse(result.stdout).result;
  assert.equal(out.next_in,1);
  assert.deepEqual(out.sequences,[1]);
  await runPipelineDataflow({listDir:list,where:"_row_id='two'"});
  const batch=JSON.parse(command(list,'canary','show',list,'2').stdout).result;
  assert.deepEqual(batch.members.map(({record_id})=>record_id),['two']);
});

test('withdraw and re-clear produces one extra arrival under the same configuration', async (t) => {
  const list=fixture(t,[{id:'qualify',kind:'filter',type:'field_check',inputs:['business_name'],
    conditions:[{field:'business_name',operator:'is_not_empty'}]}],[{_row_id:'one'},{_row_id:'two'}]);
  const configPath=join(list,'outbound.yaml');
  const config=JSON.parse(readFileSync(configPath,'utf8'));
  writeFileSync(configPath,JSON.stringify({...config,canary:{...policy,batch_size:1,first_at:1}}));
  await runPipelineDataflow({listDir:list,where:"_row_id='one'"});
  await runPipelineDataflow({listDir:list,where:"_row_id='two'"});
  const receipt=command(list,'withdraw',list,'--since-batch','1','--from-step','qualify','--yes');
  assert.equal(receipt.status,0,receipt.stdout+receipt.stderr);
  const count=()=>JSON.parse(command(list,'canary','list',list).stdout).result.batches.length;
  assert.equal(count(),3);
  await runPipelineDataflow({listDir:list,where:"_row_id='two'"});
  assert.equal(count(),3);
  inspect(list,(db)=>{
    assert.equal(db.prepare("SELECT count(*) AS n FROM stage_transitions WHERE record_id='two' AND stage='@canary_arrival'").get().n,2);
    assert.equal(db.prepare("SELECT count(*) AS n FROM stage_transitions WHERE record_id='two' AND stage='@terminal'").get().n,1);
    assert.equal(db.prepare("SELECT disqualified_gate FROM records WHERE _row_id='two'").get().disqualified_gate,'');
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

test('withdrawal previews 26 scoped terminals, needs yes, and preserves upstream evidence', async (t) => {
  const gate = (id, depends_on = []) => ({
    kind: 'filter', id, depends_on, type: 'field_check', inputs: ['business_name'],
    conditions: [{ field: 'business_name', operator: 'is_not_empty' }],
  });
  const list = fixture(t, [gate('upstream'), gate('strict_email', ['upstream']), gate('final_gate', ['strict_email'])], sample(36));
  await runPipelineDataflow({ listDir: list });
  const args = ['withdraw', list, '--since-batch', '1', '--from-step', 'strict_email'];
  const scan = JSON.parse(command(list, ...args, '--dry-run').stdout).result;
  assert.equal(scan.count, 26);
  assert.deepEqual(scan.steps, ['strict_email', 'final_gate']);
  assert.equal(command(list, ...args).status, 1);
  const [prior, active, superseded] = scan.ids;
  mkdirSync(join(list, 'instantly'));
  writeFileSync(join(list, 'instantly/sent-log.jsonl'), [
    { row_id: active, email: 'sent@example.test' },
    { row_id: superseded, email: 'old@example.test', superseded_at: '2026-12-11T00:00:00Z' },
  ].map(JSON.stringify).join('\n'));
  const db = openListDb({ listDir: list, readonly: false });
  db.prepare('UPDATE records SET launched_at=?,contact_email=? WHERE _row_id=?')
    .run('2026-12-11T00:00:00Z', 'launched@example.test', prior);
  const protectedEvents = db.prepare("SELECT event_id FROM pipeline_events WHERE step_id='upstream' ORDER BY event_id")
    .all().map(({ event_id }) => event_id);
  db.close();
  const result = command(list, ...args, '--yes');
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(JSON.parse(result.stdout).result.suppress, 2);
  inspect(list, (db) => {
    assert.equal(db.prepare('SELECT count(*) AS n FROM records').get().n, 36);
    assert.equal(db.prepare('SELECT count(*) AS n FROM records WHERE factory_withdrawn_batch=1').get().n, 26);
    assert.equal(db.prepare('SELECT suppressed FROM records WHERE _row_id=?').get(active).suppressed, 1);
    assert.equal(db.prepare('SELECT suppressed FROM records WHERE _row_id=?').get(superseded).suppressed, 0);
    assert.equal(db.prepare('SELECT disqualified_at FROM records WHERE _row_id=?').get(superseded).disqualified_at, '');
    assert.deepEqual(db.prepare("SELECT event_id FROM pipeline_events WHERE step_id='upstream' ORDER BY event_id")
      .all().map(({ event_id }) => event_id), protectedEvents);
  });
});

test('bounded run sources 50 ready through the native DAG and logs review and wallet refusals', (t) => {
  const list = fixture(t, [], []);
  const config = JSON.parse(readFileSync(join(list, 'outbound.yaml'), 'utf8'));
  const cache = Array.from({ length: 55 }, (_, index) => ({
    placeId: `local-maps-${index}`,
    displayName: { text: index === 0 ? 'Review fixture' : `Local Maps ${index}` },
    formattedAddress: `${index + 1} Example Street, Boise, ID`,
  }));
  writeFileSync(join(list, 'maps-cache.json'), JSON.stringify(cache));
  writeFileSync(join(list, 'fixture-tools.mjs'), `
    import { appendFileSync, readFileSync } from 'node:fs';
    const name = process.argv[2];
    appendFileSync(new URL('./fake.calls', import.meta.url), name + '\\n');
    if (name === 'SOURCE') console.log(JSON.stringify({
      results: JSON.parse(readFileSync(new URL('./maps-cache.json', import.meta.url), 'utf8')),
    }));
    else console.log(JSON.stringify({ mailbox: 'verified-fixture' }));
  `);
  writeFileSync(join(list, 'mcp.json'), JSON.stringify({
    mcpServers: { fake: {
      type: 'command', command: process.execPath, args: [join(list, 'fixture-tools.mjs')],
      tools: ['SOURCE', 'CONTACT'].map((slug) => ({ slug, invoke: { argv: [slug], result: 'stdout_json' } })),
    } },
  }));
  config.factory_run = { slice_rows: 25, source_max_usd: 0.001, row_max_usd: 0.001,
    daily_share_usd: 1, wallets: ['local'], contact_steps: ['contact'] };
  config.source = { strategies: [{
    id: 'maps-cache', kind: 'keyword_geo', keywords: ['clinic'], geos: ['Boise, ID'],
    max_results: 55, max_pages: 1, tool: { server: 'fake', tools: ['SOURCE'] },
  }] };
  config.pipeline = [
    { id: 'qualify', kind: 'filter', type: 'field_check', inputs: ['business_name'],
      expect: { pass_rate: [0.35, 0.75] },
      conditions: [{ field: 'business_name', operator: 'is_not_empty' }] },
    { id: 'review', kind: 'review', depends_on: ['qualify'],
      when: { conditions: [{ field: 'business_name', operator: 'eq', value: 'Review fixture' }] } },
    { id: 'contact', kind: 'enrich', action: 'tool_call', depends_on: ['review'], inputs: ['business_name'],
      tool: { server: 'fake', tools: ['CONTACT'], effect: { class: 'data_lookup' } },
      output_map: { mailbox: 'mailbox' }, outputs: { mailbox: { type: 'string', description: 'Fake mailbox' } } },
    { id: 'verify', kind: 'filter', type: 'field_check', depends_on: ['contact'], inputs: ['mailbox'],
      conditions: [{ field: 'mailbox', operator: 'eq', value: 'verified-fixture' }] },
  ];
  writeFileSync(join(list, 'outbound.yaml'), JSON.stringify(config));
  const wallet = (balance_usd) => writeFileSync(join(list, '.outbound/wallet-balances.json'),
    JSON.stringify([{ wallet: 'local', balance_usd, observed_at: new Date().toISOString() }]));
  const args = ['run', list, '--until', '50', 'ready', '--budget', '0.20', '--max-rows', '55'];
  wallet(0.001);
  const denied = command(list, ...args);
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /refused:wallet_floor 1/);
  assert.throws(() => readFileSync(join(list, 'fake.calls')), { code: 'ENOENT' });
  const deniedLog = JSON.parse(denied.stdout).result.logfile;
  assert.match(readFileSync(deniedLog, 'utf8'), /"code":"wallet_floor"/);
  wallet(0.0261);
  const result = command(list, ...args);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const run = JSON.parse(result.stdout).result;
  assert.equal(run.ready, 50);
  assert.equal(run.considered, 51);
  assert.equal(run.slices, 3);
  const journal = readFileSync(run.logfile, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(journal.filter((entry) => entry.event === 'slice').length, 3);
  assert.ok(journal.some((entry) => entry.event === 'refusal' && entry.code === 'review_hold'));
  assert.match(result.stderr, /Slice 3: \+1 ready this run \(50\/50\) · 0 already ready/);
  assert.match(result.stderr, /refused:review_hold 1/);
  assert.equal(journal.filter((entry) => entry.event === 'yield' && entry.flag === 'YIELD').length, 2);
  assert.ok(journal.some((entry) => entry.event === 'yield' && entry.flag === 'warming'));
  assert.ok(journal.filter((entry) => entry.event === 'settlement').every((entry) => entry.spent_usd === 0 && entry.open_usd === 0));
  assert.equal(journal.find((entry) => entry.event === 'admission').basis.unseen_rows, 25);
  assert.match(result.stderr, /YIELD qualify 100.0%/);
  const latest = JSON.parse(command(list, 'status', list, '--yield', '--json').stdout).yield.rows;
  assert.deepEqual(latest, journal.filter((entry) => entry.event === 'slice').at(-1).yield);

  const counters = readFileSync(join(list, 'fake.calls'), 'utf8').split('\n');
  assert.equal(counters.filter((call) => call === 'CONTACT').length, 50);
});

test('bounded run attempts the most advanced 50 of 90 pending rows and counts only their arrivals', (t) => {
  const ready = sample(56, 'old-ready');
  const early = sample(40, 'early');
  const advanced = sample(50, 'advanced').map((row, index) => ({
    ...row, fixture_tool: index % 2 === 0 ? 'keep' : 'drop',
  }));
  const list = fixture(t, [
    { id: 'entry', kind: 'filter', type: 'field_check', inputs: ['business_name'],
      conditions: [{ field: 'business_name', operator: 'is_not_empty' }] },
    { id: 'qualified', kind: 'filter', type: 'field_check', depends_on: ['entry'], inputs: ['business_name'],
      conditions: [{ field: 'business_name', operator: 'is_not_empty' }] },
    { id: 'decide', kind: 'filter', type: 'field_check', depends_on: ['qualified'],
      expect: { pass_rate: [0.1, 0.9] }, inputs: ['fixture_tool'], on_fail: 'drop',
      conditions: [{ field: 'fixture_tool', operator: 'eq', value: 'keep' }] },
    { id: 'unused', kind: 'filter', type: 'field_check', depends_on: ['decide'],
      expect: { pass_rate: [0.1, 0.9] }, inputs: ['fixture_tool'],
      when: { conditions: [{ field: 'fixture_tool', operator: 'eq', value: 'never' }] },
      conditions: [{ field: 'fixture_tool', operator: 'is_not_empty' }] },
  ], [...ready, ...early, ...advanced]);
  const file = join(list, 'outbound.yaml');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...config, factory_run: {
    slice_rows: 10, source_max_usd: 0, daily_share_usd: 1, wallets: ['local'], contact_steps: ['decide'],
  } }));
  writeFileSync(join(list, '.outbound/wallet-balances.json'),
    JSON.stringify([{ wallet: 'local', balance_usd: 1, observed_at: new Date().toISOString() }]));
  const db = openListDb({ listDir: list, readonly: false });
  const stamp = '2026-01-01T00:00:00.000Z';
  ensureFactorySchema(db);
  for (const row of ready) terminalArrival(db, list, row._row_id, policy, 'old-config', stamp);
  const event = db.prepare(`
    INSERT INTO pipeline_events(event_id,record_id,step_id,kind,passed,reason,occurred_at)
    VALUES (?,?,?,'filter',1,'fixture pass',?)
  `);
  for (const row of advanced) {
    for (const step of ['entry', 'qualified']) event.run(`${row._row_id}:${step}`, row._row_id, step, stamp);
  }
  db.prepare("UPDATE records SET updated_at=? WHERE _row_id LIKE 'early-%'").run(stamp);
  db.close();
  const reply = command(list, 'run', list, '--until', '50', 'ready', '--budget', '1', '--max-rows', '50');
  assert.equal(reply.status, 1, reply.stderr + reply.stdout);
  const run = JSON.parse(reply.stdout).result;
  assert.ok(run, reply.stderr + reply.stdout);
  assert.deepEqual({ ready: run.ready, baseline: run.already_ready, count: run.considered, reason: run.stop },
    { ready: 25, baseline: 56, count: 50, reason: 'max_rows' });
  const slices = readFileSync(run.logfile, 'utf8').trim().split('\n').map(JSON.parse)
    .filter(({ event: kind }) => kind === 'slice');
  assert.equal(slices.length, 5);
  assert.deepEqual(slices.flatMap(({ candidate_ids }) => candidate_ids).sort(), advanced.map(({ _row_id }) => _row_id));
  assert.deepEqual(slices.map(({ ready_delta }) => ready_delta), [5, 5, 5, 5, 5]);
  assert.match(reply.stderr, /Slice 5: \+5 ready this run \(25\/50\) · 56 already ready/);
  assert.match(reply.stderr, /^fresh: entry 10 · qualified 10 · decide 10$/m);
  assert.doesNotMatch(reply.stderr, /warming unused|\(0 fresh decisions\)/);
});

test('keep-alive resumes the same wallet-gated run and starts fresh tranches to the total', async (t) => {
  const settings = (list,share=1) => {
    const file = join(list,'outbound.yaml');
    const config = JSON.parse(readFileSync(file,'utf8'));
    writeFileSync(file,JSON.stringify({...config,factory_run:{slice_rows:1,source_max_usd:0,
      default_row_estimate_usd:.02, daily_share_usd:share,wallets:['local'],contact_steps:['ready']}}));
    const tool = join(list,'clear.mjs');
    writeFileSync(tool, "console.log(JSON.stringify({done:'yes'}));");
    writeFileSync(join(list,'mcp.json'),JSON.stringify({mcpServers:{fixture:{
      type:'command',command:process.execPath,args:[tool],
      tools:[{slug:'CLEAR',invoke:{argv:[],result:'stdout_json'}}],
    }}}));
  };
  const step = {id:'ready',kind:'enrich',action:'tool_call',inputs:['business_name'],
    tool:{server:'fixture',tools:['CLEAR'],effect:{class:'data_enrichment'}},
    outputs:{done:{type:'string',description:'Fixture verdict'}},output_map:{done:'done'}};
  const args = (list) => ['run',list,'--keep-alive','--until','1','ready','--until-total','2',
    '--run-cap-usd','.05','--max-rows','5','--wallet-interval','.03','--where','rowid BETWEEN 1 AND 2'];
  const wallet = (list,balance) => {
    const file = join(list,'.outbound/wallet-balances.json');
    writeFileSync(file+'.pending',JSON.stringify([{wallet:'local',balance_usd:balance,observed_at:new Date().toISOString()}]));
    renameSync(file+'.pending',file);
  };
  const start = (list) => {
    const child = spawn(process.execPath,[cli,...args(list)],{env:{...process.env,AO_GLOBAL_ROOT:join(list,'global')}});
    const output = {stdout:'',stderr:''};
    child.stdout.on('data',(chunk) => {output.stdout+=chunk;});
    child.stderr.on('data',(chunk) => {output.stderr+=chunk;});
    const done = new Promise((resolve,reject) => {
      child.on('error',reject);
      child.on('close',(status) => resolve({...output,status}));
    });
    t.after(() => {if (child.exitCode === null) child.kill('SIGTERM');});
    return {child,done,output};
  };
  const waiting = async ({child,output}, message = 'waiting on wallet since') => {
    for (const _ of Array.from({length:160})) {
      if (output.stderr.includes(message)) return;
      if (child.exitCode !== null) break;
      await sleep(25);
    }
    assert.fail(output.stderr+output.stdout);
  };
  const status = (list) => JSON.parse(command(list,'status',list,'--supervisor','--json').stdout).supervisor.rows[0];

  const list = fixture(t,[step],sample(1));
  settings(list); wallet(list,0);
  const running = start(list);
  await waiting(running);
  assert.equal(status(list).phase,'waiting_wallet');
  assert.equal(status(list).slices,0);
  assert.match(command(list,'status',list).stdout,/supervisor alive since .* waiting on wallet since/);
  const source = spawn(process.execPath,['--input-type=module','-e',`
    import { contactQueue, readContactQueue, withFactoryQueue } from '${new URL('../dist/orchestrator/runtime/factory-queue.js',import.meta.url)}';
    import { openListDb, upsertRecord } from '${new URL('../dist/orchestrator/runtime/db.js',import.meta.url)}';
    const listDir = process.argv[1];
    await withFactoryQueue('lane:'+listDir, async () => {
      const db = openListDb({listDir,readonly:false});
      upsertRecord({db,row:{_row_id:'sourced-while-waiting',business_name:'Independent Source'}});
      upsertRecord({db,row:{_row_id:'out-of-scope-source',business_name:'Outside frozen predicate'}});
      db.close();
      console.log('source holds lane');
      process.stdin.resume();
      await new Promise((resolve) => process.stdin.once('end',resolve));
    });
  `,list],{env:{...process.env,AO_GLOBAL_ROOT:join(list,'global')}});
  const sourced = new Promise((resolve,reject) => {
    source.stdout.once('data',resolve);
    source.once('error',reject);
    source.once('exit',(code) => {if (code) reject(new Error('Source did not acquire the lane.'));});
  });
  try {
    assert.match(String(await sourced),/source holds lane/);
    wallet(list,1);
    await waiting(running,'waiting for lane lock');
    assert.equal(status(list).phase,'waiting_lane');
    assert.equal(status(list).slices,0);
  } finally { source.stdin.end(); }
  const finished = await running.done;
  assert.equal(finished.status,0,finished.stdout+finished.stderr);
  const completed = JSON.parse(finished.stdout).result;
  assert.deepEqual([completed.stop,completed.ready,completed.runs,completed.slices],['until_total',2,2,2]);
  assert.match(finished.stderr,/wallet floor cleared · resuming the same run/);
  assert.equal(status(list).phase,'complete');
  const journals = readdirSync(join(list,'.outbound/logs')).filter((f) => f.startsWith('factory-run-'));
  assert.equal(journals.length,2);
  const events=journals.flatMap((f)=>readFileSync(join(list,'.outbound/logs',f),'utf8').trim().split('\n').map(JSON.parse));
  const resumed = events.filter((row)=>row.event==='wallet_ready');
  assert.equal(resumed.length,1);
  assert.equal(resumed[0].cohort.count,2);
  assert.equal(events.filter((row)=>row.event==='refusal' && row.code==='wallet_floor').length,1);

  const bad = fixture(t,[step],sample(2));
  settings(bad); wallet(bad,0);
  const stopped = start(bad);
  await waiting(stopped);
  const db = openListDb({listDir:bad,readonly:false});
  db.prepare(`INSERT INTO canary_batches(lane,seq,config_sha,created_at,size,through_transition,pass_floor)
    VALUES ('fixture',1,'fixture',?,1,1,.8)`).run(new Date().toISOString());
  db.close();
  const failed = command(bad,'canary','review',bad,'1','--verdict','fail','--note','class: fixture mismatch');
  assert.equal(failed.status,0,failed.stdout+failed.stderr);
  const hard = await stopped.done;
  assert.equal(hard.status,1);
  assert.equal(status(bad).reason,'canary_fail');
  assert.match(command(bad,'status',bad).stdout,/supervisor stopped: canary_fail.*Canary batch 1 failed/);
  wallet(bad,1);
  assert.equal(command(bad,...args(bad)).status,1);
  assert.equal(command(bad,'canary','resume',bad,'--decision','fixture decision').status,0);
  assert.equal(command(bad,...args(bad)).status,0);

  const cap = fixture(t,[step],sample(2));
  settings(cap,.001);
  const refused = command(cap,...args(cap));
  assert.equal(refused.status,1,refused.stdout+refused.stderr);
  assert.equal(status(cap).reason,'spend_cap');
  assert.doesNotMatch(refused.stderr,/waiting on wallet/);

  const exhausted = fixture(t,[step],sample(1));
  settings(exhausted); wallet(exhausted,1);
  const noCandidates = command(exhausted,...args(exhausted));
  assert.equal(noCandidates.status,0,noCandidates.stdout+noCandidates.stderr);
  assert.match(noCandidates.stderr,/cohort exhausted: 0 pending/);

  const signalLane = fixture(t,[step],sample(2));
  settings(signalLane); wallet(signalLane,0);
  const interrupted = start(signalLane);
  await waiting(interrupted);
  interrupted.child.kill('SIGTERM');
  assert.equal((await interrupted.done).status,130);
  assert.equal(status(signalLane).reason,'interrupted');
});

test('a bounded run admits classified ownership and physically fences a dormant handoff', (t) => {
  const ownership = { id:'ownership',kind:'enrich',action:'tool_call',side_effecting:true,
    tool:{server:'fixture',tools:['OWNERSHIP'],effect:{class:'data_enrichment'}},
    output_map:{owned:'owned'},outputs:{owned:{type:'string',description:'Ownership verdict'}} };
  const handoff = { id:'handoff',kind:'action',side_effecting:true,depends_on:['ownership'],
    idempotency:{key_source:['_row_id'],scope:'list'},
    tool:{server:'fixture',tools:['ENROLL'],effect:{class:'human_contact',channel:'email'}},
    when:{conditions:[{field:'owned',operator:'eq',value:'yes'}]},inputs:['owned'] };
  const fixturePolicy = { slice_rows:1,source_max_usd:0,daily_share_usd:1,wallets:['local'],
    contact_steps:['ownership'],dormant_actions:['handoff'] };
  const list = fixture(t,[ownership,handoff],[{_row_id:'reviewed-maker'}]);
  const path = join(list,'outbound.yaml');
  const config = { ...JSON.parse(readFileSync(path,'utf8')), factory_run:fixturePolicy };
  writeFileSync(path,JSON.stringify(config));
  writeFileSync(join(list,'.outbound/wallet-balances.json'),JSON.stringify([
    {wallet:'local',balance_usd:1,observed_at:new Date().toISOString()},
  ]));
  const tool = join(list,'tool.mjs');
  writeFileSync(tool,`
    import { appendFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(join(list,'calls'))}, process.argv[2]+'\\n');
    console.log(JSON.stringify({owned:'yes'}));
  `);
  writeFileSync(join(list,'mcp.json'),JSON.stringify({mcpServers:{fixture:{
    type:'command',command:process.execPath,args:[tool],tools:['OWNERSHIP','ENROLL'].map((slug) =>
      ({slug,invoke:{argv:[slug],result:'stdout_json'}})),
  }}}));
  const checked = command(list,'config','validate',list);
  assert.equal(checked.status,0,checked.stderr+checked.stdout);
  const readback = JSON.parse(checked.stdout);
  assert.deepEqual((readback.result ?? readback).factory,{dormant_actions:['handoff'],local_enrichments:['ownership']},checked.stdout);
  const run = command(list,'run',list,'--until','1','ready','--budget','1','--max-rows','2','--where','rowid = 1');
  assert.equal(run.status,0,run.stderr+run.stdout);
  assert.equal(JSON.parse(run.stdout).result.ready,1);
  assert.match(run.stderr,/Dormant outbound actions: handoff/);
  assert.equal(readFileSync(join(list,'calls'),'utf8'),'OWNERSHIP\n');
  inspect(list,(db) => assert.equal(db.prepare("SELECT count(*) AS n FROM pipeline_events WHERE step_id='handoff'").get().n,0));
  const withSteps = (pipeline, dormant_actions = ['handoff']) =>
    ({ pipeline, factory_run:{ ...fixturePolicy,dormant_actions } });
  assert.throws(() => factoryPreparation(withSteps([ownership,handoff],[])),/handoff.*outbound/);
  assert.throws(() => factoryPreparation(withSteps([{ ...ownership,tool:{server:'x'} },handoff])),/ownership.*unclassified/);
  assert.throws(() => factoryPreparation(withSteps([{ ...ownership,waterfall:[handoff.tool] },handoff])),/ownership.*outbound/);
  assert.throws(() => factoryPreparation(withSteps([ownership,{ ...handoff,when:undefined }])),/conditional leaf/);
  assert.throws(() => factoryPreparation(withSteps([ownership,handoff,{...ownership,id:'after',depends_on:['handoff']}])),/conditional leaf/);
});

test('bounded where selects only the existing cohort, with no sourcing or historic arrivals', (t) => {
  const old = sample(8,'deep');
  const recent = sample(3,'shallow');
  const steps = [
    { id:'clear', kind:'filter', type:'field_check', on_fail:'drop', inputs:['business_name'],
      conditions:[{ field:'business_name',operator:'is_not_empty' }] },
  ];
  const list = fixture(t,steps,[...old,...recent]);
  const file = join(list,'outbound.yaml');
  const config = JSON.parse(readFileSync(file,'utf8'));
  writeFileSync(file,JSON.stringify({ ...config, source:{ strategies:[{
    id:'maps-cache',kind:'keyword_geo',keywords:['clinic'],geos:['Boise, ID'],
    max_pages:1,max_results:3,tool:{ server:'forbidden-source',tools:['SOURCE'] },
  }] }, factory_run:{ slice_rows:2, source_max_usd:1, default_row_estimate_usd:.01,
    daily_share_usd:1, wallets:['local'], contact_steps:['clear'] } }));
  writeFileSync(join(list,'.outbound/wallet-balances.json'),JSON.stringify([
    { wallet:'local', balance_usd:1, observed_at:new Date().toISOString() },
  ]));
  const db = openListDb({ listDir: list, readonly: false });
  try {
    ensureFactorySchema(db);
    terminalArrival(db,list,old[0]._row_id,policy,'old-config','2026-01-01T00:00:00.000Z');
  } finally { db.close(); }
  const park = command(list,'override','drop',list,recent[2]._row_id,'--reason','parked cohort row');
  assert.equal(park.status,0,park.stdout+park.stderr);
  const args = ['run',list,'--until','50','ready','--budget','.10','--max-rows','3','--where'];
  const result = command(list,...args,'rowid >= 9');
  assert.equal(result.status,0,result.stderr+result.stdout);
  const run = JSON.parse(result.stdout).result;
  assert.deepEqual([run.stop,run.already_ready,run.ready,run.considered],['no_candidates',1,2,2]);
  const slice = readFileSync(run.logfile,'utf8').trim().split('\n').map(JSON.parse).find(({ event }) => event === 'slice');
  assert.equal(slice.sourced,0);
  assert.deepEqual(slice.candidate_ids.sort(),recent.slice(0,2).map(({ _row_id }) => _row_id).sort());
  assert.match(result.stderr,/cohort: rowid >= 9 \(3\)/);
  const empty = command(list,...args,'rowid < 0');
  assert.match(empty.stderr,/no eligible candidates.*cohort: rowid < 0 \(0\)/i);
  assert.equal(empty.status,0,empty.stderr+empty.stdout);
  const invalid = command(list,...args,'missing_cohort_column = 1');
  assert.notEqual(invalid.status,0);
  assert.match(invalid.stdout+invalid.stderr,/missing_cohort_column/);
});

test('a lane whose whole roster is ready exits successfully without wallet admission', (t) => {
  const rows = sample(56);
  const list = fixture(t, [{ id: 'contact', kind: 'filter', type: 'field_check', inputs: ['business_name'],
    conditions: [{ field: 'business_name', operator: 'is_not_empty' }] }], rows);
  const file = join(list, 'outbound.yaml');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...config, factory_run: {
    slice_rows: 10, source_max_usd: 0, daily_share_usd: 1, wallets: ['monid'], contact_steps: ['contact'],
  } }));
  const db = openListDb({ listDir: list, readonly: false });
  ensureFactorySchema(db);
  for (const row of rows) terminalArrival(db, list, row._row_id, policy, 'old-config', '2026-01-01T00:00:00.000Z');
  db.close();
  const reply = command(list, 'run', list, '--until', '50', 'ready', '--budget', '1', '--max-rows', '50');
  assert.equal(reply.status, 0, reply.stderr + reply.stdout);
  const run = JSON.parse(reply.stdout).result;
  assert.deepEqual({ ready: run.ready, baseline: run.already_ready, count: run.considered, reason: run.stop },
    { ready: 0, baseline: 56, count: 0, reason: 'no_candidates' });
  assert.match(reply.stderr, /nothing to do/i);
  assert.doesNotMatch(readFileSync(run.logfile, 'utf8'), /"event":"admission"/);
});

test('install baselines 82 legacy clears and a later true arrival can allocate', async (t) => {
  const ready = sample(82, 'legacy').map((row) => ({ ...row, fixture_tool: 'ready' }));
  const list = fixture(t, [{ id: 'clear', kind: 'filter', type: 'field_check', inputs: ['fixture_tool'],
    conditions: [{ field: 'fixture_tool', operator: 'eq', value: 'ready' }] }], ready);
  const file = join(list, 'outbound.yaml');
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...cfg, canary: { ...policy, baseline_gate: 'clear', first_at: 5 }, factory_run: {
    slice_rows: 10, source_max_usd: 0, daily_share_usd: 1, wallets: ['local'], contact_steps: ['clear'],
  } }));
  const install = command(list, 'canary', 'baseline', list);
  assert.equal(install.status, 0, install.stderr + install.stdout);
  assert.equal(JSON.parse(install.stdout).result.baseline.length, 82);
  const run = command(list, 'run', list, '--until', '50', 'ready', '--budget', '1', '--max-rows', '100');
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.match(run.stderr, /\+0 ready this run \(0\/50\) · 82 already ready/);
  assert.equal(JSON.parse(run.stdout).result.considered, 0);
  const db = openListDb({ listDir: list, readonly: false });
  assert.equal(db.prepare('SELECT count(*) n FROM canary_batches').get().n, 0);
  const at = new Date().toISOString();
  assert.equal(db.prepare("SELECT count(*) n FROM stage_transitions WHERE stage='@baseline'").get().n, 82);
  for (const row of sample(5, 'new')) {
    upsertRecord({ db, row });
    terminalArrival(db, list, row._row_id, { ...policy, first_at: 5 }, configDigest(list), at);
  }
  assert.equal(db.prepare("SELECT count(*) n FROM canary_members WHERE record_id LIKE 'new-%'").get().n, 5);
  db.close();
});

test('bounded run defers a single custody refusal and watch prints the status refusal rows', (t) => {
  const list = fixture(t, [{ id: 'contact', kind: 'enrich', action: 'tool_call', inputs: ['_row_id'],
    tool: { server: 'fake', tools: ['CONTACT'], effect: { class: 'data_lookup' } },
    args_map: { row: '_row_id' }, output_map: { found: 'found' },
    outputs: { found: { type: 'string', description: 'Fake output' } } }], sample(4));
  const file = join(list, 'outbound.yaml');
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...cfg, factory_run: {
    slice_rows: 2, source_max_usd: 0, daily_share_usd: 5, wallets: ['local'], contact_steps: ['contact'],
  } }));
  writeFileSync(join(list, '.outbound/wallet-balances.json'),
    JSON.stringify([{ wallet: 'local', balance_usd: 5, observed_at: new Date().toISOString() }]));
  const tool = join(list, 'custody.mjs');
  writeFileSync(tool, `
    if (process.argv[2] === 'row-001') {
      console.error('monid_ack_pending'); process.exit(1);
    }
    console.log(JSON.stringify({found:'yes'}));
  `);
  writeFileSync(join(list, 'mcp.json'), JSON.stringify({ mcpServers: { fake: {
    type: 'command', command: process.execPath, args: [tool],
    tools: [{ slug: 'CONTACT', invoke: { argv: ['{{row}}'], result: 'stdout_json' } }],
  } } }));
  const run = command(list, 'run', list, '--until', '3', 'ready', '--budget', '2', '--max-rows', '4');
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.match(run.stderr, /deferred: 1 \(monid_ack_pending\)/);
  assert.equal(JSON.parse(run.stdout).result.ready, 3);
  inspect(list, (db) => {
    const row = db.prepare("SELECT wake_at,occurred_at FROM pipeline_events WHERE reason='deferred:monid_ack_pending'").get();
    assert.equal(Date.parse(row.wake_at)-Date.parse(row.occurred_at), 30*60_000);
  });
  const watch = command(list, 'watch', list, 'refusal', '--since', '1h', '--json');
  const status = command(list, 'status', list, '--refusals', '--since', '1h', '--json');
  assert.deepEqual(JSON.parse(watch.stdout).result.refusals, JSON.parse(status.stdout).refusals.rows);
  const markdown = command(list, 'watch', list, 'refusal', '--since', '1h', '--md');
  assert.match(markdown.stdout, /## refusals[\s\S]*\| monid_ack_pending \| 1 \|/);
});


test('tool cooldowns persist, skip old work and stop only at a repeat or half of a slice', async (t) => {
  const clock = '2026-12-11T10:29:15.279Z';
  const fault = (service, category) => classifyToolFailure('retryable enrichment error: '+JSON.stringify({
    retryable:true,failures:[{service,category}],
  }),clock,true);
  assert.equal(fault('first_party','http_403').wake_at,'2026-12-12T10:29:15.279Z');
  assert.equal(fault('exa_contents','http_429').refusal,'rate_limited');
  assert.equal(fault('exa_contents','enotfound').site_unreachable,false);
  assert.equal(fault('exa_contents','monid_ack_pending').wake_at,null);
  const steps = [{
    id: 'fetch_verify_site', kind: 'enrich', action: 'tool_call',
    inputs: ['business_name'], args_map: { name: 'business_name' }, tool: { server: 'fake-fetch', tools: ['FETCH'], effect: { class: 'data_lookup' } },
    output_map: { site_verified: 'site_verified' }, outputs: { site_verified: { type: 'string', description: 'Fixture' } },
  }];
  const runCase = (kind, labels, plan = {}) => {
    const list = fixture(t, steps, labels.map((label, i) => ({
      _row_id: `r-${String(i).padStart(3,'0')}`, business_name: label,
    })));
    const path = join(list, 'outbound.yaml');
    const config = JSON.parse(readFileSync(path, 'utf8'));
    config.factory_run = { slice_rows: 4, source_max_usd: 0, default_row_estimate_usd: 0.01,
      wallets: ['local'], daily_share_usd: 10, contact_steps: ['fetch_verify_site'] };
    writeFileSync(path, JSON.stringify(config));
    writeFileSync(join(list,'.outbound/wallet-balances.json'),JSON.stringify([
      {wallet:'local',balance_usd:1,observed_at:new Date().toISOString()},
    ]));
    writeFileSync(join(list,'fake.cjs'),`
      const fs = require('node:fs');
      const [label] = process.argv.slice(2);
      fs.appendFileSync('requests.log',label+'\\n');
      if (label !== 'ok') {
        if (label === 'broken') process.stderr.write('execution failed in command\\n');
        else if (label === 'transport') process.stderr.write('fetch failed\\n');
        else if (label === 'nxdomain') process.stderr.write('enrichment error: '+JSON.stringify({retryable:false,category:'nxdomain'}));
        else process.stderr.write('(node:13) ExperimentalWarning: SQLite is an experimental feature and might change at any time\\n'
          +'(Use \`node --trace-warnings ...\` to show where the warning was created)\\n'
          +'retryable enrichment error: '+JSON.stringify({retryable:true,failures:[{service:'first_party',category:label}]}));
        process.exitCode=1;
      } else console.log(JSON.stringify({site_verified:'yes'}));
    `);
    writeFileSync(join(list, 'mcp.json'), JSON.stringify({ mcpServers: { 'fake-fetch': {
      type:'command',command:process.execPath,args:[join(list,'fake.cjs')],cwd:list,
      tools:[{slug:'FETCH',input_schema:{type:'object',properties:{name:{type:'string'}}},
        invoke:{argv:['{{name}}'],result:'stdout_json'}}],
    }}}));
    if (plan.legacy || plan.custody) {
      const db = openListDb({listDir:list,readonly:false});
      db.prepare("INSERT INTO errored_events(run_id,record_id,step_id,kind,error,occurred_at) VALUES ('old',?,'fetch_verify_site','enrich',?,?)")
        .run('r-000', 'retryable enrichment error: '+JSON.stringify({retryable:true,failures:[{category:plan.custody ? 'monid_ack_pending' : 'http_521'}]}),new Date().toISOString());
      db.close();
    }
    const flags = plan.transport
      ? ['--keep-alive','--until-total','3','--run-cap-usd','1','--wallet-interval','0.02'] : ['--budget','1'];
    const result = command(list,'run',list,'--until','50','ready',...flags,'--max-rows',String(plan.max ?? labels.length));
    assert.ok(result.stdout, kind+' '+result.stderr);
    const payload = JSON.parse(result.stdout).result;
    const logfile = payload?.logfile ?? (plan.transport ? readdirSync(join(list,'.outbound/logs'))
      .filter((name) => name.startsWith('factory-run-')).map((name) => join(list,'.outbound/logs',name))[0] : undefined);
    assert.ok(logfile, kind+' '+result.stdout+' '+result.stderr);
    const events = readFileSync(logfile,'utf8').trim().split('\n').map(JSON.parse);
    return {list,result,payload,events};
  };
  const mixed = runCase('mixed', ['http_521','connect_timeout','http_429','und_err_socket','ok','ok','ok','ok']);
  assert.equal(mixed.payload.stop,'max_rows',mixed.result.stderr);
  assert.equal(mixed.payload.slices,2);
  assert.match(mixed.result.stderr,/deferred: 4/);
  assert.ok(!mixed.events.some((row) => row.code === 'tool_error'));
  inspect(mixed.list,(db) => {
    const rows = db.prepare("SELECT reason,wake_at,occurred_at FROM pipeline_events WHERE reason GLOB 'deferred:tool_error:*'").all();
    assert.equal(rows.length,4);
    for (const row of rows) {
      assert.equal(Date.parse(row.wake_at)-Date.parse(row.occurred_at), (row.reason.endsWith('http_429') ? 24 : 6)*3_600_000);
    }
  });
  const cooled = runCase('MEP origin transport', ['http_500','connect_timeout','http_502','econnreset','http_500','connect_timeout','etimedout','http_502','ok']);
  assert.equal(cooled.payload.stop,'max_rows',cooled.result.stderr);
  assert.ok(!cooled.events.some((entry) => entry.code === 'tool_error'));
  const again = runCase('repeat', ['crawl_empty_content','ok','ok','ok','crawl_empty_content','crawl_empty_content','crawl_empty_content','crawl_empty_content','ok']);
  assert.equal(again.payload.stop,'max_rows',again.result.stderr);
  assert.equal(again.payload.slices,3);
  assert.ok(!again.events.some((entry) => entry.code === 'tool_error'));
  const slices = again.events.filter(({event}) => event === 'slice');
  assert.deepEqual(slices.map(({deferred}) => deferred.categories), [{crawl_empty_content:1},{crawl_empty_content:4},{}]);
  assert.match(slices[1].summary_line,/deferred: 4 \(crawl_empty_content\)/);
  inspect(again.list,(db) => {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM pipeline_events WHERE reason='deferred:tool_error:crawl_empty_content'").get().n,5);
  });
  const permanent = runCase('half nondeferrable', ['nxdomain','broken','ok','ok','ok','ok']);
  assert.equal(permanent.payload.stop,'tool_error',permanent.result.stderr);
  assert.equal(permanent.payload.slices,1);
  inspect(permanent.list,(db) => {
    const row = db.prepare('SELECT disqualified_gate,disqualify_reason FROM records WHERE _row_id=?').get('r-000');
    assert.deepEqual(row,{disqualified_gate:'fetch_verify_site',disqualify_reason:'site_unreachable'});
    assert.deepEqual(db.prepare("SELECT record_id FROM pipeline_events WHERE COALESCE(wake_at,'')<>''").all(),[{record_id:'r-001'}]);
  });
  const skip = runCase('skip legacy', ['http_521','broken','ok','ok','ok','ok','ok','ok','ok'], {legacy:true,max:8});
  assert.equal(skip.payload.stop,'max_rows',skip.result.stderr);
  assert.equal(skip.payload.slices,2);
  assert.doesNotMatch(readFileSync(join(skip.list,'requests.log'),'utf8'),/http_521/);
  const provider = runCase('provider pause', ['transport','transport','transport','ok','ok','ok'], {transport:true});
  assert.equal(provider.payload.stop, 'until_total', provider.result.stderr);
  assert.equal(provider.events.filter(({event}) => event === 'provider_wait').length, 1);
  assert.equal(provider.events.filter(({event}) => event === 'provider_resume').length, 1);
  assert.deepEqual(readFileSync(join(provider.list,'requests.log'),'utf8').trim().split('\n').sort(), ['ok','ok','ok','transport','transport','transport']);
  const custody = runCase('pending original', ['monid_ack_pending','ok','ok','ok','ok','ok'], {custody:true,max:5});
  assert.equal(custody.payload.stop,'max_rows',custody.result.stderr);
  assert.doesNotMatch(readFileSync(join(custody.list,'requests.log'),'utf8'),/monid_ack_pending/);
});

test('contact batches from different lanes respect the shared FIFO and existing pacing floor', async () => {
  const key = 'fixture-contacts-' + Date.now();
  const order = [];
  const state = { firstStart: 0, secondStart: 0 };
  const first = withFactoryQueue(key, async () => {
    order.push('food-start');
    state.firstStart = Date.now();
    await sleep(70);
    order.push('food-done');
  }, 150);
  const second = withFactoryQueue(key, async () => {
    state.secondStart = Date.now();
    order.push('health');
  });
  const third = withFactoryQueue(key, async () => { order.push('mep'); });
  await Promise.all([first, second, third]);
  assert.deepEqual(order, ['food-start', 'food-done', 'health', 'mep']);
  assert.ok(state.secondStart - state.firstStart >= 140);
});

test('lineage requires named justification and warns on a mismatched producer guard', (t) => {
  const list = fixture(t, [], []);
  const root = join(list, 'lineage');
  mkdirSync(join(root, 'base'), { recursive: true });
  mkdirSync(join(root, 'child'));
  const when = { conditions: [{ field: 'business_name', operator: 'is_not_empty' }] };
  const make = (guard) => [
    { kind: 'enrich', id: 'identity', inputs: ['business_name'], when,
      outputs: { verdict: { type: 'string', description: 'Test identity verdict' } } },
    { kind: 'filter', id: 'gate', type: 'field_check', depends_on: ['identity'], inputs: ['verdict', 'business_name'],
      conditions: [{ field: 'verdict', operator: 'eq', value: 'verified' }], ...guard },
  ];
  const common = { ai: { default_model: 'openai/gpt-4o-mini' } };
  const child = join(root, 'child');
  const db = openListDb({ listDir: child, readonly: false });
  db.close();
  writeFileSync(join(root, 'base/outbound.yaml'), JSON.stringify({ ...common, pipeline: make({ when }) }));
  const file = join(child, 'outbound.yaml');
  const config = { ...common, extends: 'base', pipeline: make({}) };
  writeFileSync(file, JSON.stringify(config));
  const blocked = command(list, 'config', 'validate', child);
  assert.equal(blocked.status, 1, blocked.stderr + blocked.stdout);
  assert.match(blocked.stderr, /pipeline.gate.when/);
  assert.ok(JSON.parse(blocked.stdout).errors.some((error) => error.includes('Missing justify')));
  writeFileSync(file, JSON.stringify({ ...config, justify: { 'pipeline.gate.when': 'Review the intentionally absent verdict.' } }));
  const accepted = command(list, 'config', 'validate', child);
  assert.equal(accepted.status, 0, accepted.stderr + accepted.stdout);
  assert.ok(JSON.parse(accepted.stdout).warnings.some((warning) => warning.includes('the gate does not share')));
});


test('yield uses template history, switches at 200 distinct rows, and honors an explicit band', (t) => {
  const root = fixture(t, [], []);
  const child = join(root, 'child');
  const template = join(root, 'parent');
  mkdirSync(child);
  mkdirSync(template);
  const cutoff = '2026-12-11T07:00:00Z';
  const baseline = '2026-12-10T06:00:00.000Z';
  const current = '2026-12-11T06:59:00.000Z';
  const config = (extra = {}, expect) => ({
    pipeline: [{ kind: 'filter', id: 'gate', type: 'field_check', conditions: [],
      ...(expect ? { expect: { pass_rate: expect } } : {}) }], ...extra,
  });
  const childConfig = (extra, band) => writeFileSync(join(child, 'outbound.yaml'), JSON.stringify(config(extra, band)));
  writeFileSync(join(template, 'outbound.yaml'), JSON.stringify(config()));
  childConfig({ extends: 'parent' });
  const recordEvents = (list, rows) => {
    const db = openListDb({ listDir: list, readonly: false });
    const insert = db.prepare("INSERT INTO pipeline_events(event_id,record_id,step_id,kind,passed,reason,occurred_at) VALUES (?,?,'gate','filter',?,?,?)");
    const record = db.prepare('INSERT OR IGNORE INTO records(_row_id,business_name,created_at,updated_at) VALUES (?,?,?,?)');
    db.transaction(() => {
      for (const [id, passed, date, reason = ''] of rows) {
        record.run(id, id, date, date);
        insert.run(`${id}-${date}-${reason}`, id, passed, reason, date);
      }
    })();
    db.close();
  };
  const make = (n, prefix, outcome, date) => Array.from({ length: n }, (_, i) => [`${prefix}${i}`, outcome(i), date]);
  recordEvents(template, make(10, 'base-', (i) => Number(i < 8), baseline));
  recordEvents(child, [
    ...make(199, 'local-', () => 1, baseline),
    ['local-0', 1, '2026-12-10T06:59:00.000Z'],
    ['observed-fail', 0, current],
    ['skip', 0, current, 'skipped:unresolved_dependencies:verify'],
    ['park', 0, current, 'awaiting_review'],
    ['failure', 0, current, 'HTTP 429'],
    ['memo', 1, current, 'memoization_hit'],
    ['future', 1, '2026-12-11T07:00:01.000Z'],
  ]);
  const inspect = () => {
    const result = command(root, 'status', child, '--yield', '--as-of', cutoff, '--json');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout).yield.rows;
  };
  const fromTemplate = inspect()[0];
  assert.equal(fromTemplate.source, 'template');
  assert.equal(fromTemplate.reference_rows, 10);
  assert.equal(fromTemplate.expect[0].toFixed(2), '0.70');
  assert.equal(fromTemplate.expect[1].toFixed(2), '0.90');
  assert.equal(fromTemplate.passed, 0);
  assert.equal(fromTemplate.rejected, 1);
  assert.equal(fromTemplate.flag, 'YIELD');
  recordEvents(child, [['local-199', 1, baseline]]);
  assert.equal(inspect()[0].source, 'lane');
  assert.equal(inspect()[0].reference_rows, 200);
  assert.deepEqual(inspect()[0].expect, [0.9, 1]);
  childConfig({ extends: 'parent' }, [0.21, 0.37]);
  assert.equal(inspect()[0].source, 'explicit');
  assert.deepEqual(inspect()[0].expect, [0.21, 0.37]);
  childConfig({}, [0.8, 0.2]);
  assert.equal(command(root, 'status', child, '--yield').status, 1);
  childConfig({});
  assert.deepEqual(inspect(), []);
});

test('an expect-only config change keeps native tool memos fresh', (t) => {
  const list = fixture(t, [{
    kind: 'enrich', id: 'lookup', action: 'tool_call', inputs: [],
    tool: { server: 'fake', tools: ['LOOKUP'], effect: { class: 'data_lookup' } },
    output_map: { label: 'label' }, outputs: { label: { type: 'string', description: 'Sample output' } },
  }], [{ _row_id: 'memo' }]);
  writeFileSync(join(list, 'memo-tool.mjs'), `
    import { appendFileSync } from 'node:fs';
    appendFileSync(new URL('./memo.calls',import.meta.url),'called\\n');
    console.log(JSON.stringify({ label: 'fixture' }));
  `);
  writeFileSync(join(list, 'mcp.json'), JSON.stringify({
    mcpServers: { fake: { type: 'command', command: process.execPath, args: [join(list, 'memo-tool.mjs')],
      tools: [{ slug: 'LOOKUP', invoke: { argv: [], result: 'stdout_json' } }] } },
  }));
  assert.equal(command(list, 'pipeline', list).status, 0);
  const file = join(list, 'outbound.yaml');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  const digest = configDigest(list);
  const hash = () => inspect(list, (db) => db.prepare("SELECT dep_hash,policy_hash FROM staleness WHERE step_id='lookup'").get());
  const before = hash();
  config.pipeline[0].expect = { pass_rate: [0.8, 1] };
  writeFileSync(file, JSON.stringify(config));
  assert.notEqual(configDigest(list), digest);
  assert.equal(command(list, 'pipeline', list).status, 0);
  assert.deepEqual(hash(), before);
  assert.equal(readFileSync(join(list, 'memo.calls'), 'utf8'), 'called\n');
});


test('contact FIFO timeouts defer before any tool call and stop only on two fully deferred slices', async (t) => {
  const list = fixture(t, [], []);
  const previous = process.env.AO_GLOBAL_ROOT;
  process.env.AO_GLOBAL_ROOT = join(list, 'global');
  t.after(() => {
    if (previous === undefined) delete process.env.AO_GLOBAL_ROOT;
    else process.env.AO_GLOBAL_ROOT = previous;
  });
  const hold = Promise.withResolvers();
  const holder = withFactoryQueue(contactQueue, async () => hold.promise, 0, 5000, '/test/food');
  const calls = [];
  const waiter = withFactoryQueue(contactQueue, async () => calls.push('should not run'), 0, 25, '/test/mep');
  try {
    const observed = readContactQueue();
    assert.equal(observed.depth, 2);
    assert.equal(observed.waiting, 1);
    assert.equal(observed.holder.lane, 'food');
    const failure = await waiter.catch((error) => error);
    assert.deepEqual(calls, []);
    assert.equal(refusalCode(failure.message), 'lock_wait');
    const row = { record_id: 'one', step: 'find_contact', category: 'lock_wait',
      sample: failure.message, retryable: true, site_unreachable: false, wake_at: new Date().toISOString() };
    const mixed = assessSliceToolFailures([row], 2, new Set());
    const first = assessSliceToolFailures([row], 1, mixed.categories);
    assert.equal(first.repeatedQueue, undefined);
    assert.deepEqual(first.deferred.categories, { lock_wait: 1 });
    assert.equal(assessSliceToolFailures([row], 1, first.categories).repeatedQueue, row);
    assert.equal(assessSliceToolFailures([row], 2, first.categories).repeatedQueue, undefined);
  } finally {
    hold.resolve();
    await holder;
  }
  await withFactoryQueue(contactQueue, async () => calls.push('admitted'), 0, 200, '/test/mep');
  assert.deepEqual(calls, ['admitted']);
  assert.equal(readContactQueue().depth, 0);
});

test('command exits preserve actionable stderr and do not turn a custody fence into a replacement', async () => {
  const { executeJsonCommand } = await import('../dist/orchestrator/runtime/providers/command.js');
  const caught = await executeJsonCommand({ command: process.execPath, argv: ['-e',
    'console.error("(node:123) ExperimentalWarning: fake");console.error("Monid submit is awaiting an acknowledged run ID; reconcile the existing submission");process.exit(1)'],
    label: 'Command provider "lane" tool "FIND_CONTACT"',
  }).catch((error) => error);
  assert.doesNotMatch(caught.message, /ExperimentalWarning/);
  assert.match(caught.message, /exited with 1.*reconcile the existing submission/);
  const failure = classifyToolFailure(caught.message, new Date().toISOString());
  assert.equal(failure.refusal, undefined);
  assert.equal(failure.category, 'tool_failure');
  assert.equal(failure.originalPending, true);
  const transport = classifyToolFailure('Command provider "lane" tool "FIND_CONTACT" exited with 1. stderr: fetch failed', new Date().toISOString());
  assert.equal(transport.category, 'provider_transport');
  const verifyTimeout = classifyToolFailure('Command provider "lane" tool "CONTACTOUT_VERIFY" exited with 1. stderr: Monid request timed out; retry the tool step', new Date().toISOString());
  assert.equal(verifyTimeout.category,'provider_transport');
  assert.deepEqual(assessSliceToolFailures([{ ...verifyTimeout, step:'verify_bounceban', record_id:'one' }],2,new Set()).stops,[]);
  const ownership = classifyToolFailure('retryable enrichment error: {"service":"exa_search","category":"monid_timeout"}', new Date().toISOString());
  assert.equal(ownership.category, 'provider_transport');
  assert.equal(classifyToolFailure('Command provider "lane" exited with 1. stderr: und_err_connect_timeout', new Date().toISOString()).category, 'provider_transport');
  const partial = assessSliceToolFailures([{ ...ownership, step: 'manufacturer_ownership_context_v1', record_id: 'one' }], 2, new Set());
  assert.equal(partial.transportWait, undefined);
  assert.deepEqual(partial.stops, []);
  const firstParty = classifyToolFailure('retryable enrichment error: {"retryable":true,"failures":[{"service":"first_party","category":"connect_timeout"}]}', new Date().toISOString());
  assert.equal(firstParty.category, 'connect_timeout');
  assert.equal(firstParty.connectWait, true);
  const row = { ...firstParty, step:'fetch_verify_site', record_id:'one' };
  const previous = assessSliceToolFailures([row], 2, new Set());
  assert.deepEqual(assessSliceToolFailures([row], 2, previous.categories).stops, []);
  assert.equal(assessSliceToolFailures([row], 1, previous.categories).transportWait?.category, 'connect_timeout');
  assert.equal(assessSliceToolFailures([{ ...transport, step: 'find_contact', record_id: 'one' }], 1, new Set()).transportWait?.sample, transport.sample);
});


test('marked retryable enrichment subprocess exits keep their category and never stop the line', async () => {
  const { executeJsonCommand } = await import('../dist/orchestrator/runtime/providers/command.js');
  const categories = [
    'monid_timeout','monid_ack_pending','connect_timeout','und_err_connect_timeout','econnreset',
    'etimedout','http_500','http_502','http_503','provider_transport','crawl_empty_content','timeout',
    'http_429','nxdomain','future_category',
  ];
  const at = '2026-12-12T01:28:42.400Z';
  const step = 'fetch_verify_site';
  const label = 'Command provider "lane" tool "FETCH_VERIFY_SITE"';
  for (const category of categories) {
    const messages = [
      `retryable enrichment error: ${category}`,
      `retryable enrichment error: ${JSON.stringify({retryable:true,failures:[{service:'exa_contents',category:category.toUpperCase()}]})}`,
    ];
    for (const message of messages) {
      const error = await executeJsonCommand({ command: process.execPath, label,
        argv: ['-e', 'console.error(process.argv[1]);process.exit(1)', message] }).catch((failure) => failure);
      assert.match(error.message,/exited with 1.*retryable enrichment error/);
      const classified = classifyToolFailure(error.message,at,true);
      assert.equal(classified.category,category);
      assert.equal(classified.retryable,true);
      assert.equal(classified.site_unreachable,false);
      assert.equal(classified.refusal,undefined);
      assert.ok(classified.wake_at > at);
      const row = {...classified,step,record_id:'example'};
      for (const size of [1,2]) {
        const finding=assessSliceToolFailures([row],size,new Set([JSON.stringify([step,category])]));
        assert.deepEqual(finding.stops,[]);
        assert.deepEqual(finding.deferred.categories,{[category]:1});
        assert.ok(!finding.categories.has(JSON.stringify([step,category])));
      }
    }
  }
  const hold = classifyToolFailure(`${label} exited with 1. stderr: retryable enrichment error: monid_ack_pending`,at);
  assert.equal(hold.originalPending,true);
  assert.equal(classifyToolFailure(`${label} exited with 1. stderr: HTTP 429`,at).refusal,'rate_limited');
  assert.equal(classifyToolFailure(`${label} exited with 1. stderr: spend_cap`,at).refusal,'spend_cap');
});

test('a second contact process gets a larger FIFO wait without raising concurrency', async (t) => {
  const list = fixture(t, [], []);
  const script = new URL('../dist/orchestrator/runtime/factory-queue.js', import.meta.url).href;
  const previous = process.env.AO_GLOBAL_ROOT;
  process.env.AO_GLOBAL_ROOT = join(list, 'global');
  t.after(() => {
    if (previous === undefined) delete process.env.AO_GLOBAL_ROOT;
    else process.env.AO_GLOBAL_ROOT = previous;
  });
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { contactQueue, withFactoryQueue } from ${JSON.stringify(script)};
    await withFactoryQueue(contactQueue, async () => {
      process.stdout.write('holding');
      process.stdin.resume();
      await new Promise((resolve) => process.stdin.once('end', resolve));
    }, 0, 5000, 'health');
  `], { env: process.env });
  try {
    await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); });
    const start = Date.now();
    const release = sleep(240).then(() => child.stdin.end());
    await withFactoryQueue(contactQueue, async () => {
      assert.ok(Date.now() - start >= 200);
    }, 200, 200, 'mep');
    await release;
  } finally {
    child.stdin.end();
    if (child.exitCode === null) await new Promise((resolve) => child.once('exit', resolve));
  }
});

test('exact source membership imports 60 domains without visiting the state cache or changing existing records', (t) => {
  const list = fixture(t, [], []);
  const cfgPath = join(list, 'outbound.yaml');
  const config = JSON.parse(readFileSync(cfgPath, 'utf8'));
  config.source = { identity: ['domain'], dedup_key: 'domain', strategies: [{
    id: 'maps-by-state', kind: 'keyword_geo', keywords: ['CO','AZ','KY'], geos: ['US'],
    tool: { server: 'cache', tools: ['LOAD'], effect: { class: 'data_lookup' } },
    output_map: { business_name: 'name', domain: 'domain', source_website: 'website', source_metro: 'source_metro' },
  }] };
  writeFileSync(cfgPath, JSON.stringify(config));
  const cachePath = join(list,'state-cache.json');
  writeFileSync(cachePath, JSON.stringify({ CO: [{ domain: 'off-sweep.example' }], AZ: [{ domain: 'another.example' }] }));
  const cacheTool = join(list, 'cache.mjs');
  writeFileSync(cacheTool, `import {readFileSync,writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(join(list,'cache-touched'))},'read'); console.log(readFileSync(${JSON.stringify(cachePath)},'utf8'));`);
  writeFileSync(join(list,'mcp.json'),JSON.stringify({mcpServers:{cache:{
    type:'command',command:process.execPath,args:[cacheTool],tools:[{ slug:'LOAD',invoke:{argv:[],result:'stdout_json'} }],
  }}}));
  const db = openListDb({listDir:list,readonly:false});
  db.exec(`WITH RECURSIVE seed(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seed WHERE n<15000)
    INSERT INTO records(_row_id,id,business_name,domain,created_at,updated_at) SELECT 'prior-'||n,'prior-'||n,'Earlier '||n,
      'prior-'||n||'.example',datetime('now'),datetime('now') FROM seed`);
  db.close();
  const file = join(list,'delta.json');
  const members = Array.from({length:60}, (_, index) => ({
    business_name: `Sweep ${index}`, domain: index < 5 ? `www.prior-${index + 1}.example` : `new-${index}.example`,
    source_metro: 'Colorado Springs, CO',
  }));
  writeFileSync(file,JSON.stringify({label:'exact-sweep',members}));
  const run = (...flags) => command(list,'source',list,'--members',file,'--strategy','maps-by-state',...flags);
  const preview = run('--dry-run');
  assert.equal(preview.status,0,preview.stderr + preview.stdout);
  assert.equal(JSON.parse(preview.stdout).result.planned_inserts,55);
  inspect(list,(reader) => assert.equal(reader.prepare('SELECT COUNT(*) AS n FROM records').get().n,15000));
  const wrongHash = run('--members-sha256', '0'.repeat(64));
  assert.notEqual(wrongHash.status,0);
  assert.match(wrongHash.stdout + wrongHash.stderr,/SHA-256 did not match/);
  const start = performance.now();
  const applied = run();
  assert.equal(applied.status,0,applied.stderr + applied.stdout);
  const receipt = JSON.parse(applied.stdout).result;
  assert.deepEqual([receipt.membership_count, receipt.inserted, receipt.deduped_against_lane, receipt.rowid_range],
    [60,55,5,[15001,15055]]);
  t.diagnostic(`15k lane, 60-domain import: ${Math.round(performance.now()-start)} ms wall`);
  inspect(list,(reader) => {
    const fresh = reader.prepare('SELECT domain,source_pass,source_website FROM records WHERE rowid>15000 ORDER BY rowid').all();
    assert.deepEqual(fresh.map(({domain}) => domain),members.slice(5).map(({domain}) => domain));
    assert.ok(fresh.every(({source_pass,domain,source_website}) => source_pass==='exact-sweep' && source_website===`https://${domain}/`));
    assert.equal(reader.prepare("SELECT business_name FROM records WHERE rowid=1").get().business_name,'Earlier 1');
    assert.equal(JSON.parse(reader.prepare('SELECT receipt FROM source_membership_receipts').get().receipt).inserted,55);
  });
  assert.throws(() => readFileSync(join(list,'cache-touched')), {code:'ENOENT'});
  assert.equal(JSON.parse(run().stdout).result.inserted,0);
  writeFileSync(file,JSON.stringify({label:'exact-sweep',members:members.slice(1)}));
  const mismatch = run();
  assert.notEqual(mismatch.status,0);
  assert.match(mismatch.stdout + mismatch.stderr,/bound to different bytes or strategy/);
});

test('legacy backlog never stalls a scoped supervisor and a genuinely quiet in-scope run stops', async (t) => {
  const older = new Date(Date.now()-5_000*60_000).toISOString();
  const step = {id:'fetch_verify_site',kind:'enrich',action:'tool_call',inputs:['business_name'],
    tool:{server:'fixture',tools:['FETCH'],effect:{class:'data_lookup'}},
    outputs:{site_verified:{type:'string',description:'Exact fixture verdict'}},output_map:{site_verified:'yes'}};
  const setup = (stall) => {
    const legacy = {id:'legacy_review',kind:'review',when:{conditions:[{field:'business_name',operator:'matches',value:'^legacy-'}]}};
    const list = fixture(t,[legacy,step],[...sample(300,'legacy'),...sample(2,'fresh')]);
    const path = join(list,'outbound.yaml');
    const config = JSON.parse(readFileSync(path,'utf8'));
    config.factory_run = {slice_rows:1,source_max_usd:0,default_row_estimate_usd:.01,daily_share_usd:5,wallets:['local'],contact_steps:['fetch_verify_site']};
    writeFileSync(path,JSON.stringify(config));
    writeFileSync(join(list,'.outbound/wallet-balances.json'),JSON.stringify([
      {wallet:'local',balance_usd:5,observed_at:new Date().toISOString()},
    ]));
    const db = openListDb({listDir:list,readonly:false});
    ensureFactorySchema(db);
    db.prepare(`INSERT INTO stage_transitions(record_id,stage,entered_at,config_sha)
      SELECT _row_id,'legacy_review',?,'old' FROM records WHERE rowid<=300`).run(older);
    db.close();
    const tool = join(list,'tool.cjs');
    const clockMark = join(list,'advance-clock');
    writeFileSync(tool, stall ? `
      require('node:fs').writeFileSync(${JSON.stringify(clockMark)},'');
      console.error('retryable enrichment error: {"retryable":true,"failures":[{"service":"first_party","category":"http_500"}]}');
      process.exitCode=1;
    ` : `require('node:fs').writeFileSync(${JSON.stringify(clockMark)},''); console.log(JSON.stringify({yes:"yes"}));`);
    const preload = join(list,'clock.mjs');
    writeFileSync(preload,`
      import { existsSync } from 'node:fs';
      const NativeDate=Date;
      globalThis.Date=class extends NativeDate {
        constructor(...args) {super(...(args.length ? args : [Date.now()]));}
        static now() {return NativeDate.now()+(existsSync(${JSON.stringify(clockMark)}) ? 601000 : 0);}
      };
    `);
    writeFileSync(join(list,'mcp.json'),JSON.stringify({mcpServers:{fixture:{
      type:'command',command:process.execPath,args:[tool],
      tools:[{slug:'FETCH',invoke:{argv:[],result:'stdout_json'}}],
    }}}));
    return {list,preload};
  };
  const run = ({list,preload}) => spawnSync(process.execPath,['--import',preload,cli,'run',list,'--keep-alive','--until','2','ready',
    '--until-total','2','--run-cap-usd','1','--max-rows','4','--where','rowid > 300'],{
    encoding:'utf8',env:{...process.env,AO_GLOBAL_ROOT:join(list,'global')},timeout:10_000,
  });
  const healthy=setup(false);
  const old=await watchFactory({list:healthy.list,condition:'any',timeout:'30ms',interval:'10ms',code:'',since:'12h'});
  assert.equal(old.exit,2);
  const completed=run(healthy);
  assert.equal(completed.status,0,completed.stderr+completed.stdout);
  const receipt=JSON.parse(completed.stdout).result;
  assert.equal(receipt.stop,'until_total');
  assert.equal(receipt.slices,2);
  const summary=JSON.parse(command(healthy.list,'status',healthy.list,'--stalls','--json').stdout);
  assert.equal(summary.stalls.rows.find((row)=>row.flag==='BACKLOG' && row.stage==='legacy_review').waiting,300);
  assert.equal(summary.stalls.rows.some((row)=>row.flag==='STALL'),false);

  const stalled=setup(true);
  const stopped=run(stalled);
  assert.equal(stopped.status,1,stopped.stderr+stopped.stdout);
  const stoppedResult=JSON.parse(stopped.stdout).result;
  assert.equal(stoppedResult.stop,'stall');
  assert.match(stoppedResult.detail,/fetch_verify_site stalled since/);
  const mark=JSON.parse(readFileSync(join(stalled.list,'.outbound/factory-run-active.json'),'utf8'));
  assert.equal(mark.stall.waiting,1);
  assert.equal(mark.stall.stage,'fetch_verify_site');
});

test('sealed verification lane finishes while a distinct discovery lane holds the contact FIFO', async (t) => {
  const lead = { _row_id:'exact', business_name:'Existing reviewed mailbox', lead_email:'owner@fixture.example' };
  const step = { id:'verify',kind:'enrich',action:'tool_call',inputs:['lead_email'],tool:{
    server:'isolated',tools:['CHECK'],effect:{class:'data_lookup'},
  },args_map:{ lead_email:'lead_email' },outputs:{ verdict:{type:'string',description:'Fixture verification'} },
  output_map:{verdict:'status'} };
  const list=fixture(t,[step],[lead]);
  const db=openListDb({listDir:list,readonly:false});
  ensureRecordColumns({db,columns:['lead_email']});
  db.prepare('UPDATE records SET lead_email=? WHERE _row_id=?').run(lead.lead_email,lead._row_id);
  db.close();
  const yaml=join(list,'outbound.yaml');
  writeFileSync(yaml,JSON.stringify({...JSON.parse(readFileSync(yaml,'utf8')),factory_run:{
    slice_rows:1,default_row_estimate_usd:.01,source_max_usd:0,daily_share_usd:5,wallets:['local'],contact_steps:['verify'],
  }}));
  const tool=join(list,'check.cjs');
  const registry=join(list,'mcp.json');
  const envelope=join(list,'verify-binding.json');
  const invoked=join(list,'calls.log');
  writeFileSync(tool,`
    require('node:assert/strict').equal(process.argv[2],'verify-only');
    require('node:assert/strict').equal(process.argv[3],'owner@fixture.example');
    require('node:fs').appendFileSync(${JSON.stringify(invoked)},'verify-only\\n');
    console.log(JSON.stringify({status:'valid'}));
  `);
  writeFileSync(registry,JSON.stringify({mcpServers:{isolated:{
    type:'command',command:process.execPath,args:[tool],tools:[{slug:'CHECK',invoke:{
      argv:['verify-only','{{lead_email}}'],result:'stdout_json',
    }}],
  }}}));
  const sha=(path)=>createHash('sha256').update(readFileSync(path)).digest('hex');
  writeFileSync(envelope,JSON.stringify({list_dir:list,step:'verify',server:'isolated',tool:'CHECK',mode:'verify-only',
    program:tool,files:{[registry]:sha(registry),[tool]:sha(tool)}}));
  writeFileSync(join(list,'.outbound/wallet-balances.json'),JSON.stringify([{wallet:'local',balance_usd:5,observed_at:new Date().toISOString()}]));
  const old=process.env.AO_GLOBAL_ROOT;
  process.env.AO_GLOBAL_ROOT=join(list,'global');
  t.after(() => { if (old === undefined) delete process.env.AO_GLOBAL_ROOT; else process.env.AO_GLOBAL_ROOT=old; });
  const paused=Promise.withResolvers();
  const discovery=withFactoryQueue(contactQueue,()=>paused.promise,0,5000,'other-lane-discovery');
  const run=()=>spawnSync(process.execPath,[cli,'run',list,'--until','1','ready','--budget','1','--max-rows','2','--where','rowid=1'],{
    encoding:'utf8',timeout:4000,env:{...process.env,AO_FACTORY_VERIFICATION_BINDING:envelope},
  });
  try {
    assert.equal(readContactQueue().holder.lane,'other-lane-discovery');
    const result=run();
    assert.equal(result.status,0,result.stderr+result.stdout);
    assert.equal(JSON.parse(result.stdout).result.stop,'target');
    assert.equal(readContactQueue().holder.lane,'other-lane-discovery');
    assert.equal(readFileSync(invoked,'utf8'),'verify-only\n');
    appendFileSync(tool,'\n');
    const mismatch=run();
    assert.notEqual(mismatch.status,0);
    assert.match(mismatch.stdout+mismatch.stderr,/digest changed/);
    assert.ok((mismatch.stdout+mismatch.stderr).includes(tool));
    assert.equal(readFileSync(invoked,'utf8'),'verify-only\n');
  } finally {
    paused.resolve();
    await discovery;
  }
});

test('full status uses one shared hourly mailbox count, deduped across sibling lanes', (t) => {
  const parent=fixture(t,[],[]);
  const asOf='2026-12-12T01:00:00Z';
  const keyDb=new DatabaseSync(join(parent,'global','provider-key-pool.sqlite'));
  keyDb.exec('CREATE TABLE tickets(id INTEGER,alias TEXT,route TEXT,lane TEXT,pid INTEGER,granted_ms INTEGER); CREATE TABLE pace(bucket TEXT,next_ms INTEGER,interval_ms INTEGER)');
  keyDb.prepare("INSERT INTO tickets VALUES (1,'quickenrich_test','quickenrich_finder','north',?,1)").run(process.pid);
  keyDb.prepare("INSERT INTO pace VALUES ('route:quickenrich_test:quickenrich_finder',0,6000)").run();
  keyDb.close();
  for (const name of ['north','south']) {
    const list=join(parent,name);
    mkdirSync(list);
    writeFileSync(join(list,'outbound.yaml'),JSON.stringify({list:{name},pipeline:[]}));
    const db=openListDb({listDir:list,readonly:false});
    ensureRecordColumns({db,columns:['lead_email','contact_source','contact_reason']});
    for (const [id,mail,at,reason] of [
      ['dup','Shared@fixture.example','2026-12-12T00:30:00Z',''],
      ['unique',`${name}@fixture.example`,'2026-12-12T00:35:00Z',''],
      ['old','old@fixture.example','2026-12-11T23:59:59Z',''],
      ['cached','memo@fixture.example','2026-12-12T00:35:00Z','memoization_hit'],
    ]) {
      upsertRecord({db,row:{_row_id:id,business_name:id,lead_email:mail,contact_source:id==='dup' ? 'hunter_domain_search' : 'quickenrich_email_finder+site_people',
        contact_reason:id==='unique' && name==='north' ? 'lookup [route=direct key=quickenrich_test]' : ''}});
      db.prepare(`INSERT INTO pipeline_events(event_id,record_id,step_id,kind,passed,reason,occurred_at)
        VALUES (?,?,'find_contact','enrich',1,?,?)`).run(id,id,reason,at);
    }
    db.close();
  }
  for (const name of ['north','south']) {
    const result=spawnSync(process.execPath,[cli,'status',join(parent,name),'--full','--as-of',asOf,'--json'],{
      encoding:'utf8',env:{...process.env,AO_GLOBAL_ROOT:join(parent,'global'),AO_FACTORY_MAILBOX_EVIDENCE:'find_contact:lead_email'},
    });
    assert.equal(result.status,0,result.stderr+result.stdout);
    const board=JSON.parse(result.stdout);
    assert.equal(board.queue.rows[0].queue,'provider:contacts');
    assert.deepEqual(board.queue.rows[0].buckets,[]);
    assert.deepEqual(board.provider_keys.rows,[{key_id:'quickenrich_test',route:'quickenrich_finder',
      holders:'north',waiting:0,grants_per_minute:10,paced_until:'1970-01-01T00:00:00.000Z'}]);
    const rows=board.mailboxes.rows;
    assert.equal(rows.length,1);
    assert.equal(rows[0].mailboxes_per_hour,3);
    assert.equal(rows[0].lanes,2);
    assert.deepEqual(rows[0].mailboxes_per_hour_by_key,{monid_default:2,quickenrich_test:1});
    assert.deepEqual(rows[0].mailboxes_per_hour_by_route,{hunter_domain_search:1,quickenrich_email_finder:2});
  }
});

test('supervisor applies a staged release only after settlement and retains scope on install or rollback', async (t) => {
  for (const mode of ['approved','bad-receipt','undeclared','startup']) {
    const starting=mode==='startup';
    const fail=mode==='bad-receipt'||mode==='undeclared';
    const list = fixture(t,[{
      id:'lookup',kind:'enrich',action:'tool_call',inputs:['_row_id'],args_map:{id:'_row_id'},
      tool:{server:'fixture',tools:['LOOKUP'],effect:{class:'data_lookup'}},output_map:{found:'found'},
      outputs:{found:{type:'string',description:'Result'}},
    }],[...sample(3,'in'),...sample(1,'outside')]);
    const configPath=join(list,'outbound.yaml');
    const config=JSON.parse(readFileSync(configPath,'utf8'));
    config.factory_run={slice_rows:1,source_max_usd:0,default_row_estimate_usd:0.01,wallets:['local'],daily_share_usd:10,contact_steps:['lookup']};
    writeFileSync(configPath,JSON.stringify(config));
    writeFileSync(join(list,'.outbound/wallet-balances.json'),JSON.stringify([
      {wallet:'local',balance_usd:1,observed_at:new Date().toISOString()},
    ]));
    const logfile=join(list,'trace');
    const firstMarker=join(list,'first');
    writeFileSync(join(list,'tool.cjs'),`
      const {appendFileSync, existsSync, writeFileSync} = require('fs');
      const {setTimeout:sleep}=require('timers/promises');
      (async()=>{
        const id=process.argv[2];
        if(id==='in-001'){
          writeFileSync(${JSON.stringify(firstMarker)},'started');
          while(!existsSync(${JSON.stringify(join(list,'continue'))})) await sleep(20);
        }
        appendFileSync(${JSON.stringify(logfile)},'settled '+id+'\\n');
        console.log(JSON.stringify({found:'yes'}));
      })();
    `);
    writeFileSync(join(list,'mcp.json'),JSON.stringify({mcpServers:{fixture:{
      type:'command',command:process.execPath,args:[join(list,'tool.cjs')],cwd:list,
      tools:[{slug:'LOOKUP',input_schema:{type:'object',properties:{id:{type:'string'}}},invoke:{argv:['{{id}}'],result:'stdout_json'}}],
    }}}));
    const stage=join(list,'stage');
    const dist=join(stage,'.releases','a012345','dist');
    mkdirSync(join(dist,'commands'),{recursive:true});
    mkdirSync(join(list,'bin'));
    const wrapper=join(list,'bin','ao');
    const candidate=join(dist,'cli.js');
    const runner=join(dist,'commands','factory-run.js');
    const installer=join(stage,'install');
    const digest=(bytes)=>createHash('sha256').update(bytes).digest('hex');
    const before='before\n';
    const after='after\n';
    const configBefore=readFileSync(configPath,'utf8');
    const configAfter=starting ? configBefore : JSON.stringify({...config,canary:{...config.canary,pass_floor:0.9}});
    writeFileSync(wrapper,before);
    writeFileSync(candidate,'');
    writeFileSync(runner,`
      import { appendFileSync } from 'node:fs';
      import { factoryRunCommand as original } from ${JSON.stringify(new URL('../dist/commands/factory-run.js',import.meta.url).href)};
      export const factoryRunCommand = (options) => {
        appendFileSync(${JSON.stringify(logfile)},'new runner '+JSON.stringify([options.where,options.maxRows])+'\\n');
        return original(options);
      };
    `);
    writeFileSync(installer,`#!${process.execPath}
      const {appendFileSync,readFileSync,writeFileSync}=require('node:fs');
      const [lane,release,mode]=process.argv.slice(2);
      const state=JSON.parse(readFileSync(lane+'/.outbound/factory-supervisor.json'));
      if(state.phase!=='installing_release' || Number(process.env.AO_FACTORY_RELEASE_PID)!==state.pid) process.exit(5);
      const path=lane+'/bin/ao';
      if(mode==='rollback'){
        writeFileSync(path,${JSON.stringify(before)});
        writeFileSync(lane+'/outbound.yaml',${JSON.stringify(configBefore)});
        appendFileSync(${JSON.stringify(logfile)},'rolled back\\n');
        process.exit(0);
      }
      if(!${starting} && !readFileSync(${JSON.stringify(logfile)},'utf8').includes('settled in-001')) process.exit(6);
      writeFileSync(path,${JSON.stringify(after)});
      writeFileSync(lane+'/outbound.yaml',${JSON.stringify(configAfter)});
      appendFileSync(${JSON.stringify(logfile)},${JSON.stringify(starting ? 'install before first slice\n' : 'install after settlement\n')});
      if(${mode==='bad-receipt'}) console.log('invalid readback');
      else console.log(JSON.stringify({release,wrapper_after:${JSON.stringify(digest(after))},at:new Date().toISOString()}));
    `,{mode:0o700});
    const digestFile=(file)=>digest(readFileSync(file));
    const manifestPath=join(stage,`${list.split('/').at(-1)}.supervisor-release.json`);
    const manifest={
      protocol:1,release:'a012345',lane:list,before:digest(before),after:digest(after),candidate,installer,
      installer_sha256:digestFile(installer),runner_sha256:digestFile(runner),
      files:{'cli.js':digestFile(candidate),'commands/factory-run.js':digestFile(runner)},
      lane_config:mode==='undeclared'||starting ? {} : {'outbound.yaml':{before:digest(configBefore),after:digest(configAfter)}},
    };
    writeFileSync(manifestPath,JSON.stringify({...manifest,lane_config:{
      ...manifest.lane_config,'../../shared/tools/selector.mjs':{before:digest(before),after:digest(after)},
    }}));
    const refused=command(list,'release','stage','a012345','--lanes',list,'--stage-dir',stage);
    assert.notEqual(refused.status,0);
    assert.match(refused.stdout+refused.stderr,/shared\/tools\/selector\.mjs/);
    writeFileSync(manifestPath,JSON.stringify(manifest));
    const stageRelease=()=>command(list,'release','stage','a012345','--lanes',list,'--stage-dir',stage,'--max-chain-minutes','0.0001');
    if(starting){
      const queued=stageRelease();
      assert.equal(queued.status,0,queued.stdout+queued.stderr);
      const dir=join(list,'global','factory-release');
      const saved=JSON.parse(readFileSync(join(dir,readdirSync(dir).find((name)=>name.endsWith('.pending.json'))),'utf8'));
      assert.equal(Object.hasOwn(saved.manifest,'lane_config'),false);
    }
    const scope="_row_id LIKE 'in-%'";
    const child=spawn(process.execPath,[cli,'run',list,'--until','3','ready','--until-total','3','--run-cap-usd','1',
      '--max-rows','3','--where',scope,'--keep-alive','--wallet-interval','0.05'],
      {env:{...process.env,AO_GLOBAL_ROOT:join(list,'global')}});
    const output={stdout:'',stderr:''};
    child.stdout.setEncoding('utf8').on('data',(chunk)=>{output.stdout+=chunk;});
    child.stderr.setEncoding('utf8').on('data',(chunk)=>{output.stderr+=chunk;});
    const exit=new Promise((resolve,reject)=>{child.once('close',resolve);child.once('error',reject);});
    t.after(()=>{if(child.exitCode===null) child.kill();});
    for (const unused of Array(100)) {
      try { readFileSync(firstMarker); break; } catch { await sleep(20); }
    }
    assert.ok(readdirSync(list).includes('first'),output.stdout+output.stderr);
    assert.equal(readFileSync(firstMarker,'utf8'),'started');
    if(!starting){
      const queued=stageRelease();
      assert.equal(queued.status,0,queued.stdout+queued.stderr);
    }
    assert.equal(readFileSync(wrapper,'utf8'),starting?after:before);
    writeFileSync(join(list,'continue'),'yes');
    assert.equal(await exit,0,output.stdout+output.stderr);
    assert.equal(JSON.parse(output.stdout).result.stop,'until_total');
    const trace=readFileSync(logfile,'utf8').trim().split('\n');
    assert.deepEqual(trace,starting?[
      'install before first slice','new runner '+JSON.stringify([scope,3]),'settled in-001','settled in-002','settled in-003',
    ]:[
      'settled in-001','install after settlement',fail ? 'rolled back' : 'new runner '+JSON.stringify([scope,2]),
      'settled in-002','settled in-003',
    ]);
    const dir=join(list,'global','factory-release');
    const receipt=JSON.parse(readFileSync(join(dir,readdirSync(dir).find((name)=>name.endsWith('.outcome.json'))),'utf8'));
    assert.equal(receipt.status,fail?'failed':'installed');
    assert.equal(readFileSync(wrapper,'utf8'),fail?before:after);
    assert.equal(readFileSync(configPath,'utf8'),fail?configBefore:configAfter);
    assert.match(output.stderr,fail?/release a012345 failed.*previous release retained/:/installed a012345 at .*resumed/);
  }
});

test('transport receipts use 5, 15, 45-minute custody retries and keep unrelated paid work fenced', async (t) => {
  const {readTransportCooldowns,transportWake} = await import('../dist/orchestrator/pipeline/factory-tool-errors.js');
  const contact = {id:'find_contact',kind:'enrich',action:'tool_call',
    tool:{server:'fixture',tools:['FIND'],effect:{class:'data_lookup'}},
    inputs:{},outputs:{fixture_tool:{type:'string',description:'Fixture result.'}}};
  const downstream = {...contact,id:'downstream',depends_on:['find_contact'],
    tool:{server:'fixture',tools:['LATER'],effect:{class:'data_lookup'}},outputs:{later_result:{type:'string',description:'Later output.'}}};
  const list=fixture(t,[contact,downstream],[{_row_id:'row'}]);
  const tool=join(list,'tool.mjs');
  writeFileSync(tool,`import {existsSync} from 'node:fs'; const file=${JSON.stringify(join(list,'recover'))};
if (process.argv[2] === 'later') { console.log(JSON.stringify({later_result:'after'})); }
else if (existsSync(file)) { console.log(JSON.stringify({fixture_tool:'recovered'})); }
else { console.error('fetch failed'); process.exitCode=1; }`);
  writeFileSync(join(list,'mcp.json'),JSON.stringify({mcpServers:{fixture:{type:'command',command:process.execPath,
    args:[tool],tools:[{slug:'FIND',invoke:{argv:['find'],result:'stdout_json'}},{slug:'LATER',invoke:{argv:['later'],result:'stdout_json'}}]}}}));
  const steps=new Set(['find_contact']);
  const admitted=[];
  const run=(clock,rows) => runPipelineDataflow({listDir:list,clock,
    factoryTransport:{steps,rows},
    factoryAdmission:(step,load)=>{ admitted.push(step); return load(); },
  });
  const begin='2026-12-12T03:00:00.000Z';
  const initial=await run(begin);
  assert.equal(initial.tool_failures?.[0]?.category,'provider_transport',JSON.stringify(initial.errors));
  const first=inspect(list,(db)=>readTransportCooldowns(db,begin)[0]);
  assert.equal(first.attempt_count,1);
  assert.equal(first.wake_at,'2026-12-12T03:05:00.000Z');
  await run('2026-12-12T03:04:59.000Z');
  assert.deepEqual(admitted,['find_contact']);
  await run(first.wake_at,new Map([['row',first]]));
  const second=inspect(list,(db)=>readTransportCooldowns(db,first.wake_at)[0]);
  assert.equal(second.attempt_count,2);
  assert.equal(second.wake_at,'2026-12-12T03:20:00.000Z');
  await run(second.wake_at,new Map([['row',second]]));
  const third=inspect(list,(db)=>readTransportCooldowns(db,second.wake_at)[0]);
  assert.equal(third.attempt_count,3);
  assert.equal(third.wake_at,'2026-12-12T04:05:00.000Z');
  assert.equal(transportWake(begin,9),'2026-12-12T09:00:00.000Z');
  assert.deepEqual(admitted,['find_contact','find_contact','find_contact']);
  const board=command(list,'status',list,'--transport','--as-of','2026-12-12T03:21:00Z','--json');
  assert.deepEqual(JSON.parse(board.stdout).transport.rows,[{
    rows:1,cooling_rows:1,eligible_rows:0,next_eligible_at:third.wake_at,
  }]);
  writeFileSync(join(list,'recover'),'complete');
  await run(third.wake_at,new Map([['row',third]]));
  assert.deepEqual(admitted,['find_contact','find_contact','find_contact','find_contact','downstream']);
  assert.deepEqual(inspect(list,(db)=>readTransportCooldowns(db,third.wake_at)),[]);
});

test('bounded retry selects a due historical row and scopes original-only mode to its sealed command', (t) => {
  const contact={id:'find_contact',kind:'enrich',action:'tool_call',
    tool:{server:'fixture',tools:['FIND'],effect:{class:'data_lookup'}},
    output_map:{fixture_tool:'fixture_tool'},outputs:{fixture_tool:{type:'string',description:'Fixture result.'}}};
  const list=fixture(t,[contact],[{_row_id:'due'},{_row_id:'too-early'},{_row_id:'outside'}]);
  const configPath=join(list,'outbound.yaml');
  const config=JSON.parse(readFileSync(configPath,'utf8'));
  config.factory_run={slice_rows:5,source_max_usd:0,daily_share_usd:1,wallets:['local'],contact_steps:['find_contact']};
  writeFileSync(configPath,JSON.stringify(config));
  writeFileSync(join(list,'.outbound/wallet-balances.json'),JSON.stringify([{wallet:'local',balance_usd:2,observed_at:new Date().toISOString()}]));
  const action=join(list,'find.mjs');
  writeFileSync(action,`import assert from 'node:assert/strict'; import {appendFileSync} from 'node:fs';
assert.deepEqual(JSON.parse(process.env.AO_FACTORY_TRANSPORT_RECOVERY_IDS),['due']);
appendFileSync(${JSON.stringify(join(list,'called'))},'GET\\n');
console.log(JSON.stringify({fixture_tool:'recovered'}));`);
  const loader=join(list,'loader.mjs');
  writeFileSync(loader,'export {};');
  const registry=join(list,'mcp.json');
  writeFileSync(registry,JSON.stringify({mcpServers:{fixture:{type:'command',command:'node',args:[action],
    tools:[{slug:'FIND',invoke:{argv:['contact'],result:'stdout_json'}}]}}}));
  const binding=join(list,'binding.json');
  writeFileSync(binding,JSON.stringify({list_dir:list,loader,
    steps:[{step:'find_contact',server:'fixture',tool:'FIND',first_arg:'contact',program:action}],
    transport_recovery:['find_contact'],
    files:Object.fromEntries([loader,action,registry].map((file)=>[file,createHash('sha256').update(readFileSync(file)).digest('hex')]))}));
  const now=Date.now();
  const db=openListDb({listDir:list,readonly:false});
  db.prepare("INSERT INTO pipeline_events(event_id,record_id,step_id,kind,passed,reason,occurred_at,wake_at) VALUES (?,?,'find_contact','enrich',0,'deferred:tool_error:provider_transport',?,?)")
    .run('due-event','due',new Date(now-600_000).toISOString(),new Date(now+21_600_000).toISOString());
  db.prepare("INSERT INTO pipeline_events(event_id,record_id,step_id,kind,passed,reason,occurred_at,wake_at) VALUES (?,?,'find_contact','enrich',0,'deferred:tool_error:provider_transport:retry:1',?,?)")
    .run('early-event','too-early',new Date(now-20_000).toISOString(),new Date(now+280_000).toISOString());
  db.close();
  const result=spawnSync(process.execPath,[cli,'run',list,'--until','1','ready','--budget','1','--max-rows','2',
    '--where',"business_name IN ('due','too-early')"],{encoding:'utf8',
    env:{...process.env,AO_GLOBAL_ROOT:join(list,'global'),AO_FACTORY_DISCOVERY_BINDING:binding}});
  assert.equal(result.status,0,result.stderr+result.stdout);
  assert.equal(JSON.parse(result.stdout).result.ready,1);
  const empty=spawnSync(process.execPath,[cli,'run',list,'--until','1','ready','--keep-alive','--until-total','1',
    '--run-cap-usd','1','--max-rows','2','--where','rowid < 0'],{encoding:'utf8',timeout:5_000,
    env:{...process.env,AO_GLOBAL_ROOT:join(list,'global'),AO_FACTORY_DISCOVERY_BINDING:binding}});
  assert.equal(empty.status,0,empty.stderr+empty.stdout);
  assert.equal(JSON.parse(empty.stdout).result.stop,'cohort_exhausted');
  assert.equal(readFileSync(join(list,'called'),'utf8'),'GET\n');
  assert.equal(inspect(list,(db)=>db.prepare("SELECT fixture_tool FROM records WHERE _row_id='due'").get().fixture_tool),'recovered');
});

test('sealed discovery priority admits a ten-row mixed-signal cohort in order and journals a zero hold', (t) => {
  const qualify={id:'qualification_gate',kind:'filter',type:'field_check',inputs:['qualification'],
    conditions:[{field:'qualification',operator:'eq',value:'yes'}],on_fail:'drop'};
  const contact={id:'find_contact',kind:'enrich',action:'tool_call',depends_on:['qualification_gate'],inputs:['_row_id'],
    args_map:{id:'_row_id'},concurrency:1,tool:{server:'fixture',tools:['FIND'],effect:{class:'data_lookup'}},
    output_map:{fixture_tool:'fixture_tool'},outputs:{fixture_tool:{type:'string',description:'Fixture result.'}}};
  const weights=[0,1,1,1,2,2,3,0,3,1];
  const ids=weights.map((_,index)=>`r${index}`);
  const list=fixture(t,[qualify,contact],[...ids,'outside'].map((_row_id)=>({_row_id})));
  const cfgPath=join(list,'outbound.yaml');
  const config=JSON.parse(readFileSync(cfgPath,'utf8'));
  config.factory_run={slice_rows:10,source_max_usd:0,daily_share_usd:1,wallets:['local'],contact_steps:['find_contact']};
  writeFileSync(cfgPath,JSON.stringify(config));
  const stamp=new Date().toISOString();
  writeFileSync(join(list,'.outbound/wallet-balances.json'),JSON.stringify([{wallet:'local',balance_usd:3,observed_at:stamp}]));
  const action=join(list,'find.mjs');
  const log=join(list,'visited');
  writeFileSync(action,`import {appendFileSync} from 'node:fs'; const id=process.argv[3];
appendFileSync(${JSON.stringify(log)},id+'\\n'); if (id==='r6') {console.error('no_known_mailboxes: Hunter domain search returned 0 email entries run_id=fixture');process.exitCode=1;}
else console.log(JSON.stringify({fixture_tool:'discovered'}));`);
  const loader=join(list,'loader.mjs');
  writeFileSync(loader,'export {};');
  const scorer=join(list,'scorer.mjs');
  writeFileSync(scorer,"export const scoreContactSignals=(row)=>Number(row.site_text);");
  const registry=join(list,'mcp.json');
  writeFileSync(registry,JSON.stringify({mcpServers:{fixture:{type:'command',command:'node',args:[action],
    tools:[{slug:'FIND',input_schema:{type:'object',properties:{id:{type:'string'}}},invoke:{argv:['contact','{{id}}'],result:'stdout_json'}}]}}}));
  const binding=join(list,'binding.json');
  writeFileSync(binding,JSON.stringify({list_dir:list,loader,admission_priority:{step:'find_contact',module:scorer,profile:'fixture'},
    steps:[{step:'find_contact',server:'fixture',tool:'FIND',first_arg:'contact',program:action}],
    files:Object.fromEntries([loader,action,registry,scorer].map((file)=>[file,createHash('sha256').update(readFileSync(file)).digest('hex')]))}));
  const db=openListDb({listDir:list,readonly:false});
  ensureRecordColumns({db,columns:['qualification','site_text']});
  for (const [index,id] of [...ids,'outside'].entries()) {
    const at = new Date(Date.now()-30_000+index*1_000).toISOString();
    db.prepare("UPDATE records SET qualification='yes',site_text=?,updated_at=? WHERE _row_id=?")
      .run(String(weights[index] ?? 100),at,id);
    db.prepare("INSERT INTO pipeline_events(event_id,record_id,step_id,kind,passed,reason,occurred_at) VALUES (?,?,'qualification_gate','filter',1,'',?)")
      .run('prior-'+id,id,at);
  }
  db.close();
  const invoke=(...args)=>spawnSync(process.execPath,[cli,...args],{encoding:'utf8',timeout:12_000,env:{
    ...process.env,AO_GLOBAL_ROOT:join(list,'global'),AO_FACTORY_DISCOVERY_BINDING:binding,
  }});
  const first=invoke('run',list,'--until','10','ready','--budget','1','--max-rows','10','--where',"business_name != 'outside'");
  assert.equal(JSON.parse(first.stdout).result.stop,'max_rows',first.stderr+first.stdout);
  assert.deepEqual(readFileSync(log,'utf8').trim().split('\n'),['r6','r8','r4','r5','r1','r2','r3','r9','r0','r7']);
  assert.equal(JSON.parse(first.stdout).result.ready,9);
  const receipt=inspect(list,(db)=>db.prepare("SELECT reason,passed FROM pipeline_events WHERE record_id='r6' AND step_id='find_contact' ORDER BY rowid DESC").get());
  assert.equal(receipt.passed,0);
  assert.match(receipt.reason,/^deferred:no_known_mailboxes:[a-f0-9]{64}$/);
  assert.equal(inspect(list,(db)=>db.prepare("SELECT disqualified_gate FROM records WHERE _row_id='r6'").get().disqualified_gate),'');
  const again=invoke('run',list,'--until','1','ready','--budget','1','--max-rows','1','--where',"business_name='r6'");
  assert.equal(again.status,0,again.stderr+again.stdout);
  assert.equal(JSON.parse(again.stdout).result.stop,'no_candidates');
  assert.equal(readFileSync(log,'utf8').trim().split('\n').length,10);
  const write=openListDb({listDir:list,readonly:false});
  write.prepare("UPDATE records SET site_text='changed' WHERE _row_id='r6'").run();
  write.close();
  const changed=invoke('run',list,'--until','1','ready','--budget','1','--max-rows','1','--where',"business_name='r6'");
  assert.equal(JSON.parse(changed.stdout).result.stop,'max_rows',changed.stderr+changed.stdout);
  assert.equal(readFileSync(log,'utf8').trim().split('\n').at(-1),'r6');
  assert.equal(readFileSync(log,'utf8').trim().split('\n').length,11);
});
