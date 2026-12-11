import { createHash, randomInt } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type Database from 'better-sqlite3';
import { ensureRecordColumns } from '../runtime/db.js';
import { stepStatusColumn } from '../lib/subpipelines.js';

type Db = Database.Database;
export type CanaryPolicy = { confidence?: number; batch_size?: number; pass_floor?: number; first_at?: number };
export const refusalCodes = [
  'spend_cap', 'wallet_floor', 'rate_limited', 'monid_ack_pending',
  'monid_lease_expired', 'review_hold', 'lock_wait',
] as const;
export type RefusalCode = typeof refusalCodes[number];
export type Refusal = { code: RefusalCode; count: number; detail: string };

const denialPatterns: Record<RefusalCode, RegExp> = {
  spend_cap: /spend ledger: cap |spend_cap|budget_exceeded|(?:LLM(?: token)?|Tool) budget exceeded|budget ceiling exceeded|^skipped:enrichment_ceiling$/i,
  wallet_floor: /wallet_floor|wallet guard:|wallet floor:|wallet (?:balance )?(?:below|at|under) (?:its )?floor|wallet (?:is )?(?:empty|at zero)/i,
  rate_limited: /rate_limited|provider rate limit|\bHTTP\s+429\b|too many requests/i,
  monid_ack_pending: /monid_ack_pending|Monid submit is awaiting an acknowledged run ID/i,
  monid_lease_expired: /monid_lease_expired/i,
  review_hold: /^(?:awaiting_review|awaiting_manual|review_hold)$/,
  lock_wait: /lock_wait|spend ledger: busy;|timed out waiting for .*lock/i,
};

export const refusalCode = (reason: string) => refusalCodes.find((code) => denialPatterns[code].test(reason));
export const hasFactoryTable = (db: Db, table: string) => Boolean(
  db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table),
);

export const ensureFactorySchema = (db: Db) => db.transaction(() => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS refusals (
      id INTEGER PRIMARY KEY, record_id TEXT NOT NULL, step_id TEXT NOT NULL,
      code TEXT NOT NULL CHECK (code IN (${refusalCodes.map((code) => `'${code}'`).join(', ')})),
      detail TEXT NOT NULL, occurred_at TEXT NOT NULL, run_id TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_factory_refusals_time ON refusals(occurred_at);
    CREATE TABLE IF NOT EXISTS stage_transitions (
      id INTEGER PRIMARY KEY, record_id TEXT NOT NULL, stage TEXT NOT NULL,
      entered_at TEXT NOT NULL, left_at TEXT, outcome TEXT, config_sha TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_factory_open_station ON stage_transitions(record_id) WHERE left_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_factory_station_time ON stage_transitions(entered_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_factory_terminal_record ON stage_transitions(record_id,config_sha) WHERE stage='@terminal';
    CREATE INDEX IF NOT EXISTS idx_factory_terminal_order ON stage_transitions(config_sha,id) WHERE stage='@terminal';
    CREATE TABLE IF NOT EXISTS canary_batches (
      id INTEGER PRIMARY KEY, lane TEXT NOT NULL, seq INTEGER NOT NULL UNIQUE,
      config_sha TEXT NOT NULL, created_at TEXT NOT NULL, size INTEGER NOT NULL,
      through_transition INTEGER NOT NULL, pass_floor REAL NOT NULL,
      verdict TEXT CHECK (verdict IN ('pass','fail')), note TEXT,
      reviewed_by TEXT, reviewed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS canary_members (
      batch_id INTEGER NOT NULL REFERENCES canary_batches(id), record_id TEXT NOT NULL,
      PRIMARY KEY(batch_id, record_id)
    );
    CREATE TABLE IF NOT EXISTS canary_decisions (
      id INTEGER PRIMARY KEY, through_seq INTEGER NOT NULL,
      decision TEXT NOT NULL, decided_by TEXT NOT NULL, decided_at TEXT NOT NULL
    );
  `);
  ensureRecordColumns({ db, columns: ['config_sha'] });
}).immediate();

export const configDigest = (listDir: string) => createHash('sha256').update(JSON.stringify(
  ['outbound.yaml', 'lane.json', 'mcp.json'].map((name) => {
    const path = join(listDir, name);
    return [name, existsSync(path) ? readFileSync(path).toString('base64') : null];
  }),
)).digest('hex');

export const persistRefusal = (db: Db, recordId: string, stepId: string, code: RefusalCode, reason: string, at: string, runId: string) => {
  const detail = reason.split(/\r?\n/).find((line) => line.trim())?.trim() || code;
  const column = stepStatusColumn(stepId);
  db.transaction(() => {
    ensureRecordColumns({ db, columns: [column] });
    db.prepare('INSERT INTO refusals(record_id,step_id,code,detail,occurred_at,run_id) VALUES (?,?,?,?,?,?)')
      .run(recordId, stepId, code, detail, at, runId);
    db.prepare(`UPDATE records SET "${column}"=? WHERE _row_id=?`).run(`refused:${code}`, recordId);
  }).immediate();
};

export const refusalSummary = (db: Db, runId: string) => db.prepare(`
  SELECT r.code, g.count, r.detail FROM (
    SELECT code, COUNT(*) AS count, MIN(id) AS first FROM refusals WHERE run_id=? GROUP BY code
  ) g JOIN refusals r ON r.id=g.first ORDER BY g.count DESC, r.code
`).all(runId) as Refusal[];

export const enterStation = (db: Db, recordId: string, stage: string, at: string, digest: string) => db.transaction(() => {
  const current = db.prepare('SELECT stage FROM stage_transitions WHERE record_id=? AND left_at IS NULL')
    .get(recordId) as { stage: string } | undefined;
  if (current?.stage === stage) return;
  if (current) {
    db.prepare("UPDATE stage_transitions SET left_at=?,outcome='moved' WHERE record_id=? AND left_at IS NULL")
      .run(at, recordId);
  }
  db.prepare('INSERT INTO stage_transitions(record_id,stage,entered_at,config_sha) VALUES (?,?,?,?)')
    .run(recordId, stage, at, digest);
}).immediate();

export const leaveStation = (db: Db, recordId: string, stage: string, at: string, outcome: 'passed' | 'rejected' | 'skipped') => {
  db.prepare('UPDATE stage_transitions SET left_at=?,outcome=? WHERE record_id=? AND stage=? AND left_at IS NULL')
    .run(at, outcome, recordId, stage);
};

type Review = { seq: number; verdict: 'pass' | 'fail'; reviewed_at: string };
export const canaryState = (db: Db, policy: CanaryPolicy, asOf: string) => {
  const reviews = hasFactoryTable(db, 'canary_batches')
    ? db.prepare('SELECT seq,verdict,reviewed_at FROM canary_batches WHERE reviewed_at<=? ORDER BY seq')
      .all(asOf) as Review[]
    : [];
  const decision = hasFactoryTable(db, 'canary_decisions')
    ? db.prepare('SELECT through_seq FROM canary_decisions WHERE decided_at<=? ORDER BY id DESC LIMIT 1')
      .get(asOf) as { through_seq: number } | undefined
    : undefined;
  const confidence = reviews.reduce((value, review) => Math.max(0, Math.min(10, value + (review.verdict === 'pass' ? 1 : -1))), policy.confidence ?? 0);
  const sinceDecision = reviews.filter((review) => review.seq > (decision?.through_seq ?? 0));
  // An unreviewed batch between two judgments is not evidence of consecutive failures.
  const stopped = sinceDecision.some((review, index) => review.verdict === 'fail'
    && sinceDecision[index - 1]?.verdict === 'fail' && sinceDecision[index - 1].seq + 1 === review.seq);
  return { confidence, fraction: (10 - confidence) / 10, stopped, last_verdicts: reviews.slice(-5).map((review) => review.verdict) };
};

export const canaryWindow = (db: Db, policy: CanaryPolicy, digest: string, asOf: string) => {
  const previous = hasFactoryTable(db, 'canary_batches')
    ? db.prepare('SELECT through_transition FROM canary_batches WHERE config_sha=? AND created_at<=? ORDER BY seq DESC LIMIT 1')
      .get(digest, asOf) as { through_transition: number } | undefined
    : undefined;
  const state = canaryState(db, policy, asOf);
  const count = !previous ? policy.first_at ?? 10 : state.fraction > 0 ? Math.ceil((policy.batch_size ?? 5) / state.fraction) : null;
  const rows = hasFactoryTable(db, 'stage_transitions') ? db.prepare(`
    SELECT id,record_id FROM stage_transitions WHERE config_sha=? AND stage='@terminal'
      AND id>? AND entered_at<=? ORDER BY id LIMIT ?
  `).all(digest, previous?.through_transition ?? 0, asOf, count ?? 0) as { id: number; record_id: string }[] : [];
  return { ...state, rows, count, next_in: count === null ? null : count - rows.length };
};

export const terminalArrival = (db: Db, listDir: string, recordId: string, policy: CanaryPolicy, digest: string, now: string) => db.transaction(() => {
  db.prepare("UPDATE stage_transitions SET left_at=?,outcome='moved' WHERE record_id=? AND left_at IS NULL")
    .run(now, recordId);
  const existing = db.prepare("SELECT 1 FROM stage_transitions WHERE record_id=? AND stage='@terminal' AND config_sha=?").get(recordId, digest);
  db.prepare("UPDATE records SET config_sha=? WHERE _row_id=? AND COALESCE(config_sha,'')!=?").run(digest, recordId, digest);
  if (existing) return;
  db.prepare("INSERT INTO stage_transitions(record_id,stage,entered_at,left_at,outcome,config_sha) VALUES (?,'@terminal',?,?,'passed',?)")
    .run(recordId, now, now, digest);
  const window = canaryWindow(db, policy, digest, now);
  if (window.next_in !== 0) return;
  const chosen = [...window.rows];
  const size = Math.min(policy.batch_size ?? 5, chosen.length);
  for (const [index] of chosen.slice(0, size).entries()) {
    const other = randomInt(index, chosen.length);
    [chosen[index], chosen[other]] = [chosen[other], chosen[index]];
  }
  const batch = db.prepare(`
    INSERT INTO canary_batches(lane,seq,config_sha,created_at,size,through_transition,pass_floor)
    SELECT ?,COALESCE(MAX(seq),0)+1,?,?,?,?,? FROM canary_batches
  `).run(basename(listDir), digest, now, size, window.rows.at(-1)?.id, policy.pass_floor ?? 0.8);
  for (const row of chosen.slice(0, size)) {
    db.prepare('INSERT INTO canary_members(batch_id,record_id) VALUES (?,?)').run(batch.lastInsertRowid, row.record_id);
  }
}).immediate();
