// The most recent human decision for a record wins. A drop newer than a keep
// stays dropped; a keep newer than a drop restores; a step-scoped keep never
// clears an __override__ disqualification written by a later drop; and
// reconciling twice changes nothing the second time.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  insertOverride,
  OVERRIDE_GATE,
  openListDb,
  overridesByRecordMap,
  reconcileOverrides,
} from '../dist/orchestrator/runtime/db.js';

const createList = () => {
  const listDir = mkdtempSync(join(tmpdir(), 'ao-override-recency-'));
  writeFileSync(join(listDir, 'outbound.yaml'), 'list:\n  name: Override Recency\npipeline: []\n');
  writeFileSync(join(listDir, 'operator.md'), 'test');
  writeFileSync(join(listDir, 'mcp.json'), JSON.stringify({ mcpServers: {} }));
  const db = openListDb({ listDir, readonly: false });
  return { listDir, db };
};

const insertRecord = (db, rowId, { gate = '' } = {}) => {
  const now = '2026-12-01T00:00:00.000Z';
  db.prepare(`
    INSERT INTO records (
      _row_id, business_name, disqualified_at, disqualified_gate, disqualify_reason,
      _created_at, _updated_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(rowId, `${rowId} Co`, gate ? now : '', gate, gate ? `failed ${gate}` : '', now, now, now, now);
};

// Write an override as of an explicit moment so ordering never depends on the
// wall clock between two inserts.
const decide = (db, { recordId, kind, stepId = '', at, createdBy = '' }) => {
  const override = insertOverride({ db, recordId, kind, stepId, reason: `${kind} ${stepId || 'all'}`, createdBy });
  db.prepare('UPDATE overrides SET created_at = ? WHERE id = ?').run(at, override.id);
  return override;
};

const state = (db, rowId) => {
  const row = db.prepare('SELECT disqualified_at, disqualified_gate, disqualify_reason FROM records WHERE _row_id = ?').get(rowId);
  return {
    dropped: String(row.disqualified_at || '') !== '',
    gate: String(row.disqualified_gate || ''),
    disqualified_at: String(row.disqualified_at || ''),
  };
};

const T1 = '2026-12-02T10:00:00.000Z';
const T2 = '2026-12-02T11:00:00.000Z';
const T3 = '2026-12-02T12:00:00.000Z';

test('a drop newer than a step-scoped keep stays dropped (keep at step A, later drop)', () => {
  const { db } = createList();
  try {
    insertRecord(db, 'rec');
    // Approved at an earlier review, then rejected at a later one.
    decide(db, { recordId: 'rec', kind: 'keep', stepId: 'review_a', at: T1, createdBy: 'review:review_a' });
    decide(db, { recordId: 'rec', kind: 'drop', stepId: '', at: T2, createdBy: 'review:review_b' });

    reconcileOverrides({ db });

    assert.deepEqual(
      { dropped: state(db, 'rec').dropped, gate: state(db, 'rec').gate },
      { dropped: true, gate: OVERRIDE_GATE },
      'the later rejection must not be undone by the earlier approval',
    );
  } finally {
    db.close();
  }
});

test('a record already restored by the bug is re-dropped by the next reconcile', () => {
  const { db } = createList();
  try {
    insertRecord(db, 'rec');
    decide(db, { recordId: 'rec', kind: 'keep', stepId: 'review_a', at: T1 });
    decide(db, { recordId: 'rec', kind: 'drop', at: T2 });
    // Live DBs hold exactly this state: both overrides active, gate already empty.
    assert.equal(state(db, 'rec').dropped, false);

    const summary = reconcileOverrides({ db });

    assert.equal(state(db, 'rec').gate, OVERRIDE_GATE);
    assert.equal(summary.drops_applied, 1);
    assert.equal(summary.keeps_restored, 0);
  } finally {
    db.close();
  }
});

test('an all-gates keep older than a drop does not undo the drop either', () => {
  const { db } = createList();
  try {
    insertRecord(db, 'rec');
    decide(db, { recordId: 'rec', kind: 'keep', stepId: '', at: T1 });
    decide(db, { recordId: 'rec', kind: 'drop', at: T2 });

    reconcileOverrides({ db });

    assert.equal(state(db, 'rec').gate, OVERRIDE_GATE);
  } finally {
    db.close();
  }
});

test('a keep newer than a drop restores the record', () => {
  const { db } = createList();
  try {
    insertRecord(db, 'rec');
    decide(db, { recordId: 'rec', kind: 'drop', at: T1 });
    reconcileOverrides({ db });
    assert.equal(state(db, 'rec').gate, OVERRIDE_GATE);

    decide(db, { recordId: 'rec', kind: 'keep', stepId: 'review_b', at: T2 });
    reconcileOverrides({ db });

    assert.deepEqual(
      { dropped: state(db, 'rec').dropped, gate: state(db, 'rec').gate },
      { dropped: false, gate: '' },
      'the later approval must not be undone by the earlier rejection',
    );
  } finally {
    db.close();
  }
});

test('keep, drop, keep: the newest keep wins', () => {
  const { db } = createList();
  try {
    insertRecord(db, 'rec');
    decide(db, { recordId: 'rec', kind: 'keep', stepId: 'review_a', at: T1 });
    decide(db, { recordId: 'rec', kind: 'drop', at: T2 });
    reconcileOverrides({ db });
    assert.equal(state(db, 'rec').gate, OVERRIDE_GATE);

    decide(db, { recordId: 'rec', kind: 'keep', stepId: 'review_b', at: T3 });
    reconcileOverrides({ db });

    assert.equal(state(db, 'rec').dropped, false);
  } finally {
    db.close();
  }
});

test('a keep with no drop still restores the automatic gate it covers, and only that gate', () => {
  const { db } = createList();
  try {
    insertRecord(db, 'covered', { gate: 'gate_a' });
    insertRecord(db, 'other_gate', { gate: 'gate_b' });
    insertRecord(db, 'all_gates', { gate: 'gate_b' });
    decide(db, { recordId: 'covered', kind: 'keep', stepId: 'gate_a', at: T1 });
    decide(db, { recordId: 'other_gate', kind: 'keep', stepId: 'gate_a', at: T1 });
    decide(db, { recordId: 'all_gates', kind: 'keep', stepId: '', at: T1 });

    const summary = reconcileOverrides({ db });

    assert.equal(state(db, 'covered').dropped, false);
    assert.deepEqual(
      { dropped: state(db, 'other_gate').dropped, gate: state(db, 'other_gate').gate },
      { dropped: true, gate: 'gate_b' },
      'a keep scoped to gate_a must not restore a gate_b drop',
    );
    assert.equal(state(db, 'all_gates').dropped, false);
    assert.equal(summary.keeps_restored, 2);
    assert.equal(summary.drops_applied, 0);
  } finally {
    db.close();
  }
});

test('a drop alone still drops, including over an automatic gate', () => {
  const { db } = createList();
  try {
    insertRecord(db, 'in_play');
    insertRecord(db, 'auto_dropped', { gate: 'gate_a' });
    decide(db, { recordId: 'in_play', kind: 'drop', at: T1 });
    decide(db, { recordId: 'auto_dropped', kind: 'drop', at: T1 });

    const summary = reconcileOverrides({ db });

    assert.equal(state(db, 'in_play').gate, OVERRIDE_GATE);
    assert.equal(state(db, 'auto_dropped').gate, OVERRIDE_GATE);
    assert.equal(summary.drops_applied, 2);
  } finally {
    db.close();
  }
});

test('reconcile is idempotent: a second run changes nothing', () => {
  const { db } = createList();
  try {
    insertRecord(db, 'keep_then_drop');
    decide(db, { recordId: 'keep_then_drop', kind: 'keep', stepId: 'review_a', at: T1 });
    decide(db, { recordId: 'keep_then_drop', kind: 'drop', at: T2 });

    insertRecord(db, 'drop_then_keep');
    decide(db, { recordId: 'drop_then_keep', kind: 'drop', at: T1 });
    reconcileOverrides({ db });
    decide(db, { recordId: 'drop_then_keep', kind: 'keep', stepId: 'review_b', at: T2 });

    insertRecord(db, 'drop_only');
    decide(db, { recordId: 'drop_only', kind: 'drop', at: T1 });

    insertRecord(db, 'keep_only', { gate: 'gate_a' });
    decide(db, { recordId: 'keep_only', kind: 'keep', stepId: 'gate_a', at: T1 });

    reconcileOverrides({ db });
    const ids = ['keep_then_drop', 'drop_then_keep', 'drop_only', 'keep_only'];
    const before = Object.fromEntries(ids.map((id) => [id, state(db, id)]));

    const second = reconcileOverrides({ db });
    const after = Object.fromEntries(ids.map((id) => [id, state(db, id)]));

    assert.deepEqual(second, { drops_applied: 0, keeps_restored: 0, skipped_out_of_scope: 0 });
    assert.deepEqual(after, before, 'a second reconcile must not touch any record (including disqualified_at)');
    assert.equal(after.keep_then_drop.gate, OVERRIDE_GATE);
    assert.equal(after.drop_then_keep.dropped, false);
    assert.equal(after.drop_only.gate, OVERRIDE_GATE);
    assert.equal(after.keep_only.dropped, false);
  } finally {
    db.close();
  }
});

test('decisions written in the same millisecond resolve by insertion order', () => {
  const { db } = createList();
  try {
    insertRecord(db, 'rec');
    decide(db, { recordId: 'rec', kind: 'keep', stepId: 'review_a', at: T1 });
    decide(db, { recordId: 'rec', kind: 'drop', at: T1 });

    reconcileOverrides({ db });

    assert.equal(state(db, 'rec').gate, OVERRIDE_GATE);
  } finally {
    db.close();
  }
});

test('scheduler keep directives ignore keeps superseded by a newer drop', () => {
  const { db } = createList();
  try {
    insertRecord(db, 'dropped_later');
    decide(db, { recordId: 'dropped_later', kind: 'keep', stepId: 'gate_a', at: T1 });
    decide(db, { recordId: 'dropped_later', kind: 'drop', at: T2 });

    insertRecord(db, 'kept_later');
    decide(db, { recordId: 'kept_later', kind: 'keep', stepId: 'gate_a', at: T1 });
    decide(db, { recordId: 'kept_later', kind: 'drop', at: T2 });
    decide(db, { recordId: 'kept_later', kind: 'keep', stepId: 'gate_b', at: T3 });

    const directives = overridesByRecordMap({ db });

    assert.equal(directives.has('dropped_later'), false);
    const kept = directives.get('kept_later');
    assert.equal(kept.keepAll, false);
    assert.deepEqual([...kept.keepSteps].sort(), ['gate_a', 'gate_b']);
  } finally {
    db.close();
  }
});

// Pipeline runs select in-play rows before they reconcile overrides. A record
// the old reconcile had wrongly restored is in play when the run starts; once
// reconcile re-drops it, the run must not carry it through any step.
const pipelineConfig = `
list:
  name: override-recency-pipeline
sequences:
  default: { steps: [] }
  routed: { steps: [] }
pipeline:
  - kind: assign
    id: route_everyone
    inputs: [sequence_status]
    target: sequence_name
    fallback: routed
    rules: []
score:
  criteria: []
`;

test('a pipeline run does not process a record that reconcile re-drops at run start', async () => {
  const { runPipelineDataflow } = await import('../dist/orchestrator/pipeline/dataflow.js');
  const listDir = mkdtempSync(join(tmpdir(), 'ao-override-recency-run-'));
  writeFileSync(join(listDir, 'outbound.yaml'), pipelineConfig);
  const setup = openListDb({ listDir, readonly: false });
  const now = '2026-12-01T00:00:00.000Z';
  for (const rowId of ['rejected', 'untouched']) {
    setup.prepare(`
      INSERT INTO records (_row_id, business_name, sequence_name, sequence_status, _created_at, _updated_at, created_at, updated_at)
      VALUES (?, ?, 'default', 'idle', ?, ?, ?, ?)
    `).run(rowId, `${rowId} Co`, now, now, now, now);
  }
  // The state the old reconcile left behind: keep then a newer drop, gate empty.
  decide(setup, { recordId: 'rejected', kind: 'keep', stepId: 'review_a', at: T1 });
  decide(setup, { recordId: 'rejected', kind: 'drop', at: T2 });
  setup.close();

  await runPipelineDataflow({ listDir });

  const db = openListDb({ listDir, readonly: true });
  try {
    const rejected = db.prepare('SELECT * FROM records WHERE _row_id = ?').get('rejected');
    const untouched = db.prepare('SELECT * FROM records WHERE _row_id = ?').get('untouched');
    const eventsFor = (rowId) => db.prepare('SELECT step_id FROM pipeline_events WHERE record_id = ?').all(rowId);
    assert.equal(rejected.disqualified_gate, OVERRIDE_GATE);
    assert.equal(rejected.sequence_name, 'default', 'the re-dropped record must not be routed');
    assert.deepEqual(eventsFor('rejected'), [], 'no step may run for the re-dropped record');
    assert.equal(untouched.sequence_name, 'routed', 'records without overrides still run');
  } finally {
    db.close();
  }
});
