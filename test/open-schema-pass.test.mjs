/**
 * The writable-open schema pass runs once per DB (per pass fingerprint and
 * schema cookie), not on every open, and at most one process runs it at a time.
 *
 * Behavior pinned here:
 * - a stamped DB opens with no schema work: the schema cookie does not move
 *   (so concurrent connections keep their prepared statements);
 * - `query` on a stamped DB does not rebuild views;
 * - a failing step and a canary-scoped pass both leave the DB unstamped, so
 *   the next open runs the pass again, and both release the lease;
 * - the lease: N concurrent first opens (after a fingerprint change) run the
 *   steps in exactly one process; a dead, reused or expired holder is taken
 *   over; a live holder is waited on; a holder that lost its lease stops
 *   before its next step and never stamps;
 * - the fence: a holder stopped at any step and taken over writes nothing
 *   after it resumes (AO_FAULT_INJECT_SCHEMA_PASS_STOP_AT_STEP); each step's
 *   writes commit together or not at all; between steps the holder holds no
 *   write lock, and a normal writer running through a pass never sees
 *   "database is locked".
 *
 * Already covered elsewhere:
 * - an outside ALTER makes the next open re-run the pass: aged-schema-open;
 * - user_version 0 DBs with legacy data migrate on open:
 *   content-addressed-evidence, score-stage.
 *
 * Multi-process cases run openers as child processes. The waiter sleeps
 * synchronously, so an in-process opener that should not wait would hang the
 * test runner instead of failing it.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { openListDb } from '../dist/orchestrator/runtime/db.js';
import { queryCommand } from '../dist/commands/data-access.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DB_MODULE_URL = pathToFileURL(join(ROOT, 'dist', 'orchestrator', 'runtime', 'db.js')).href;
const STEP_COUNT = 16;
const LAST_STEP = STEP_COUNT - 1;

const dbPath = (listDir) => join(listDir, '.outbound', 'prospects.db');

const newList = (prefix = 'ao-schema-pass-') => {
  const listDir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(listDir, '.outbound'), { recursive: true });
  return listDir;
};

const raw = (listDir) => {
  const db = new Database(dbPath(listDir));
  db.pragma('busy_timeout = 10000');
  return db;
};

const pragmas = (listDir) => {
  const db = raw(listDir);
  try {
    return {
      user_version: Number(db.pragma('user_version', { simple: true })),
      schema_version: Number(db.pragma('schema_version', { simple: true })),
    };
  } finally {
    db.close();
  }
};

const leaseRows = (listDir) => {
  const db = raw(listDir);
  try {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_pass_lease'").get();
    return exists ? db.prepare('SELECT * FROM schema_pass_lease').all() : [];
  } finally {
    db.close();
  }
};

/**
 * A list whose pass has run once and is then due again (user_version 0), with
 * `records` rows so the pass takes long enough (hundreds of ms) for another
 * process to act while it runs.
 */
const unstampedList = ({ records = 0, stamp = 0 } = {}) => {
  const listDir = newList();
  openListDb({ listDir, readonly: false }).close();
  const db = raw(listDir);
  try {
    const now = new Date().toISOString();
    const insert = db.prepare(`
      INSERT INTO records (_row_id, business_name, sequence_name, sequence_status, _created_at, _updated_at, created_at, updated_at)
      VALUES (?, ?, 'default', 'idle', ?, ?, ?, ?)
    `);
    db.transaction(() => {
      for (let index = 0; index < records; index += 1) insert.run(`rec_${index}`, `Business ${index}`, now, now, now, now);
    })();
    db.pragma(`user_version = ${stamp}`);
  } finally {
    db.close();
  }
  return listDir;
};

/** A stamp an older build (a different pass fingerprint) left behind. */
const OLD_BUILD_STAMP = 0x1234567;

const LEASE_DDL = `CREATE TABLE IF NOT EXISTS schema_pass_lease (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  holder TEXT NOT NULL,
  pid INTEGER NOT NULL,
  host TEXT NOT NULL,
  started TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL
)`;

const writeLease = (listDir, { holder, pid, started = '', expiresAt, host = hostname() }) => {
  const db = raw(listDir);
  try {
    db.exec(LEASE_DDL);
    db.prepare(`
      INSERT OR REPLACE INTO schema_pass_lease (id, holder, pid, host, started, expires_at)
      VALUES (1, ?, ?, ?, ?, ?)
    `).run(holder, pid, host, started, expiresAt);
  } finally {
    db.close();
  }
};

const processStartTime = (pid) => String(execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' })).trim();

// Child opener: imports the module, reports `ready`, then (with --barrier)
// blocks until the parent closes its stdin, then does one writable open and
// reports the pragmas its handle sees.
const OPENER = `
import { readFileSync } from 'node:fs';
const { openListDb } = await import(${JSON.stringify(DB_MODULE_URL)});
const [listDir, mode] = process.argv.slice(1);
process.stdout.write('ready\\n');
if (mode === '--barrier') readFileSync(0);
const db = openListDb({ listDir, readonly: false });
const opened = {
  user_version: Number(db.pragma('user_version', { simple: true })),
  schema_version: Number(db.pragma('schema_version', { simple: true })),
};
db.close();
process.stdout.write('opened ' + JSON.stringify(opened) + '\\n');
`;

const openedPragmas = (stdout) => {
  const line = String(stdout || '').split('\n').find((entry) => entry.startsWith('opened '));
  return line ? JSON.parse(line.slice('opened '.length)) : null;
};

const traceEvents = (stderr) => String(stderr || '').split('\n')
  .map((line) => line.trim())
  .filter((line) => line.startsWith('{'))
  .map((line) => JSON.parse(line))
  .filter((event) => event.schema_pass);

const openerEnv = (extra = {}) => {
  const env = { ...process.env, AO_SCHEMA_PASS_TRACE: '1', ...extra };
  if (!('AO_FAULT_INJECT_SCHEMA_PASS_STOP_AT_STEP' in extra)) delete env.AO_FAULT_INJECT_SCHEMA_PASS_STOP_AT_STEP;
  return env;
};

/** One opener, synchronously, killed after timeoutMs. */
const runOpener = (listDir, { timeoutMs = 60_000 } = {}) => {
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', OPENER, listDir], {
    env: openerEnv(),
    encoding: 'utf8',
    timeout: timeoutMs,
  });
  return { ...run, events: traceEvents(run.stderr) };
};

/** An opener as a live child process, with its trace events streamed to `onEvent`. */
const startOpener = (listDir, { barrier = false, env = {}, onEvent = () => {} } = {}) => {
  const child = spawn(process.execPath, ['--input-type=module', '-e', OPENER, listDir, ...(barrier ? ['--barrier'] : [])], {
    env: openerEnv(env),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const state = { child, stdout: '', events: [], stderr: '' };
  let pending = '';
  child.stdout.on('data', (chunk) => { state.stdout += chunk; });
  child.stderr.on('data', (chunk) => {
    state.stderr += chunk;
    pending += chunk;
    const lines = pending.split('\n');
    pending = lines.pop();
    for (const event of traceEvents(lines.join('\n'))) {
      state.events.push(event);
      onEvent(event, state);
    }
  });
  state.ready = new Promise((resolve) => {
    const check = () => (state.stdout.includes('ready') ? resolve() : setTimeout(check, 10));
    check();
  });
  state.exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  return state;
};

const until = async (predicate, { timeoutMs = 60_000, label = 'condition' } = {}) => {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

const within = (promise, ms, label) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms).unref()),
]);

/** True once the OS reports the process as stopped (SIGSTOP). */
const isStopped = (pid) => {
  const run = spawnSync('ps', ['-o', 'state=', '-p', String(pid)], { encoding: 'utf8' });
  return String(run.stdout || '').trim().startsWith('T');
};

/** Every schema object's definition plus the pragmas: equal iff no DDL ran. */
const schemaSnapshot = (listDir) => {
  const db = raw(listDir);
  try {
    return {
      objects: db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name != 'schema_pass_lease' ORDER BY type, name").all(),
      user_version: Number(db.pragma('user_version', { simple: true })),
      schema_version: Number(db.pragma('schema_version', { simple: true })),
    };
  } finally {
    db.close();
  }
};

const viewNames = (listDir) => {
  const db = raw(listDir);
  try {
    return db.prepare("SELECT name FROM sqlite_master WHERE type = 'view'").all().map((row) => row.name);
  } finally {
    db.close();
  }
};

// ---------------------------------------------------------------------------
// Single process: the stamp gate
// ---------------------------------------------------------------------------

const stampedNoOps = [
  ['a second writable open', (listDir) => openListDb({ listDir, readonly: false }).close()],
  ['query', (listDir) => queryCommand({ list: listDir, sql: 'SELECT COUNT(*) AS n FROM records_enriched' })],
];

for (const [label, action] of stampedNoOps) {
  test(`${label} on a stamped DB does no schema work (schema cookie unchanged)`, () => {
    const listDir = newList();
    openListDb({ listDir, readonly: false }).close();
    const before = pragmas(listDir);
    assert.notEqual(before.user_version, 0, 'the first writable open stamps the DB');

    action(listDir);

    assert.deepEqual(pragmas(listDir), before, 'no DDL ran: views were not rebuilt and the stamp still holds');
  });
}

test('a failing step leaves the DB unstamped and releases the lease, so the next open runs the pass again', () => {
  const listDir = newList();
  openListDb({ listDir, readonly: false }).close();
  // A table squatting on a view name makes the view step's DROP VIEW fail.
  // The DDL moves the schema cookie, so the next open must run the pass.
  const db = raw(listDir);
  db.exec('DROP VIEW records_enriched; CREATE TABLE records_enriched (squatter TEXT)');
  db.close();

  assert.throws(() => openListDb({ listDir, readonly: false }), /records_enriched/);
  assert.deepEqual(leaseRows(listDir), [], 'a failed pass releases its lease');
  // Nothing changed since: an unstamped DB runs the pass (and fails) again
  // rather than opening on a fast path with the view missing.
  assert.throws(() => openListDb({ listDir, readonly: false }), /records_enriched/);

  const fix = raw(listDir);
  fix.exec('DROP TABLE records_enriched');
  fix.close();
  openListDb({ listDir, readonly: false }).close();
  assert.ok(viewNames(listDir).includes('records_enriched'), 'the pass ran again and rebuilt the view');
});

test('a pass under canary isolation is not stamped; the first open after isolation is lifted runs it', () => {
  const listDir = unstampedList();
  const canaryFile = join(listDir, '.outbound', 'canary.json');
  writeFileSync(canaryFile, JSON.stringify({ mode: 'canary' }));

  openListDb({ listDir, readonly: false }).close();
  assert.equal(pragmas(listDir).user_version, 0, 'a canary-scoped pass is partial by design: no stamp');
  assert.deepEqual(leaseRows(listDir), [], 'the lease is released without stamping');

  writeFileSync(canaryFile, JSON.stringify({ mode: 'off' }));
  openListDb({ listDir, readonly: false }).close();
  assert.notEqual(pragmas(listDir).user_version, 0);
});

// ---------------------------------------------------------------------------
// Multi-process: the lease
// ---------------------------------------------------------------------------

test('concurrent first opens after a fingerprint change run the pass in exactly one process and all end on its stamp', async () => {
  // Stamped by an older build: the fingerprint moved, so the pass is due
  // (the release case: every lane's first opens after an upgrade).
  const listDir = unstampedList({ records: 5000, stamp: OLD_BUILD_STAMP });
  const openers = Array.from({ length: 4 }, () => startOpener(listDir, { barrier: true }));
  await Promise.all(openers.map((opener) => opener.ready));
  openers.forEach((opener) => opener.child.stdin.end()); // release the barrier
  const exits = await within(Promise.all(openers.map((opener) => opener.exited)), 120_000, 'the openers')
    .finally(() => openers.forEach((opener) => opener.child.kill('SIGKILL')));

  exits.forEach((exit, index) => assert.equal(exit.code, 0, `opener ${index} failed: ${openers[index].stderr}`));
  const writers = openers.filter((opener) => opener.events.some((event) => ['step', 'step_done', 'locked'].includes(event.schema_pass)));
  assert.equal(writers.length, 1, 'exactly one process runs (and writes) the steps');
  assert.equal(writers[0].events.filter((event) => event.schema_pass === 'step_done').length, STEP_COUNT);
  assert.equal(openers.flatMap((opener) => opener.events).filter((event) => event.schema_pass === 'stamped').length, 1);

  const after = pragmas(listDir);
  assert.notEqual(after.user_version, 0);
  assert.notEqual(after.user_version, OLD_BUILD_STAMP);
  openers.forEach((opener, index) => assert.deepEqual(openedPragmas(opener.stdout), after, `opener ${index} returned on the final stamp and cookie`));
  assert.deepEqual(leaseRows(listDir), [], 'no lease row is left behind');

  const next = runOpener(listDir);
  assert.equal(next.status, 0, next.stderr);
  assert.deepEqual(next.events, [], 'the next open takes the fast path: no lease, no steps');
  assert.deepEqual(pragmas(listDir), after);
});

test('a lease held by a live process (same pid and start time, unexpired) is waited on, not taken', () => {
  const listDir = unstampedList();
  const holder = spawn('sleep', ['60'], { stdio: 'ignore' });
  try {
    writeLease(listDir, {
      holder: 'live-holder',
      pid: holder.pid,
      started: processStartTime(holder.pid),
      expiresAt: Date.now() + 10 * 60_000,
    });

    const run = runOpener(listDir, { timeoutMs: 2500 });

    assert.equal(run.signal, 'SIGTERM', 'the opener was still waiting when it was stopped');
    assert.ok(run.events.some((event) => event.schema_pass === 'waiting'));
    assert.equal(run.events.filter((event) => ['claimed', 'step'].includes(event.schema_pass)).length, 0);
    assert.equal(pragmas(listDir).user_version, 0);
  } finally {
    holder.kill('SIGKILL');
  }
});

const takeoverCases = [
  ['the holder pid is gone', () => {
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    return { pid: gone, started: '', expiresAt: Date.now() + 10 * 60_000 };
  }],
  ['the holder pid was reused by another process (start time differs)', (sleeper) => ({
    pid: sleeper.pid, started: 'Mon Jan  1 00:00:00 2001', expiresAt: Date.now() + 10 * 60_000,
  })],
  ['the lease expired although its holder is alive', (sleeper) => ({
    pid: sleeper.pid, started: processStartTime(sleeper.pid), expiresAt: 0,
  })],
];

for (const [label, lease] of takeoverCases) {
  test(`a stale lease is taken over at once when ${label}`, () => {
    const listDir = unstampedList();
    const sleeper = spawn('sleep', ['60'], { stdio: 'ignore' });
    try {
      writeLease(listDir, { holder: 'stale-holder', ...lease(sleeper) });

      // Well under the 5-minute lease expiry: only an immediate takeover finishes.
      const run = runOpener(listDir, { timeoutMs: 30_000 });

      assert.equal(run.status, 0, `opener did not finish: ${run.signal || run.stderr}`);
      const claimed = run.events.find((event) => event.schema_pass === 'claimed');
      assert.equal(claimed?.took_over, 'stale-holder');
      assert.ok(run.events.some((event) => event.schema_pass === 'stamped'));
      assert.notEqual(pragmas(listDir).user_version, 0);
      assert.deepEqual(leaseRows(listDir), []);
    } finally {
      sleeper.kill('SIGKILL');
    }
  });
}

test('a holder that loses its lease mid-pass stops before its next step, never stamps, and finishes after the new holder', async () => {
  const listDir = unstampedList({ records: 20000 });
  let overwritten = false;
  const opener = startOpener(listDir, {
    onEvent: (event) => {
      if (overwritten || event.schema_pass !== 'step') return;
      // As soon as the holder is running steps, another live holder takes the
      // lease (what a takeover after this holder stalled past expiry looks like).
      overwritten = true;
      writeLease(listDir, { holder: 'new-holder', pid: process.pid, started: '', expiresAt: Date.now() + 10 * 60_000 });
    },
  });
  try {
    await until(() => opener.events.some((event) => event.schema_pass === 'waiting'), { label: 'the holder to start waiting' });

    const lost = opener.events.findIndex((event) => event.schema_pass === 'lease_lost');
    assert.ok(lost >= 0, 'the holder noticed it lost the lease');
    assert.equal(opener.events[lost].during, 'steps', 'it noticed at a step boundary, not only at the stamp');
    const stepsBeforeLoss = opener.events.slice(0, lost).filter((event) => event.schema_pass === 'step');
    assert.ok(stepsBeforeLoss.length < STEP_COUNT, 'it did not run the remaining steps');
    assert.ok(!stepsBeforeLoss.some((event) => event.index === LAST_STEP));
    assert.ok(!opener.events.some((event) => event.schema_pass === 'stamped'));
    assert.equal(pragmas(listDir).user_version, 0, 'a holder without the lease never stamps');

    // The new holder goes away without stamping: the old one takes over and finishes.
    const db = raw(listDir);
    db.prepare('DELETE FROM schema_pass_lease').run();
    db.close();
    const exit = await within(opener.exited, 60_000, 'the holder to finish');
    assert.equal(exit.code, 0, opener.stderr);
    const after = opener.events.slice(lost + 1);
    assert.equal(after.filter((event) => event.schema_pass === 'step').length, STEP_COUNT);
    assert.ok(after.some((event) => event.schema_pass === 'stamped'));
    assert.notEqual(pragmas(listDir).user_version, 0);
  } finally {
    opener.child.kill('SIGKILL');
  }
});

// ---------------------------------------------------------------------------
// The fence: every schema write is checked against the lease in its own
// transaction
// ---------------------------------------------------------------------------

const STOP_AT_STEP = 'AO_FAULT_INJECT_SCHEMA_PASS_STOP_AT_STEP';

const staleHolderCases = [
  [2, 'record_compat'],
  [14, 'content_addressed_evidence'], // the migration step that fences its own batches
  [15, 'data_access_views'], // DROP/CREATE VIEW
];

for (const [index, name] of staleHolderCases) {
  test(`a holder stopped at step ${index} (${name}) and taken over writes nothing after it resumes`, { timeout: 90_000 }, async () => {
    const listDir = unstampedList();
    const stale = startOpener(listDir, { env: { [STOP_AT_STEP]: String(index) } });
    try {
      await until(() => stale.events.some((event) => event.schema_pass === 'step' && event.index === index), { label: `step ${index}` });
      await until(() => isStopped(stale.child.pid), { label: 'the holder to stop itself' });
      const token = stale.events.find((event) => event.schema_pass === 'claimed').token;
      assert.equal(stale.events.find((event) => event.schema_pass === 'step' && event.index === index).name, name);

      // Between steps the holder holds no write lock: this write needs it at
      // once (no busy wait). It expires the lease, as a suspended holder's would.
      const db = raw(listDir);
      db.pragma('busy_timeout = 0');
      const expired = db.prepare('UPDATE schema_pass_lease SET expires_at = 0 WHERE holder = ?').run(token).changes;
      db.close();
      assert.equal(expired, 1);

      const successor = runOpener(listDir);
      assert.equal(successor.status, 0, successor.stderr);
      assert.equal(successor.events.find((event) => event.schema_pass === 'claimed')?.took_over, token);
      assert.ok(successor.events.some((event) => event.schema_pass === 'stamped'));
      const stamped = schemaSnapshot(listDir);

      stale.child.kill('SIGCONT');
      // A holder that wrote stale DDL would find the stamp gone, run the pass
      // again and stop itself again: bounded, so that fails instead of hanging.
      const exit = await within(stale.exited, 30_000, 'the stale holder to exit');
      assert.equal(exit.code, 0, stale.stderr);

      const resumed = stale.events.slice(stale.events.findIndex((event) => event.schema_pass === 'step' && event.index === index) + 1);
      assert.ok(resumed.some((event) => event.schema_pass === 'lease_lost' && event.during === 'steps'), 'it found the lease lost');
      assert.deepEqual(
        resumed.filter((event) => ['locked', 'step_done', 'stamped'].includes(event.schema_pass)),
        [],
        'no fenced write committed after the takeover',
      );
      assert.deepEqual(schemaSnapshot(listDir), stamped, 'no DDL and no stamp from the stale holder');
      assert.deepEqual(openedPragmas(stale.stdout), { user_version: stamped.user_version, schema_version: stamped.schema_version });
      assert.deepEqual(leaseRows(listDir), []);
    } finally {
      stale.child.kill('SIGKILL');
    }
  });
}

test('a step that fails part-way leaves none of its writes', () => {
  const listDir = newList();
  openListDb({ listDir, readonly: false }).close();
  // The view step drops and recreates records_enriched first and tool_usage
  // last. A marker definition on the first and a table squatting on the last
  // make the step write, then fail.
  const db = raw(listDir);
  db.exec(`
    DROP VIEW records_enriched; CREATE VIEW records_enriched AS SELECT 'marker' AS marker;
    DROP VIEW tool_usage; CREATE TABLE tool_usage (squatter TEXT);
  `);
  db.close();
  // Earlier steps commit (and may move the cookie); compare definitions.
  const definitions = (snapshot) => ({ objects: snapshot.objects, user_version: snapshot.user_version });
  const before = schemaSnapshot(listDir);

  assert.throws(() => openListDb({ listDir, readonly: false }), /tool_usage/);

  const after = schemaSnapshot(listDir);
  assert.match(after.objects.find((object) => object.name === 'records_enriched').sql, /'marker'/, 'the first rebuild was rolled back');
  assert.deepEqual(definitions(after), definitions(before), 'no view the step had already rebuilt survived its failure; no stamp');
  assert.deepEqual(leaseRows(listDir), []);
});

// A normal pipeline writer: busy_timeout 5000 (what openRawDb sets), one small
// UPDATE every 10 ms until its stdin closes; reports each write's completion
// time and every error.
const WRITER = `
import { createRequire } from 'node:module';
const [dbFile, packageJson] = process.argv.slice(1);
const Database = createRequire(packageJson)('better-sqlite3');
const db = new Database(dbFile);
db.pragma('busy_timeout = 5000');
const update = db.prepare("UPDATE records SET business_name = ? WHERE _row_id = 'rec_0'");
let stop = false;
process.stdin.on('end', () => { stop = true; });
process.stdin.resume();
const done = [];
const errors = [];
const tick = () => {
  if (stop) {
    db.close();
    process.stdout.write(JSON.stringify({ done, errors }) + '\\n');
    return;
  }
  try { update.run(String(Date.now())); done.push(Date.now()); } catch (error) { errors.push(String(error.message)); }
  setTimeout(tick, 10);
};
process.stdout.write('ready\\n');
tick();
`;

test('a normal writer running through a whole pass never sees "database is locked" and keeps writing during it', { timeout: 90_000 }, async () => {
  const listDir = unstampedList({ records: 20000, stamp: OLD_BUILD_STAMP });
  const writer = spawn(process.execPath, ['--input-type=module', '-e', WRITER, dbPath(listDir), join(ROOT, 'package.json')], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let writerOut = '';
  let writerErr = '';
  writer.stdout.on('data', (chunk) => { writerOut += chunk; });
  writer.stderr.on('data', (chunk) => { writerErr += chunk; });
  const writerExited = new Promise((resolve) => writer.on('exit', (code) => resolve(code)));
  try {
    await until(() => writerOut.includes('ready'), { label: 'the writer' });
    const opener = startOpener(listDir);
    const exit = await within(opener.exited, 60_000, 'the pass');
    assert.equal(exit.code, 0, opener.stderr);
    await new Promise((resolve) => setTimeout(resolve, 100));
    writer.stdin.end();
    assert.equal(await within(writerExited, 30_000, 'the writer'), 0, writerErr);

    const stats = JSON.parse(writerOut.split('\n').find((line) => line.startsWith('{')));
    assert.deepEqual(stats.errors, [], 'no write failed');
    const passStart = opener.events.find((event) => event.schema_pass === 'step').at;
    const passEnd = opener.events.filter((event) => event.schema_pass === 'step_done').at(-1).at;
    const during = stats.done.filter((at) => at > passStart && at < passEnd).length;
    assert.ok(during >= 2, `the writer kept writing while the steps ran (${during} writes in ${passEnd - passStart} ms)`);
  } finally {
    writer.kill('SIGKILL');
  }
});
