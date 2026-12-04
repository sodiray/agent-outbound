/**
 * `unsuppress <list>` removes operator-written rows from one list's registry
 * and the global row each one mirrors (same entry_id), never another list's
 * global row.
 *
 * Governing invariant: a failure at any point leaves the identifier
 * suppressed everywhere it was. The list row goes first; in the same list
 * transaction its entry_id is queued in a durable outbox. Then the global
 * mirror is deleted by entry_id, and every later `unsuppress` on the list
 * drains the outbox.
 *
 * Failures are injected with triggers on the real registry files. No AO
 * module is mocked.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { suppressCommand, unsuppressCommand } from '../dist/commands/index.js';
import {
  addSuppression,
  hasSuppression,
  openGlobalSuppressionDb,
  openListDb,
} from '../dist/orchestrator/runtime/db.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const withGlobalRoot = (fn) => {
  const previous = process.env.AO_GLOBAL_ROOT;
  const globalRoot = mkdtempSync(join(tmpdir(), 'ao-unsuppress-global-'));
  process.env.AO_GLOBAL_ROOT = globalRoot;
  try {
    return fn(globalRoot);
  } finally {
    if (previous === undefined) delete process.env.AO_GLOBAL_ROOT;
    else process.env.AO_GLOBAL_ROOT = previous;
  }
};

const newList = () => {
  const listDir = mkdtempSync(join(tmpdir(), 'ao-unsuppress-list-'));
  openListDb({ listDir, readonly: false }).close();
  return listDir;
};

const listDbPath = (listDir) => join(listDir, '.outbound', 'prospects.db');
const globalDbPath = () => join(process.env.AO_GLOBAL_ROOT, 'suppression.db');

const query = (path, sql, ...params) => {
  const db = new Database(path, { readonly: true });
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
};
const exec = (path, sql) => {
  const db = new Database(path);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
};

const ROW_COLUMNS = 'entry_id, identifier_value, identifier_type, reason, source';
const listRows = (listDir) => query(listDbPath(listDir), `SELECT ${ROW_COLUMNS} FROM suppression ORDER BY identifier_value, entry_id`);
const globalRows = () => query(globalDbPath(), `SELECT ${ROW_COLUMNS} FROM suppression ORDER BY identifier_value, entry_id`);
const outbox = (listDir) => {
  const exists = query(listDbPath(listDir), "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'suppression_global_removals'");
  return exists.length ? query(listDbPath(listDir), 'SELECT entry_id FROM suppression_global_removals').map((row) => row.entry_id) : [];
};
const auditRows = (listDir, action) => query(listDbPath(listDir), 'SELECT reason, payload_json FROM compliance_log WHERE action = ?', action)
  .map((row) => ({ reason: row.reason, payload: JSON.parse(row.payload_json) }));

/** What every other list sees: the global registry. */
const suppressedGlobally = (value, valueType = 'email') => {
  const db = openGlobalSuppressionDb({ readonly: true });
  try {
    return hasSuppression({ db, value, valueType });
  } finally {
    db.close();
  }
};

/** An engine-written suppression (bounce, opt-out, ...): list row plus its global mirror. */
const engineSuppress = (listDir, { value, reason = 'reply_opt_out', source = 'reply_classifier' }) => {
  const entry = { id: randomUUID(), value, value_type: 'email', scope: 'global', reason, source, created_at: new Date().toISOString() };
  const db = openListDb({ listDir, readonly: false });
  const globalDb = openGlobalSuppressionDb({ readonly: false });
  try {
    addSuppression({ db, entry });
    addSuppression({ db: globalDb, entry });
  } finally {
    db.close();
    globalDb.close();
  }
  return entry.id;
};

/** Another list's global row for the same identifier: no row in this list. */
const otherListSuppress = (value) => {
  const entry = { id: `other-list-${randomUUID()}`, value, value_type: 'email', scope: 'global', reason: 'manual_suppress', source: 'operator', created_at: new Date().toISOString() };
  const globalDb = openGlobalSuppressionDb({ readonly: false });
  try {
    addSuppression({ db: globalDb, entry });
  } finally {
    globalDb.close();
  }
  return entry.id;
};

const snapshot = (listDir) => ({
  list: listRows(listDir),
  global: globalRows(),
  audit: query(listDbPath(listDir), 'SELECT action, reason, payload_json FROM compliance_log ORDER BY id'),
  outbox: outbox(listDir),
});

const assertRetryable = (fn, message) => assert.throws(fn, (error) => {
  assert.equal(error.code, 'INTERNAL_ERROR');
  assert.equal(error.retryable, true);
  assert.match(error.message, message);
  return true;
});

const FAIL_DELETE = (name) => `CREATE TRIGGER ${name} BEFORE DELETE ON suppression BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END`;

// ---------------------------------------------------------------------------
// Selection, protection, audit
// ---------------------------------------------------------------------------

const noSelector = [
  ['no arguments', {}],
  ['only --type', { valueType: 'email' }],
  ['blank --value and --where-reason', { value: '  ', whereReason: ' ' }],
];

for (const [label, args] of noSelector) {
  test(`unsuppress refuses without a selector (${label}) and changes nothing`, () => {
    withGlobalRoot(() => {
      const listDir = newList();
      suppressCommand({ list: listDir, value: 'keep@example.test' });
      const before = snapshot(listDir);

      assert.throws(() => unsuppressCommand({ list: listDir, ...args }), (error) => error.code === 'INVALID_ARGUMENT');

      assert.deepEqual(snapshot(listDir), before);
    });
  });
}

test('--dry-run reports what would be removed and what is protected, and writes nothing', () => {
  withGlobalRoot(() => {
    const listDir = newList();
    suppressCommand({ list: listDir, value: 'barry@example.test' });
    engineSuppress(listDir, { value: 'barry@example.test' });
    const before = snapshot(listDir);
    const cookie = query(listDbPath(listDir), 'PRAGMA schema_version')[0].schema_version;

    const result = unsuppressCommand({ list: listDir, value: 'barry@example.test', dryRun: true });

    assert.equal(result.status, 'dry_run');
    assert.equal(result.would_remove, 1);
    assert.equal(result.protected, 1);
    assert.deepEqual(snapshot(listDir), before);
    assert.equal(query(listDbPath(listDir), 'PRAGMA schema_version')[0].schema_version, cookie);
  });
});

test('unsuppress removes only operator rows and their own mirrors; engine rows and other lists\' rows keep the address suppressed', () => {
  withGlobalRoot(() => {
    const listDir = newList();
    const operator = suppressCommand({ list: listDir, value: 'barry@example.test', reason: 'competitor' });
    const engineId = engineSuppress(listDir, { value: 'barry@example.test' });
    const otherListId = otherListSuppress('barry@example.test');

    const result = unsuppressCommand({ list: listDir, value: 'BARRY@Example.test' });

    assert.equal(result.status, 'unsuppressed');
    assert.equal(result.removed, 1);
    assert.equal(result.global_removed, 1);
    assert.equal(result.protected, 1, 'the opt-out row is protected without --all-sources');
    assert.equal(result.rows[0].entry_id, operator.id);
    assert.equal(result.rows[0].still_suppressed, true);
    assert.deepEqual(listRows(listDir).map((row) => row.entry_id), [engineId]);
    assert.deepEqual(globalRows().map((row) => row.entry_id).sort(), [engineId, otherListId].sort());
    const [audit] = auditRows(listDir, 'unsuppress');
    assert.equal(audit.reason, 'manual_unsuppress');
    assert.equal(audit.payload.entry_id, operator.id);
    assert.equal(audit.payload.suppressed_reason, 'competitor');
    assert.equal(audit.payload.suppressed_source, 'operator');
    assert.equal(audit.payload.suppressed_at, operator.created_at);

    const all = unsuppressCommand({ list: listDir, value: 'barry@example.test', allSources: true });

    assert.equal(all.removed, 1);
    assert.deepEqual(listRows(listDir), []);
    assert.deepEqual(globalRows().map((row) => row.entry_id), [otherListId], 'another list\'s global row is never removed');
    assert.equal(suppressedGlobally('barry@example.test'), true);
    assert.equal(auditRows(listDir, 'unsuppress').length, 2, 'one audit row per removal');
  });
});

test('--where-reason is a glob in which `_` is literal, --type narrows, and a re-run is a noop', () => {
  withGlobalRoot(() => {
    const listDir = newList();
    suppressCommand({ list: listDir, value: 'u1@example.test', reason: 'manual_suppress' });
    suppressCommand({ list: listDir, value: 'u2@example.test', reason: 'manualXsuppress' });
    suppressCommand({ list: listDir, value: 'u3@example.test', reason: 'bulk_cleanup_1' });
    suppressCommand({ list: listDir, value: 'example.org', valueType: 'domain', reason: 'bulk_cleanup_2' });

    const steps = [
      [{ whereReason: 'manual_suppress' }, 'unsuppressed', ['u1@example.test']],
      [{ whereReason: 'bulk_cleanup*', valueType: 'email' }, 'unsuppressed', ['u3@example.test']],
      [{ whereReason: 'bulk_cleanup*', valueType: 'email' }, 'noop', []],
      [{ whereReason: 'bulk_cleanup_?' }, 'unsuppressed', ['example.org']],
    ];
    for (const [selector, status, removed] of steps) {
      const result = unsuppressCommand({ list: listDir, ...selector });
      assert.equal(result.status, status, JSON.stringify(selector));
      assert.deepEqual(result.rows.map((row) => row.value), removed, JSON.stringify(selector));
    }
    assert.deepEqual(listRows(listDir).map((row) => row.identifier_value), ['u2@example.test']);
    assert.deepEqual(globalRows().map((row) => row.identifier_value), ['u2@example.test']);
  });
});

// ---------------------------------------------------------------------------
// Failure points: the address stays suppressed everywhere
// ---------------------------------------------------------------------------

test('a failing list delete removes nothing from either registry and queues nothing; a re-run finishes', () => {
  withGlobalRoot(() => {
    const listDir = newList();
    const { id } = suppressCommand({ list: listDir, value: 'j@example.test' });
    exec(listDbPath(listDir), FAIL_DELETE('fail_list_delete'));
    const before = { list: listRows(listDir), global: globalRows() };

    assertRetryable(() => unsuppressCommand({ list: listDir, value: 'j@example.test' }), /nothing was removed from either registry/);

    assert.deepEqual({ list: listRows(listDir), global: globalRows() }, before);
    assert.deepEqual(outbox(listDir), []);
    assert.equal(suppressedGlobally('j@example.test'), true);
    assert.deepEqual(auditRows(listDir, 'unsuppress'), []);

    exec(listDbPath(listDir), 'DROP TRIGGER fail_list_delete');
    const retry = unsuppressCommand({ list: listDir, value: 'j@example.test' });
    assert.equal(retry.removed, 1);
    assert.equal(retry.global_removed, 1);
    assert.equal(retry.rows[0].entry_id, id);
    assert.deepEqual(globalRows(), []);
  });
});

test('a failing global delete keeps the global row and a durable outbox entry; later runs drain it by entry_id only', () => {
  withGlobalRoot(() => {
    const listDir = newList();
    const { id } = suppressCommand({ list: listDir, value: 'k@example.test' });
    const otherListId = otherListSuppress('k@example.test');
    exec(globalDbPath(), FAIL_DELETE('fail_global_delete'));

    assertRetryable(() => unsuppressCommand({ list: listDir, value: 'k@example.test' }), /still suppressed in every list/);

    assert.deepEqual(listRows(listDir), []);
    assert.ok(globalRows().some((row) => row.entry_id === id), 'the mirror is still in place');
    assert.deepEqual(outbox(listDir), [id]);
    assert.equal(suppressedGlobally('k@example.test'), true);
    const preview = unsuppressCommand({ list: listDir, value: 'nobody@example.test', dryRun: true });
    assert.equal(preview.pending_global_removals, 1);

    // Still failing: same error, nothing lost.
    assertRetryable(() => unsuppressCommand({ list: listDir, value: 'nobody@example.test' }), /still suppressed in every list/);
    assert.deepEqual(outbox(listDir), [id]);

    // A suppress in between runs the mirror reconcile. The removed list row is
    // gone, so its mirror is not re-created: there is still exactly one.
    suppressCommand({ list: listDir, value: 'unrelated@example.test' });
    assert.equal(globalRows().filter((row) => row.entry_id === id).length, 1);

    exec(globalDbPath(), 'DROP TRIGGER fail_global_delete');
    const drain = unsuppressCommand({ list: listDir, value: 'nobody@example.test' });

    assert.equal(drain.status, 'completed_pending');
    assert.equal(drain.pending_completed, 1);
    assert.deepEqual(outbox(listDir), []);
    assert.deepEqual(globalRows().filter((row) => row.identifier_value === 'k@example.test').map((row) => row.entry_id), [otherListId]);
    assert.deepEqual(auditRows(listDir, 'unsuppress_global_mirror_removed').map((row) => [row.reason, row.payload.entry_id]), [['removed', id]]);
  });
});

test('draining a queued removal never deletes the new global row of an address re-suppressed in the meantime', () => {
  withGlobalRoot(() => {
    const listDir = newList();
    const first = suppressCommand({ list: listDir, value: 'again@example.test' });
    exec(globalDbPath(), FAIL_DELETE('fail_global_delete'));
    assert.throws(() => unsuppressCommand({ list: listDir, value: 'again@example.test' }));
    exec(globalDbPath(), 'DROP TRIGGER fail_global_delete');

    const second = suppressCommand({ list: listDir, value: 'again@example.test', reason: 'dnc_request' });
    assert.notEqual(second.id, first.id);

    unsuppressCommand({ list: listDir, value: 'nobody@example.test' });

    assert.deepEqual(outbox(listDir), []);
    assert.deepEqual(listRows(listDir).map((row) => row.entry_id), [second.id]);
    assert.deepEqual(globalRows().map((row) => row.entry_id), [second.id]);
    assert.equal(suppressedGlobally('again@example.test'), true);
  });
});

test('an outbox entry whose global row is already gone drains as already_absent', () => {
  withGlobalRoot(() => {
    const listDir = newList();
    const { id } = suppressCommand({ list: listDir, value: 'gone@example.test' });
    exec(globalDbPath(), FAIL_DELETE('fail_global_delete'));
    assert.throws(() => unsuppressCommand({ list: listDir, value: 'gone@example.test' }));
    exec(globalDbPath(), 'DROP TRIGGER fail_global_delete');
    // The global delete succeeds but clearing the outbox fails.
    exec(listDbPath(listDir), "CREATE TRIGGER fail_outbox_clear BEFORE DELETE ON suppression_global_removals BEGIN SELECT RAISE(ABORT, 'injected'); END");
    assert.throws(() => unsuppressCommand({ list: listDir, value: 'nobody@example.test' }));
    assert.deepEqual(globalRows(), []);
    assert.deepEqual(outbox(listDir), [id]);

    exec(listDbPath(listDir), 'DROP TRIGGER fail_outbox_clear');
    const drain = unsuppressCommand({ list: listDir, value: 'nobody@example.test' });

    assert.equal(drain.status, 'completed_pending');
    assert.deepEqual(outbox(listDir), []);
    assert.deepEqual(auditRows(listDir, 'unsuppress_global_mirror_removed').map((row) => row.reason), ['already_absent']);
  });
});
