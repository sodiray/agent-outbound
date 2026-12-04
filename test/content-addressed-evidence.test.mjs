import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  buildEnrichEvidencePatch,
  contentHashFromBody,
} from '../dist/orchestrator/policy/evidence.js';
import {
  ensureRecordColumns,
  migrateContentAddressedEvidence,
  openListDb,
  resolveRawContentBody,
  storeRawContent,
} from '../dist/orchestrator/runtime/db.js';

const insertRecord = ({ db, id }) => {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO records (
      _row_id, business_name, sequence_name, sequence_status,
      _created_at, _updated_at, created_at, updated_at
    ) VALUES (?, 'Acme', 'default', 'idle', ?, ?, ?, ?)
  `).run(id, now, now, now, now);
};

test('content-addressed evidence stores repeated bodies once and keeps snapshots compact', () => {
  const listDir = mkdtempSync(join(tmpdir(), 'ao-content-addressed-'));
  const db = openListDb({ listDir });
  const body = 'Acme has after-hours dispatch. '.repeat(120);
  try {
    const makePatch = () => buildEnrichEvidencePatch({
      record: { _row_id: 'acct_raw', website: 'https://acme.example' },
      step_id: 'site_scrape',
      step_config: { output_map: { site_text: 'markdown' } },
      outputs: { site_text: body },
      provider: 'firecrawl',
      storeRawContent: (content) => storeRawContent({ db, content }),
    });
    const first = makePatch();
    const second = makePatch();
    const hash = contentHashFromBody(body);
    const count = db.prepare('SELECT COUNT(*) AS count FROM raw_content WHERE content_hash = ?').get(hash);
    assert.equal(Number(count.count), 1);
    assert.equal(resolveRawContentBody({ db, contentHash: hash }), body);

    for (const patch of [first, second]) {
      const snapshot = JSON.parse(String(patch.observations_json)).snapshots.at(-1);
      assert.equal(snapshot.content_hash, hash);
      assert.equal(Object.hasOwn(snapshot, 'body'), false);
      assert.ok(snapshot.excerpt.length < body.length);
      assert.ok(snapshot.excerpt.length <= 2001);
      assert.equal(patch.source_snapshots_json, '');
      assert.equal(patch.retrieval_snapshots_json, '');
      assert.equal(patch.last_retrieval_snapshot_json, '');
    }
  } finally {
    db.close();
  }
});

test('openListDb migrates legacy four-column snapshots into raw_content', () => {
  const listDir = mkdtempSync(join(tmpdir(), 'ao-content-migration-'));
  const body = 'Legacy full retrieval body. '.repeat(150);
  const hash = contentHashFromBody(body);
  const legacySnapshot = {
    source_id: 'ret_legacy',
    provider: 'firecrawl',
    retrieved_at: '2026-08-01T00:00:00.000Z',
    raw_ref: 'https://acme.example',
    content_hash: hash,
    body,
    excerpt: body,
    kind: 'retrieval',
  };
  const initial = openListDb({ listDir });
  try {
    ensureRecordColumns({
      db: initial,
      columns: [
        'source_snapshots_json',
        'retrieval_snapshots_json',
        'last_retrieval_snapshot_json',
      ],
    });
    insertRecord({ db: initial, id: 'acct_legacy' });
    initial.prepare(`
      UPDATE records SET
        observations_json = ?,
        source_snapshots_json = ?,
        retrieval_snapshots_json = ?,
        last_retrieval_snapshot_json = ?
      WHERE _row_id = ?
    `).run(
      JSON.stringify({ observations: [], snapshots: [legacySnapshot] }),
      JSON.stringify([legacySnapshot]),
      JSON.stringify([legacySnapshot]),
      JSON.stringify(legacySnapshot),
      'acct_legacy',
    );
  } finally {
    initial.close();
  }

  const migrated = openListDb({ listDir });
  try {
    const row = migrated.prepare(`
      SELECT observations_json, source_snapshots_json, retrieval_snapshots_json, last_retrieval_snapshot_json
      FROM records WHERE _row_id = ?
    `).get('acct_legacy');
    const snapshots = JSON.parse(row.observations_json).snapshots;
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].content_hash, hash);
    assert.equal(Object.hasOwn(snapshots[0], 'body'), false);
    assert.ok(snapshots[0].excerpt.length <= 2001);
    assert.equal(row.source_snapshots_json, '');
    assert.equal(row.retrieval_snapshots_json, '');
    assert.equal(row.last_retrieval_snapshot_json, '');
    assert.equal(resolveRawContentBody({ db: migrated, contentHash: hash }), body);
  } finally {
    migrated.close();
  }
});

// Regression: canonical observations_json.snapshots used to count as legacy, so
// every row with any snapshot was rewritten (byte-identical) on every open.
test('migrateContentAddressedEvidence writes nothing over already-canonical snapshots', () => {
  const listDir = mkdtempSync(join(tmpdir(), 'ao-content-idempotent-'));
  const db = openListDb({ listDir });
  try {
    const patch = buildEnrichEvidencePatch({
      record: { _row_id: 'acct_canonical', website: 'https://acme.example' },
      step_id: 'site_scrape',
      step_config: { output_map: { site_text: 'markdown' } },
      outputs: { site_text: 'Canonical body. '.repeat(50) },
      provider: 'firecrawl',
      storeRawContent: (content) => storeRawContent({ db, content }),
    });
    insertRecord({ db, id: 'acct_canonical' });
    db.prepare('UPDATE records SET observations_json = ? WHERE _row_id = ?').run(patch.observations_json, 'acct_canonical');
    assert.ok(JSON.parse(String(patch.observations_json)).snapshots.length > 0);

    assert.equal(migrateContentAddressedEvidence({ db }), 0);
    assert.equal(
      db.prepare('SELECT observations_json FROM records WHERE _row_id = ?').get('acct_canonical').observations_json,
      patch.observations_json,
    );
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// The migration plans without the write lock and writes in batches through
// `applyBatch` (the schema pass passes its lease fence there). Pinned here:
// - called directly it still migrates every legacy shape and returns the count;
// - every write happens inside `applyBatch` (the planning read writes
//   nothing, so a holder that lost its lease cannot write through it), in
//   batches of at most `batchSize` rows, and canonical rows are never written;
// - each batch re-reads its rows: a write that lands after planning is merged,
//   not overwritten with the planning-time copy.
// ---------------------------------------------------------------------------

const LEGACY_COLUMNS = ['source_snapshots_json', 'retrieval_snapshots_json', 'last_retrieval_snapshot_json'];

const legacyList = (prefix) => {
  const db = openListDb({ listDir: mkdtempSync(join(tmpdir(), prefix)) });
  ensureRecordColumns({ db, columns: LEGACY_COLUMNS });
  return db;
};

const setRecord = (db, id, values) => {
  const columns = Object.keys(values);
  db.prepare(`UPDATE records SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE _row_id = ?`)
    .run(...columns.map((column) => values[column]), id);
};

const readRecord = (db, id) => db.prepare(`
  SELECT observations_json, ${LEGACY_COLUMNS.join(', ')} FROM records WHERE _row_id = ?
`).get(id);

const bodySnapshot = (id, body) => ({
  source_id: id,
  provider: 'firecrawl',
  raw_ref: `https://${id}.example`,
  body,
  excerpt: body,
});

test('migrateContentAddressedEvidence called directly migrates every legacy shape and returns the rows it rewrote', () => {
  const db = legacyList('ao-content-direct-');
  const body = 'Legacy column body. '.repeat(150);
  const observation = { field: 'phone', value: '555-0100' };
  try {
    ['acct_array', 'acct_columns', 'acct_canonical'].forEach((id) => insertRecord({ db, id }));
    // Pre-store shape: observations_json was a bare array.
    setRecord(db, 'acct_array', { observations_json: JSON.stringify([observation]) });
    // Four-copy shape: a full body and an excerpt-only snapshot in the legacy
    // columns (the same snapshot repeated across columns is stored once).
    setRecord(db, 'acct_columns', {
      source_snapshots_json: JSON.stringify([bodySnapshot('ret_body', body)]),
      retrieval_snapshots_json: JSON.stringify([
        bodySnapshot('ret_body', body),
        { source_id: 'ret_excerpt', excerpt: 'short excerpt' },
      ]),
    });
    const canonical = JSON.stringify({ observations: [observation], snapshots: [] });
    setRecord(db, 'acct_canonical', { observations_json: canonical });

    assert.equal(migrateContentAddressedEvidence({ db }), 2, 'the two legacy rows, not the canonical one');

    assert.deepEqual(JSON.parse(readRecord(db, 'acct_array').observations_json), { observations: [observation], snapshots: [] });

    const migrated = readRecord(db, 'acct_columns');
    LEGACY_COLUMNS.forEach((column) => assert.equal(migrated[column], '', `${column} is cleared`));
    const snapshots = Object.fromEntries(JSON.parse(migrated.observations_json).snapshots.map((s) => [s.source_id, s]));
    assert.deepEqual(Object.keys(snapshots).sort(), ['ret_body', 'ret_excerpt']);
    assert.equal(Object.hasOwn(snapshots.ret_body, 'body'), false, 'the body moved out of the row');
    assert.equal(resolveRawContentBody({ db, contentHash: snapshots.ret_body.content_hash }), body, '…into raw_content');
    assert.equal(snapshots.ret_excerpt.excerpt, 'short excerpt', 'an excerpt-only snapshot keeps its excerpt');
    assert.equal(snapshots.ret_excerpt.content_hash, contentHashFromBody('short excerpt'));

    assert.equal(readRecord(db, 'acct_canonical').observations_json, canonical);
  } finally {
    db.close();
  }
});

test('migrateContentAddressedEvidence writes only inside applyBatch, at most batchSize rows per batch, never to canonical rows', () => {
  const db = legacyList('ao-content-batches-');
  const legacyIds = Array.from({ length: 5 }, (_, index) => `acct_legacy_${index}`);
  const canonicalIds = Array.from({ length: 3 }, (_, index) => `acct_canonical_${index}`);
  try {
    legacyIds.forEach((id, index) => {
      insertRecord({ db, id });
      setRecord(db, id, { retrieval_snapshots_json: JSON.stringify([bodySnapshot(`ret_${index}`, `Body ${index}. `.repeat(40))]) });
    });
    canonicalIds.forEach((id) => {
      insertRecord({ db, id });
      setRecord(db, id, { observations_json: JSON.stringify({ observations: [], snapshots: [] }) });
    });

    // Every row write the migration attempts is observed at the database (temp
    // triggers into a JS function), tagged with whether a batch was open.
    let batch = null;
    const writes = [];
    db.function('ao_test_write', (table, id) => { writes.push({ table, id, batch }); return 0; });
    db.exec(`
      CREATE TEMP TRIGGER ao_test_records AFTER UPDATE ON main.records BEGIN SELECT ao_test_write('records', NEW._row_id); END;
      CREATE TEMP TRIGGER ao_test_raw BEFORE INSERT ON main.raw_content BEGIN SELECT ao_test_write('raw_content', NEW.content_hash); END;
    `);
    let batches = 0;
    const applyBatch = (fn) => {
      batch = batches;
      batches += 1;
      try { return db.transaction(fn)(); } finally { batch = null; }
    };

    assert.equal(migrateContentAddressedEvidence({ db, applyBatch, batchSize: 2 }), legacyIds.length);

    assert.deepEqual(writes.filter((write) => write.batch === null), [], 'no write outside applyBatch');
    const recordWrites = writes.filter((write) => write.table === 'records');
    assert.deepEqual(recordWrites.map((write) => write.id).sort(), legacyIds, 'each legacy row written once, canonical rows never');
    const rowsPerBatch = [...recordWrites.reduce((counts, write) => counts.set(write.batch, (counts.get(write.batch) || 0) + 1), new Map()).values()];
    assert.deepEqual(rowsPerBatch, [2, 2, 1]);
    assert.equal(writes.filter((write) => write.table === 'raw_content').length, legacyIds.length);
  } finally {
    db.close();
  }
});

test('a write that lands between planning and its batch is merged, not overwritten with the planning-time row', () => {
  const db = legacyList('ao-content-reread-');
  const legacyBody = 'Planned legacy body. '.repeat(60);
  const lateObservation = { field: 'phone', value: '555-0199' };
  const lateSnapshot = { source_id: 'ret_late', content_hash: contentHashFromBody('late'), excerpt: 'late' };
  try {
    insertRecord({ db, id: 'acct_race' });
    setRecord(db, 'acct_race', { source_snapshots_json: JSON.stringify([bodySnapshot('ret_planned', legacyBody)]) });

    let calls = 0;
    const applyBatch = (fn) => {
      calls += 1;
      // Call 1 is the column ALTER; call 2 is the row batch. A pipeline write
      // lands just before it, after the planning read.
      if (calls === 2) {
        setRecord(db, 'acct_race', {
          observations_json: JSON.stringify({ observations: [lateObservation], snapshots: [lateSnapshot] }),
        });
      }
      return db.transaction(fn)();
    };

    assert.equal(migrateContentAddressedEvidence({ db, applyBatch }), 1);

    const row = readRecord(db, 'acct_race');
    const store = JSON.parse(row.observations_json);
    assert.deepEqual(store.observations, [lateObservation], 'the late observation survives');
    assert.deepEqual(store.snapshots.map((snapshot) => snapshot.source_id).sort(), ['ret_late', 'ret_planned']);
    assert.equal(row.source_snapshots_json, '');
  } finally {
    db.close();
  }
});
