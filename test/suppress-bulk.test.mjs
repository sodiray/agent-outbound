/**
 * `suppress <list> --file rows.jsonl`: one row per identifier, same semantics as
 * the single-row command (list row + global mirror with the same entry_id,
 * `suppress` compliance audit, queued-draft revocation, lowercase values,
 * defaults email / manual_suppress).
 *
 * Pinned: parity with N single-row calls; one invalid row rejects the batch
 * with no writes to either registry; a re-run writes nothing; a duplicate in
 * one file is written once.
 *
 * Not pinned: `--file` combined with `--value` is refused by the generic
 * unknown-flag check (cli-unknown-flags.test.mjs covers the mechanism).
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { suppressCommand } from '../dist/commands/index.js';
import { insertDraft, openListDb, upsertRecord } from '../dist/orchestrator/runtime/db.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const withGlobalRoot = (fn) => {
  const previous = process.env.AO_GLOBAL_ROOT;
  const globalRoot = mkdtempSync(join(tmpdir(), 'ao-suppress-bulk-global-'));
  process.env.AO_GLOBAL_ROOT = globalRoot;
  try {
    return fn(globalRoot);
  } finally {
    if (previous === undefined) delete process.env.AO_GLOBAL_ROOT;
    else process.env.AO_GLOBAL_ROOT = previous;
  }
};

const newList = () => {
  const listDir = mkdtempSync(join(tmpdir(), 'ao-suppress-bulk-'));
  openListDb({ listDir, readonly: false }).close();
  return listDir;
};

const jsonl = (lines) => {
  const file = join(mkdtempSync(join(tmpdir(), 'ao-suppress-file-')), 'rows.jsonl');
  writeFileSync(file, `${lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n')}\n`);
  return file;
};

const readList = (listDir, sql, ...params) => {
  const db = new Database(join(listDir, '.outbound', 'prospects.db'), { readonly: true });
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
};

const readGlobal = (globalRoot) => {
  const path = join(globalRoot, 'suppression.db');
  if (!existsSync(path)) return [];
  const db = new Database(path, { readonly: true });
  try {
    return db.prepare('SELECT * FROM suppression ORDER BY identifier_value, identifier_type').all();
  } finally {
    db.close();
  }
};

const listRows = (listDir) => readList(listDir, 'SELECT * FROM suppression ORDER BY identifier_value, identifier_type');
const suppressAudits = (listDir) => readList(listDir, "SELECT * FROM compliance_log WHERE action = 'suppress' ORDER BY reason");

// What a suppression row means, without its random id and clock.
const meaning = (row) => ({
  identifier_value: row.identifier_value,
  identifier_type: row.identifier_type,
  value: row.value,
  value_type: row.value_type,
  scope: row.scope,
  reason: row.reason,
  source: row.source,
  row_id: row.row_id,
});

const ROWS = [
  { value: 'Owner@Acme.Example' },
  { type: 'DOMAIN', value: 'Spam.Example', reason: 'competitor' },
  { type: 'email', value: 'b@other.test', reason: 'dnc_request' },
];

test('a bulk file ends in the same registries and audit as one single-row suppress per row', () => {
  const single = withGlobalRoot((globalRoot) => {
    const listDir = newList();
    for (const row of ROWS) {
      suppressCommand({ list: listDir, value: row.value, ...(row.type ? { valueType: row.type } : {}), ...(row.reason ? { reason: row.reason } : {}) });
    }
    return { list: listRows(listDir), global: readGlobal(globalRoot), audits: suppressAudits(listDir) };
  });

  const bulk = withGlobalRoot((globalRoot) => {
    const listDir = newList();
    const result = suppressCommand({ list: listDir, value: '', file: jsonl(ROWS) });
    assert.equal(result.status, 'applied');
    assert.equal(result.suppressed, 3);
    return { list: listRows(listDir), global: readGlobal(globalRoot), audits: suppressAudits(listDir) };
  });

  assert.deepEqual(bulk.list.map(meaning), single.list.map(meaning));
  assert.deepEqual(bulk.global.map(meaning), single.global.map(meaning));
  assert.deepEqual(bulk.audits.map((row) => row.reason), single.audits.map((row) => row.reason));
  // Normalization and defaults, stated once so the parity above is not vacuous.
  assert.deepEqual(bulk.list.map((row) => [row.identifier_type, row.identifier_value, row.reason, row.source]), [
    ['email', 'b@other.test', 'dnc_request', 'operator'],
    ['email', 'owner@acme.example', 'manual_suppress', 'operator'],
    ['domain', 'spam.example', 'competitor', 'operator'],
  ]);
  // Each global row is the mirror of a list row: same entry_id.
  assert.deepEqual(bulk.global.map((row) => row.entry_id).sort(), bulk.list.map((row) => row.entry_id).sort());
});

test('a bulk file revokes queued drafts to the suppressed recipient and leaves others alone', () => {
  withGlobalRoot(() => {
    const listDir = newList();
    const db = openListDb({ listDir, readonly: false });
    try {
      upsertRecord({ db, row: { _row_id: 'rec_owner', business_name: 'Acme' } });
      upsertRecord({ db, row: { _row_id: 'rec_other', business_name: 'Other' } });
      // contact_email is a projection of the primary contact; set it directly.
      const setEmail = db.prepare('UPDATE records SET contact_email = ? WHERE _row_id = ?');
      setEmail.run('owner@acme.example', 'rec_owner');
      setEmail.run('keep@other.test', 'rec_other');
      insertDraft({ db, draft: { draft_id: 'draft_owner', row_id: 'rec_owner', channel: 'email', status: 'ready' } });
      insertDraft({ db, draft: { draft_id: 'draft_other', row_id: 'rec_other', channel: 'email', status: 'ready' } });
    } finally {
      db.close();
    }

    const result = suppressCommand({ list: listDir, value: '', file: jsonl([{ value: 'OWNER@acme.example' }]) });

    assert.equal(result.drafts_revoked, 1);
    const drafts = Object.fromEntries(readList(listDir, 'SELECT draft_id, status, reason FROM drafts').map((row) => [row.draft_id, row]));
    assert.equal(drafts.draft_owner.status, 'revoked');
    assert.equal(drafts.draft_owner.reason, 'global_email_suppression:manual_suppress');
    assert.equal(drafts.draft_other.status, 'ready');
  });
});

test('re-running a bulk file writes nothing, and a duplicate within one file is written once', () => {
  withGlobalRoot((globalRoot) => {
    const listDir = newList();
    const file = jsonl([...ROWS, { value: 'owner@ACME.example' }]);

    const first = suppressCommand({ list: listDir, value: '', file });
    assert.equal(first.suppressed, 3);
    assert.equal(first.already_suppressed, 1, 'the in-file duplicate reuses the row written above it');
    const state = { list: listRows(listDir), global: readGlobal(globalRoot), audits: suppressAudits(listDir) };
    assert.equal(state.list.length, 3);
    assert.equal(state.global.length, 3);

    const second = suppressCommand({ list: listDir, value: '', file });

    assert.equal(second.status, 'applied');
    assert.equal(second.suppressed, 0);
    assert.equal(second.already_suppressed, 4);
    assert.equal(second.global_written, 0);
    assert.equal(second.mirrors_repaired, 0);
    assert.deepEqual({ list: listRows(listDir), global: readGlobal(globalRoot), audits: suppressAudits(listDir) }, state);
  });
});

test('one invalid row rejects the whole file: every bad line reported, valid rows marked valid, nothing written anywhere', () => {
  withGlobalRoot((globalRoot) => {
    const listDir = newList();
    const file = jsonl([
      { value: 'good@example.test' },
      { type: 'email', reason: 'missing value' },
      'not json',
      '["an", "array"]',
      { value: { nested: true } },
    ]);

    const result = suppressCommand({ list: listDir, value: '', file });

    assert.equal(result.status, 'rejected');
    assert.equal(result.invalid, 4);
    assert.deepEqual(result.results.map((row) => [row.line, row.status]), [
      [1, 'valid'], [2, 'invalid'], [3, 'invalid'], [4, 'invalid'], [5, 'invalid'],
    ]);
    assert.deepEqual(listRows(listDir), []);
    assert.deepEqual(readList(listDir, "SELECT * FROM compliance_log WHERE action = 'suppress'"), []);
    assert.equal(existsSync(join(globalRoot, 'suppression.db')), false, 'the global registry is not even opened');
  });
});
