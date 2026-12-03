/**
 * Command-provider tools: live processes are bounded, timed-out tools are
 * killed with their process group, and every child is reaped.
 *
 * Regression for the 2026-12-03 incident: `pipeline --concurrency 10` had
 * 54–61 live tool children, plus leaked grandchildren. Two causes:
 * concurrent batch flushes each ran their own per-step pool, and a timeout
 * freed its slot (the retry spawned at once) without killing the tool's group.
 *
 * Processes are observed with `ps`, not with AO's own counters. Each test
 * tags its processes with a unique marker in argv.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import {
  executeCommand,
  executeJsonCommand,
} from '../dist/orchestrator/runtime/providers/command.js';
import { withCommandProcessLimit } from '../dist/orchestrator/runtime/providers/command-process.js';
import { MonidProvider } from '../dist/orchestrator/runtime/providers/monid.js';
import { isNonRetryableProviderError, providerCallTimedOut } from '../dist/orchestrator/lib/provider-retry.js';
import { openListDb, upsertRecord, ensureRecordColumns } from '../dist/orchestrator/runtime/db.js';
import { runPipelineDataflow } from '../dist/orchestrator/pipeline/dataflow.js';

const run = promisify(execFile);
const workDir = mkdtempSync(join(tmpdir(), 'ao-command-process-'));
const TOOL = join(workDir, 'fixture-tool.mjs');

// Fixture tool. Every process it creates carries --marker in argv.
//   --mode work      sleep FIXTURE_SLEEP_MS, print JSON, exit 0
//   --mode hang      ignore SIGTERM, spawn a SIGTERM-ignoring grandchild, never finish
//   --mode orphan    spawn a SIGTERM-ignoring grandchild, print JSON, exit 0 at once
// Each launch appends its pid to --log.
writeFileSync(TOOL, `
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
const arg = (name) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : ''; };
const mode = arg('--mode'); const marker = arg('--marker'); const log = arg('--log');
if (log) appendFileSync(log, process.pid + '\\n');
const grandchild = () => spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{}); setInterval(()=>{}, 1000)', '--', '--marker', marker], { stdio: 'ignore' });
if (mode === 'work') {
  setTimeout(() => { process.stdout.write(JSON.stringify({ value: 'ok' }) + '\\n'); }, Number(process.env.FIXTURE_SLEEP_MS || 300));
} else if (mode === 'hang') {
  process.on('SIGTERM', () => {});
  grandchild();
  setInterval(() => {}, 1000);
} else if (mode === 'orphan') {
  grandchild();
  process.stdout.write(JSON.stringify({ value: 'ok' }) + '\\n');
  process.exit(0);
}
`);

const psRows = async () => {
  const { stdout } = await run('/bin/ps', ['-A', '-o', 'pid=,ppid=,stat=,command=']);
  return stdout.split('\n').map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/)).filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), stat: m[3], command: m[4] }));
};
const liveWithMarker = async (marker) => (await psRows())
  .filter((row) => row.command.includes(marker) && !row.stat.startsWith('Z'));
const zombiesOfThisProcess = async () => (await psRows())
  .filter((row) => row.ppid === process.pid && row.stat.startsWith('Z'));

/** Sample live marker processes every 50ms until stop() is called. */
const sampleLive = (marker, predicate = () => true) => {
  const state = { max: 0, samples: 0, running: true };
  const loop = (async () => {
    while (state.running) {
      const rows = (await liveWithMarker(marker)).filter(predicate);
      state.max = Math.max(state.max, rows.length);
      state.samples += 1;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  })();
  return { stop: async () => { state.running = false; await loop; return state; } };
};

const isToolProcess = (row) => row.command.includes('fixture-tool.mjs');

const withEnv = async (vars, task) => {
  const previous = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  Object.assign(process.env, vars);
  try {
    return await task();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

const killMarker = async (marker) => {
  for (const row of await liveWithMarker(marker)) {
    try { process.kill(row.pid, 'SIGKILL'); } catch {}
  }
};

test.after(() => rmSync(workDir, { recursive: true, force: true }));

test('live tool processes never exceed the bound, however many calls are in flight', async (t) => {
  const marker = `ao-bound-${randomUUID()}`;
  t.after(() => killMarker(marker));
  const sampler = sampleLive(marker, isToolProcess);
  const outputs = await withEnv({ FIXTURE_SLEEP_MS: '250' }, () => withCommandProcessLimit(3, () => Promise.all(
    Array.from({ length: 12 }, (_, index) => executeJsonCommand({
      command: process.execPath,
      argv: [TOOL, '--mode', 'work', '--marker', marker],
      label: `bound-${index}`,
    })),
  )));
  const observed = await sampler.stop();

  assert.equal(outputs.length, 12);
  assert.ok(outputs.every((output) => output.value === 'ok'));
  assert.ok(observed.samples > 5, `sampler took ${observed.samples} samples`);
  assert.ok(observed.max >= 2, `expected real overlap, saw max ${observed.max}`);
  assert.ok(observed.max <= 3, `live tool processes reached ${observed.max} with a bound of 3`);
  assert.deepEqual(await liveWithMarker(marker), []);
  assert.deepEqual(await zombiesOfThisProcess(), []);
});

test('a timed-out tool is killed with its whole process group and reaped before the call settles', async (t) => {
  const marker = `ao-timeout-${randomUUID()}`;
  t.after(() => killMarker(marker));
  const started = Date.now();
  await assert.rejects(
    withEnv({ AO_COMMAND_KILL_GRACE_MS: '200' }, () => executeCommand({
      command: process.execPath,
      argv: [TOOL, '--mode', 'hang', '--marker', marker],
      timeoutMs: 300,
      label: 'Command provider "fixture" tool "HANG"',
    })),
    (error) => {
      assert.equal(error.message, 'Command provider "fixture" tool "HANG" timed out after 300ms.');
      return true;
    },
  );
  const elapsed = Date.now() - started;

  // The tool ignores SIGTERM and so does its grandchild. Both are gone the
  // moment the call settles: SIGKILL escalation reached the whole group.
  assert.deepEqual(await liveWithMarker(marker), []);
  assert.deepEqual(await zombiesOfThisProcess(), []);
  // SIGTERM at 300ms is ignored; SIGKILL lands after the 200ms grace.
  assert.ok(elapsed >= 500, `settled after ${elapsed}ms, before SIGTERM grace expired`);
});

test('grandchildren die with the group even when the tool itself exits cleanly', async (t) => {
  const marker = `ao-orphan-${randomUUID()}`;
  t.after(() => killMarker(marker));
  const output = await executeJsonCommand({
    command: process.execPath,
    argv: [TOOL, '--mode', 'orphan', '--marker', marker],
    label: 'orphan',
  });
  assert.deepEqual(output, { value: 'ok' });
  assert.deepEqual(await liveWithMarker(marker), []);
  assert.deepEqual(await zombiesOfThisProcess(), []);
});

const fixtureList = ({ records, mode, marker, log }) => {
  const listDir = join(workDir, `list-${randomUUID()}`);
  const globalRoot = join(listDir, 'global-root');
  mkdirSync(globalRoot, { recursive: true });
  writeFileSync(join(globalRoot, 'models.json'), JSON.stringify({
    schema_version: '1.0.0',
    providers: { openai: { provider: 'openai', models: ['gpt-4.1-mini'], updated_at: '' } },
  }));
  writeFileSync(join(listDir, 'outbound.yaml'), `
list: { name: command-process-fixture }
business: { name: Fixture, description: t, icp: t, offer: t }
ai: { default_model: openai/gpt-4.1-mini }
pipeline:
  - kind: enrich
    id: slow_fetch
    concurrency: 3
    action: tool_call
    tool: {server: fixture, tools: [SLOW], effect: {class: data_lookup}}
    args_map: {mode: tool_mode}
    output_map: {fetched: value}
    outputs:
      fetched: {type: string, description: Fixture value.}
    inputs: [tool_mode]
    on_error: fail
`);
  writeFileSync(join(listDir, 'mcp.json'), JSON.stringify({ mcpServers: { fixture: {
    type: 'command',
    command: process.execPath,
    args: [TOOL],
    tools: [{
      slug: 'SLOW',
      description: 'fixture',
      input_schema: { type: 'object', properties: { mode: { type: 'string' } } },
      invoke: { argv: ['--mode', '{{mode}}', '--marker', marker, '--log', log], result: 'stdout_json' },
    }],
  } } }));
  const db = openListDb({ listDir, readonly: false });
  ensureRecordColumns({ db, columns: ['tool_mode', 'fetched'] });
  for (let index = 0; index < records; index += 1) {
    upsertRecord({ db, row: { _row_id: `r${String(index).padStart(3, '0')}`, business_name: `Biz ${index}`, tool_mode: mode } });
  }
  db.close();
  return { listDir, globalRoot };
};

const launches = (log) => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0);

test('pipeline --concurrency bounds live tool processes across concurrent batch flushes', async (t) => {
  const marker = `ao-pipeline-${randomUUID()}`;
  t.after(() => killMarker(marker));
  const log = join(workDir, `${marker}.log`);
  // 60 records, enrich batch_size 10, step concurrency 3: six batches flush at
  // once, each with its own pool of three, so 18 tools would be in flight.
  const { listDir, globalRoot } = fixtureList({ records: 60, mode: 'work', marker, log });
  const sampler = sampleLive(marker, isToolProcess);
  const summary = await withEnv({ AO_GLOBAL_ROOT: globalRoot, FIXTURE_SLEEP_MS: '300' }, () => runPipelineDataflow({ listDir, concurrency: 10 }));
  const observed = await sampler.stop();

  assert.equal(summary.processed, 60, JSON.stringify(summary.errors?.slice(0, 2)));
  assert.equal(launches(log), 60);
  assert.ok(observed.max >= 5, `expected real overlap, saw max ${observed.max}`);
  assert.ok(observed.max <= 10, `live tool processes reached ${observed.max} at --concurrency 10`);
  assert.deepEqual(await liveWithMarker(marker), []);
  assert.deepEqual(await zombiesOfThisProcess(), []);
});

test('a timed-out tool step is launched once per run, failed with the timeout, and retried by the next run', async (t) => {
  const marker = `ao-pipeline-timeout-${randomUUID()}`;
  t.after(() => killMarker(marker));
  const log = join(workDir, `${marker}.log`);
  const { listDir, globalRoot } = fixtureList({ records: 1, mode: 'hang', marker, log });
  const runOnce = () => withEnv({
    AO_GLOBAL_ROOT: globalRoot,
    AO_COMMAND_TIMEOUT_MS: '300',
    AO_COMMAND_KILL_GRACE_MS: '200',
  }, () => runPipelineDataflow({ listDir, concurrency: 10 }));
  const stalenessRow = () => {
    const db = openListDb({ listDir, readonly: true });
    const row = db.prepare('SELECT 1 FROM staleness WHERE record_id = ? AND step_id = ?').get('r000', 'slow_fetch');
    db.close();
    return row;
  };
  const summary = await runOnce();

  assert.equal(summary.processed, 0);
  assert.equal(summary.failed, 1);
  assert.equal(summary.errored, 1);
  assert.deepEqual(summary.errors.map((error) => ({ ...error })), [{
    step: 'slow_fetch',
    record_id: 'r000',
    error: 'tool_call:slow_fetch: provider waterfall exhausted after [fixture:SLOW]: fixture:SLOW: fixture:SLOW: Command provider "fixture" tool "SLOW" timed out after 300ms.',
    errored: true,
  }]);
  // A timed-out call may already have done, and billed, its work, so there is
  // no in-process second attempt.
  assert.equal(launches(log), 1);
  const db = openListDb({ listDir, readonly: true });
  assert.equal(db.prepare('SELECT fetched FROM records WHERE _row_id = ?').get('r000').fetched, '');
  db.close();
  // Not memoized as a permanent failure: the next run must try the record again.
  assert.equal(stalenessRow(), undefined);
  assert.deepEqual(await liveWithMarker(marker), []);
  assert.deepEqual(await zombiesOfThisProcess(), []);

  // A later run, with nothing about the record or step changed, re-executes it,
  // again exactly once.
  const later = await runOnce();
  assert.equal(later.failed, 1);
  assert.equal(launches(log), 2);
  assert.equal(stalenessRow(), undefined);
  assert.deepEqual(await liveWithMarker(marker), []);
  assert.deepEqual(await zombiesOfThisProcess(), []);
});

// A fake `monid` CLI. `run` logs its pid and hangs (ignoring SIGTERM, with a
// grandchild), the way a slow paid run does. The script's path carries the
// marker, so ps sees every process it creates.
const MONID_TIMEOUT_MS = 1500; // generous: the fake must start and log under load
const MONID_SLOW = { slug: 'MONID__FIXTURE__SLOW', provider: 'fixture', endpoint: '/slow' };
const writeFakeMonid = ({ marker, log }) => {
  const monid = join(workDir, `monid-${marker}.mjs`);
  writeFileSync(monid, `#!${process.execPath}
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
if (process.argv[2] !== 'run') { process.stdout.write('{}\\n'); process.exit(0); }
appendFileSync(${JSON.stringify(log)}, process.pid + '\\n');
process.on('SIGTERM', () => {});
spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{}); setInterval(()=>{}, 1000)', '--', '--marker', ${JSON.stringify(marker)}], { stdio: 'ignore' });
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  return monid;
};

test('a Monid command timeout keeps its timeout flag, its message, and stays retryable', async (t) => {
  const marker = `ao-monid-unit-${randomUUID()}`;
  t.after(() => killMarker(marker));
  const provider = new MonidProvider({
    command: writeFakeMonid({ marker, log: join(workDir, `${marker}.log`) }),
    commandTimeoutMs: MONID_TIMEOUT_MS,
  });
  // A registered schema means executeTool starts `monid run` and nothing else.
  provider.registerSchemas([{ ...MONID_SLOW, server: 'monid', name: 'slow', description: 'fixture', input_schema: { type: 'object', properties: {} } }]);

  await assert.rejects(
    withEnv({ AO_COMMAND_KILL_GRACE_MS: '200' }, () => provider.executeTool(MONID_SLOW.slug, { mode: 'hang' })),
    (error) => {
      assert.equal(providerCallTimedOut(error), true, 'a timed-out run may have billed: the runner must not run it again in-process');
      assert.equal(error.name, 'MonidProviderError');
      assert.equal(error.message, `Monid run fixture/slow failed: Monid run fixture/slow timed out after ${MONID_TIMEOUT_MS}ms.`);
      // decision_makers hands this error to the runner as-is; non-retryable
      // would memoize a transient timeout as a permanent failure.
      assert.equal(isNonRetryableProviderError(error), false);
      return true;
    },
  );
  assert.deepEqual(await liveWithMarker(marker), []);
});

// The tool catalog carries the schema, so `run` is the only subcommand AO starts.
const monidFixtureList = ({ marker, log }) => {
  const listDir = join(workDir, `monid-list-${randomUUID()}`);
  const globalRoot = join(listDir, 'global-root');
  mkdirSync(join(listDir, '.outbound'), { recursive: true });
  mkdirSync(globalRoot, { recursive: true });
  const monid = writeFakeMonid({ marker, log });
  writeFileSync(join(globalRoot, 'models.json'), JSON.stringify({
    schema_version: '1.0.0',
    providers: { openai: { provider: 'openai', models: ['gpt-4.1-mini'], updated_at: '' } },
  }));
  writeFileSync(join(listDir, '.outbound', 'tool-catalog.json'), JSON.stringify({
    [`monid:${MONID_SLOW.slug}`]: {
      description: 'fixture',
      parameters: { type: 'object', properties: { mode: { type: 'string' } } },
      provider: MONID_SLOW.provider,
      endpoint: MONID_SLOW.endpoint,
    },
  }));
  writeFileSync(join(listDir, 'outbound.yaml'), `
list: { name: monid-timeout-fixture }
business: { name: Fixture, description: t, icp: t, offer: t }
ai: { default_model: openai/gpt-4.1-mini }
pipeline:
  - kind: enrich
    id: monid_fetch
    action: tool_call
    tool: {server: monid, tools: [MONID__FIXTURE__SLOW], effect: {class: data_lookup}}
    args_map: {mode: tool_mode}
    output_map: {fetched: value}
    outputs:
      fetched: {type: string, description: Fixture value.}
    inputs: [tool_mode]
    on_error: fail
`);
  const db = openListDb({ listDir, readonly: false });
  ensureRecordColumns({ db, columns: ['tool_mode', 'fetched'] });
  upsertRecord({ db, row: { _row_id: 'r000', business_name: 'Biz 0', tool_mode: 'hang' } });
  db.close();
  return { listDir, globalRoot, monid };
};

test('a timed-out Monid run is launched once per run, failed with the timeout, and retried by the next run', async (t) => {
  const marker = `ao-monid-timeout-${randomUUID()}`;
  t.after(() => killMarker(marker));
  const log = join(workDir, `${marker}.log`);
  const { listDir, globalRoot, monid } = monidFixtureList({ marker, log });
  // The Monid provider is a process-wide singleton that reads these when it is
  // first built, so they hold for both runs.
  const runOnce = () => withEnv({
    AO_GLOBAL_ROOT: globalRoot,
    AO_MONID_COMMAND: monid,
    AO_MONID_COMMAND_TIMEOUT_MS: String(MONID_TIMEOUT_MS),
    AO_COMMAND_KILL_GRACE_MS: '200',
  }, () => runPipelineDataflow({ listDir, concurrency: 10 }));
  const stalenessRow = () => {
    const db = openListDb({ listDir, readonly: true });
    const row = db.prepare('SELECT 1 FROM staleness WHERE record_id = ? AND step_id = ?').get('r000', 'monid_fetch');
    db.close();
    return row;
  };

  const summary = await runOnce();

  assert.equal(summary.failed, 1);
  // The MonidProviderError's own message, unwrapped by the tool layer.
  assert.deepEqual(summary.errors.map((error) => error.error), [
    `tool_call:monid_fetch: provider waterfall exhausted after [monid:MONID__FIXTURE__SLOW]: monid:MONID__FIXTURE__SLOW: Monid run fixture/slow failed: Monid run fixture/slow timed out after ${MONID_TIMEOUT_MS}ms.`,
  ]);
  // The run may already have been accepted and billed: no in-process second run.
  assert.equal(launches(log), 1);
  // Not a permanent failure: nothing is memoized, so the next run tries again.
  assert.equal(stalenessRow(), undefined);
  assert.deepEqual(await liveWithMarker(marker), []);

  const later = await runOnce();
  assert.equal(later.failed, 1);
  assert.equal(launches(log), 2);
  assert.equal(stalenessRow(), undefined);
  assert.deepEqual(await liveWithMarker(marker), []);
  assert.deepEqual(await zombiesOfThisProcess(), []);
});

test('a tool that fails to start releases its slot', async (t) => {
  const marker = `ao-start-fail-${randomUUID()}`;
  t.after(() => killMarker(marker));
  await withCommandProcessLimit(1, async () => {
    await assert.rejects(
      executeCommand({ command: join(workDir, 'does-not-exist'), argv: [], label: 'missing' }),
      /missing failed to start: .*ENOENT/,
    );
    const output = await withEnv({ FIXTURE_SLEEP_MS: '10' }, () => executeJsonCommand({
      command: process.execPath,
      argv: [TOOL, '--mode', 'work', '--marker', marker],
      label: 'after-start-failure',
    }));
    assert.deepEqual(output, { value: 'ok' });
  });
});
