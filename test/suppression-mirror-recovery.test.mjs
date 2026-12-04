/**
 * The list and global suppression registries are separate SQLite files. The
 * list row is the source of truth and its global mirror is the global row with
 * the SAME entry_id. When the global write fails after the list commit, a
 * re-run (or any later `suppress`) repairs the mirror. It never writes a second
 * suppression with a new id.
 *
 * Failures are injected with a trigger on the real global registry file, the
 * boundary that fails in production. No AO module is mocked.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { suppressCommand } from '../dist/commands/index.js';
import { openGlobalSuppressionDb, openListDb } from '../dist/orchestrator/runtime/db.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const withGlobalRoot = (fn) => {
  const previous = process.env.AO_GLOBAL_ROOT;
  const globalRoot = mkdtempSync(join(tmpdir(), 'ao-mirror-global-'));
  process.env.AO_GLOBAL_ROOT = globalRoot;
  try {
    return fn(globalRoot);
  } finally {
    if (previous === undefined) delete process.env.AO_GLOBAL_ROOT;
    else process.env.AO_GLOBAL_ROOT = previous;
  }
};

const newList = () => {
  const listDir = mkdtempSync(join(tmpdir(), 'ao-mirror-list-'));
  openListDb({ listDir, readonly: false }).close();
  return listDir;
};

const jsonl = (rows) => {
  const file = join(mkdtempSync(join(tmpdir(), 'ao-mirror-file-')), 'rows.jsonl');
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
};

const query = (path, sql, ...params) => {
  const db = new Database(path, { readonly: true });
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
};
const listDbPath = (listDir) => join(listDir, '.outbound', 'prospects.db');
const listRows = (listDir) => query(listDbPath(listDir), 'SELECT entry_id, identifier_value, reason FROM suppression ORDER BY identifier_value');
const globalRows = (globalRoot) => query(join(globalRoot, 'suppression.db'), 'SELECT entry_id, identifier_value, reason FROM suppression ORDER BY identifier_value');
const audits = (listDir, action) => query(listDbPath(listDir), 'SELECT * FROM compliance_log WHERE action = ?', action);

const armGlobalInsertFailure = () => {
  openGlobalSuppressionDb({ readonly: false }).close();
  const db = new Database(join(process.env.AO_GLOBAL_ROOT, 'suppression.db'));
  db.exec("CREATE TRIGGER fail_global_insert BEFORE INSERT ON suppression BEGIN SELECT RAISE(ABORT, 'injected global failure'); END");
  db.close();
};
const disarmGlobalInsertFailure = () => {
  const db = new Database(join(process.env.AO_GLOBAL_ROOT, 'suppression.db'));
  db.exec('DROP TRIGGER fail_global_insert');
  db.close();
};

const assertRetryableMirrorFailure = (fn, expectedFields) => {
  assert.throws(fn, (error) => {
    assert.equal(error.code, 'INTERNAL_ERROR');
    assert.equal(error.retryable, true);
    assert.match(error.hint, /Re-run/);
    for (const [key, value] of Object.entries(expectedFields)) assert.equal(error.fields[key], value, key);
    return true;
  });
};

/** Every list row has exactly one global row with its entry_id, and vice versa. */
const assertMirrorsOneToOne = (listDir, globalRoot) => {
  const list = listRows(listDir);
  const global = globalRows(globalRoot);
  assert.deepEqual(global.map((row) => row.entry_id).sort(), list.map((row) => row.entry_id).sort());
};

test('single suppress: a failed global write is repaired by re-running it, with one row per registry under one id', () => {
  withGlobalRoot((globalRoot) => {
    const listDir = newList();
    armGlobalInsertFailure();

    assertRetryableMirrorFailure(
      () => suppressCommand({ list: listDir, value: 'Retry@Example.test', reason: 'dnc_request' }),
      { list_written: true },
    );
    const [stored] = listRows(listDir);
    assert.equal(stored.identifier_value, 'retry@example.test', 'the list row is committed and suppresses this list');
    assert.deepEqual(globalRows(globalRoot), []);

    disarmGlobalInsertFailure();
    const retry = suppressCommand({ list: listDir, value: 'Retry@Example.test', reason: 'dnc_request' });

    assert.equal(retry.status, 'suppressed');
    assert.equal(retry.already_suppressed, true);
    assert.equal(retry.id, stored.entry_id);
    assert.deepEqual(listRows(listDir), [stored]);
    assert.deepEqual(globalRows(globalRoot), [stored], 'the mirror carries the list row\'s entry_id');
    assert.equal(audits(listDir, 'suppress').length, 1, 'no second suppress audit row');

    const again = suppressCommand({ list: listDir, value: 'retry@example.test', reason: 'dnc_request' });
    assert.equal(again.id, stored.entry_id);
    assert.equal(again.mirrors_repaired, undefined);
    assert.equal(globalRows(globalRoot).length, 1);
  });
});

test('single suppress of an identifier already suppressed for another reason reuses the stored row', () => {
  withGlobalRoot((globalRoot) => {
    const listDir = newList();
    const first = suppressCommand({ list: listDir, value: 'x@example.test', reason: 'dnc_request' });

    const second = suppressCommand({ list: listDir, value: 'x@example.test', reason: 'competitor' });

    assert.equal(second.already_suppressed, true);
    assert.equal(second.id, first.id);
    assert.equal(second.reason, 'dnc_request', 'the stored row is echoed, not the new reason');
    assert.equal(listRows(listDir).length, 1);
    assert.equal(globalRows(globalRoot).length, 1);
  });
});

test('bulk suppress: a failed global write is repaired by re-running the file, reusing the list entry ids', () => {
  withGlobalRoot((globalRoot) => {
    const listDir = newList();
    const file = jsonl([{ value: 'a@example.test' }, { value: 'b@example.test' }, { type: 'domain', value: 'c.example' }]);
    armGlobalInsertFailure();

    assertRetryableMirrorFailure(() => suppressCommand({ list: listDir, value: '', file }), { list_written: 3 });
    const listIds = Object.fromEntries(listRows(listDir).map((row) => [row.identifier_value, row.entry_id]));
    assert.equal(Object.keys(listIds).length, 3);
    assert.deepEqual(globalRows(globalRoot), []);

    disarmGlobalInsertFailure();
    const retry = suppressCommand({ list: listDir, value: '', file });

    assert.equal(retry.status, 'applied');
    assert.equal(retry.already_suppressed, 3);
    assert.equal(retry.global_written, 3);
    assert.deepEqual(retry.results.map((row) => row.entry_id), [listIds['a@example.test'], listIds['b@example.test'], listIds['c.example']]);
    assertMirrorsOneToOne(listDir, globalRoot);
  });
});

test('any later suppress repairs other missing mirrors, auditing one suppress_mirror_repaired row per repair', () => {
  withGlobalRoot((globalRoot) => {
    const listDir = newList();
    armGlobalInsertFailure();
    assert.throws(() => suppressCommand({ list: listDir, value: 'orphan1@example.test' }));
    assert.throws(() => suppressCommand({ list: listDir, value: 'orphan2@example.test' }));
    disarmGlobalInsertFailure();

    const unrelated = suppressCommand({ list: listDir, value: 'unrelated@example.test' });

    assert.equal(unrelated.mirrors_repaired, 2);
    assertMirrorsOneToOne(listDir, globalRoot);
    const repairs = audits(listDir, 'suppress_mirror_repaired');
    const orphanIds = listRows(listDir).filter((row) => row.identifier_value.startsWith('orphan')).map((row) => row.entry_id).sort();
    assert.deepEqual(repairs.map((row) => JSON.parse(row.payload_json).entry_id).sort(), orphanIds);

    const next = suppressCommand({ list: listDir, value: 'another@example.test' });
    assert.equal(next.mirrors_repaired, undefined, 'nothing left to repair');
    assert.equal(audits(listDir, 'suppress_mirror_repaired').length, 2);
  });
});
