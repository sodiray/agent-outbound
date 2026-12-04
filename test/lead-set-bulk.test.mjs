/**
 * `lead set <list> --file rows.jsonl`: rows {ref, field, value, reason[, by]},
 * each with the single-row command's semantics: an active field override,
 * stamped onto the record, that pipeline reruns re-assert.
 *
 * The file is desired state:
 * - one invalid row rejects the batch and nothing is written;
 * - the last row for a record field wins, and earlier rows are not written;
 * - a re-run writes nothing.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { leadSetCommand } from '../dist/commands/index.js';
import { openListDb, upsertRecord } from '../dist/orchestrator/runtime/db.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const RECORDS = [
  { _row_id: 'rec_acme', business_name: 'Acme Plumbing' },
  { _row_id: 'rec_bolt', business_name: 'Bolt Electric' },
];

const newList = () => {
  const listDir = mkdtempSync(join(tmpdir(), 'ao-lead-set-bulk-'));
  const db = openListDb({ listDir, readonly: false });
  try {
    for (const row of RECORDS) upsertRecord({ db, row });
  } finally {
    db.close();
  }
  return listDir;
};

const jsonl = (lines) => {
  const file = join(mkdtempSync(join(tmpdir(), 'ao-lead-set-file-')), 'rows.jsonl');
  writeFileSync(file, `${lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n')}\n`);
  return file;
};

const query = (listDir, sql) => {
  const db = new Database(join(listDir, '.outbound', 'prospects.db'), { readonly: true });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
};

const activeOverrides = (listDir) => query(listDir, `
  SELECT record_id, field, value, reason, created_by FROM field_overrides
  WHERE cleared_at = '' ORDER BY record_id, field
`);
const overrideHistory = (listDir) => query(listDir, 'SELECT id FROM field_overrides ORDER BY id');
const recordValues = (listDir) => query(listDir, 'SELECT _row_id, website, phone FROM records ORDER BY _row_id');

const ROWS = [
  { ref: 'rec_acme', field: 'website', value: 'https://first.example', reason: 'typo' },
  { ref: 'bolt electric', field: 'phone', value: '+15550100', reason: 'called', by: 'sam' },
  { ref: 'rec_acme', field: 'website', value: 'https://acme.example', reason: 'verified' },
];

test('a bulk file sets the same active overrides and record values as single-row calls; the last row for a field wins', () => {
  const single = newList();
  for (const row of ROWS) {
    leadSetCommand({ list: single, ref: row.ref, field: row.field, value: row.value, reason: row.reason, createdBy: row.by || 'ops' });
  }
  const bulk = newList();

  const result = leadSetCommand({ list: bulk, ref: '', field: '', value: '', createdBy: 'ops', file: jsonl(ROWS) });

  assert.equal(result.status, 'applied');
  assert.deepEqual(result.results.map((row) => row.status), ['superseded_in_batch', 'field_set', 'field_set']);
  assert.deepEqual(activeOverrides(bulk), activeOverrides(single));
  assert.deepEqual(recordValues(bulk), recordValues(single));
  assert.deepEqual(recordValues(bulk), [
    { _row_id: 'rec_acme', website: 'https://acme.example', phone: '' },
    { _row_id: 'rec_bolt', website: '', phone: '+15550100' },
  ]);
  assert.equal(overrideHistory(bulk).length, 2, 'the superseded row leaves no history row');
});

test('re-running a lead set file writes nothing; a changed reason is a new override', () => {
  const listDir = newList();
  const file = jsonl(ROWS);
  leadSetCommand({ list: listDir, ref: '', field: '', value: '', createdBy: 'ops', file });
  const history = overrideHistory(listDir);

  const rerun = leadSetCommand({ list: listDir, ref: '', field: '', value: '', createdBy: 'ops', file });

  assert.equal(rerun.field_set, 0);
  assert.equal(rerun.unchanged, 2);
  assert.equal(rerun.superseded_in_batch, 1);
  assert.deepEqual(overrideHistory(listDir), history);

  const changed = leadSetCommand({
    list: listDir, ref: '', field: '', value: '', createdBy: 'ops',
    file: jsonl([{ ...ROWS[2], reason: 'reverified' }]),
  });
  assert.equal(changed.field_set, 1);
  assert.equal(activeOverrides(listDir).find((row) => row.field === 'website').reason, 'reverified');
});

test('one invalid row rejects the whole lead set file and nothing is written', () => {
  const listDir = newList();
  const before = { overrides: overrideHistory(listDir), records: recordValues(listDir) };
  const file = jsonl([
    { ref: 'rec_acme', field: 'website', value: 'https://acme.example', reason: 'ok' },
    { ref: 'no such business', field: 'website', value: 'x', reason: '' },
    { ref: 'rec_bolt', field: 'suppressed', value: '0', reason: '' },
    { ref: 'rec_bolt', field: 'not_a_column', value: 'x', reason: '' },
    { ref: 'rec_bolt', field: 'phone', reason: 'no value' },
    '{not json',
  ]);

  const result = leadSetCommand({ list: listDir, ref: '', field: '', value: '', createdBy: 'ops', file });

  assert.equal(result.status, 'rejected');
  assert.equal(result.invalid, 5);
  assert.deepEqual(result.results.map((row) => [row.line, row.status]), [
    [1, 'valid'], [2, 'invalid'], [3, 'invalid'], [4, 'invalid'], [5, 'invalid'], [6, 'invalid'],
  ]);
  assert.deepEqual({ overrides: overrideHistory(listDir), records: recordValues(listDir) }, before);
});
