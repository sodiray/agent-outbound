import { contactQueueWait } from '../runtime/factory-queue.js';
import { createHash, randomInt } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type Database from 'better-sqlite3';
import { committedWhere, ensureRecordColumns, inPlayWhere } from '../runtime/db.js';
import { flattenPipelineSteps, stepStatusColumn } from '../lib/subpipelines.js';
import { evaluateFieldCheckGroup } from '../lib/conditions.js';

type Db = Database.Database;
export type CanaryPolicy = { confidence?: number; batch_size?: number; pass_floor?: number; first_at?: number; baseline_gate?: string };
export const refusalCodes = [
  'spend_cap', 'wallet_floor', 'rate_limited', 'monid_ack_pending',
  'monid_lease_expired', 'review_hold', 'lock_wait',
] as const;
export type RefusalCode = typeof refusalCodes[number];
export type Refusal = { code: RefusalCode; count: number; detail: string };
export const isLaneRefusal = (code: string, detail = '') => ['spend_cap', 'wallet_floor', 'rate_limited'].includes(code)
  || (code === 'lock_wait' && !contactQueueWait(detail));

const denialPatterns: Record<RefusalCode, RegExp> = {
  spend_cap: /spend ledger: cap |spend_cap|budget_exceeded|(?:LLM(?: token)?|Tool) budget exceeded|budget ceiling exceeded|^skipped:enrichment_ceiling$/i,
  wallet_floor: /wallet_floor|wallet guard:|wallet floor:|wallet (?:balance )?(?:below|at|under) (?:its )?floor|wallet (?:is )?(?:empty|at zero)/i,
  rate_limited: /rate_limited|provider rate limit|\bHTTP\s+429\b|too many requests/i,
  monid_ack_pending: /monid_ack_pending|Monid submit is awaiting an acknowledged run ID/i,
  monid_lease_expired: /monid_lease_expired/i,
  review_hold: /^(?:awaiting_review|awaiting_manual|review_hold)$/,
  lock_wait: /lock_wait|spend ledger: busy;|timed out waiting for .*lock/i,
};

export const refusalCode = (reason: string) => refusalCodes.find((code) => {
  if (code.startsWith('monid_') && /Command provider [^\n]*? exited with /i.test(reason)) {
    return reason.trim().endsWith(`stderr: ${code}`);
  }
  return denialPatterns[code].test(reason);
});
export const hasFactoryTable = (db: Db, table: string) => Boolean(
  db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table),
);

const batchColumns = `
  id INTEGER PRIMARY KEY, lane TEXT NOT NULL, seq INTEGER NOT NULL UNIQUE,
  config_sha TEXT NOT NULL, created_at TEXT NOT NULL, size INTEGER NOT NULL,
  through_transition INTEGER NOT NULL, pass_floor REAL NOT NULL,
  verdict TEXT CHECK (verdict IN ('pass','fail','void')), note TEXT,
  reviewed_by TEXT, reviewed_at TEXT
`;
const memberColumns = (table: string) => `
  batch_id INTEGER NOT NULL REFERENCES ${table}(id), record_id TEXT NOT NULL,
  PRIMARY KEY (batch_id, record_id)
`;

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
    CREATE INDEX IF NOT EXISTS idx_factory_record_station ON stage_transitions(record_id,stage,id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_factory_terminal_record ON stage_transitions(record_id,config_sha) WHERE stage='@terminal';
    CREATE INDEX IF NOT EXISTS idx_factory_terminal_order ON stage_transitions(config_sha,id) WHERE stage='@terminal';
    CREATE TABLE IF NOT EXISTS canary_batches (${batchColumns});
    CREATE TABLE IF NOT EXISTS canary_members (${memberColumns('canary_batches')});
    CREATE TABLE IF NOT EXISTS canary_decisions (
      id INTEGER PRIMARY KEY, through_seq INTEGER NOT NULL,
      decision TEXT NOT NULL, decided_by TEXT NOT NULL, decided_at TEXT NOT NULL
    );
  `);
  const batches = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='canary_batches'").get() as { sql: string };
  if (!batches.sql.includes("'void'")) db.exec(`
    CREATE TABLE canary_batches_upgrade (${batchColumns});
    CREATE TABLE canary_members_upgrade (${memberColumns('canary_batches_upgrade')});
    INSERT INTO canary_batches_upgrade SELECT * FROM canary_batches;
    INSERT INTO canary_members_upgrade SELECT * FROM canary_members;
    DROP TABLE canary_members;
    DROP TABLE canary_batches;
    ALTER TABLE canary_batches_upgrade RENAME TO canary_batches;
    ALTER TABLE canary_members_upgrade RENAME TO canary_members;
  `);
  ensureRecordColumns({ db, columns: ['config_sha'] });
  if (!hasFactoryTable(db, 'factory_clear_state')) db.exec(`
    CREATE TABLE factory_clear_state (record_id TEXT PRIMARY KEY, is_clear INTEGER NOT NULL CHECK(is_clear IN (0,1)));
    INSERT INTO factory_clear_state(record_id,is_clear)
      SELECT DISTINCT t.record_id, COALESCE(r.disqualified_gate,'')=''
      FROM stage_transitions t JOIN records r ON r._row_id=t.record_id WHERE t.stage='@terminal';
  `);
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS factory_rearm_after_park AFTER UPDATE OF disqualified_gate ON records
      WHEN COALESCE(NEW.disqualified_gate,'')<>'' AND COALESCE(OLD.disqualified_gate,'')<>NEW.disqualified_gate
      BEGIN
        INSERT INTO factory_clear_state(record_id,is_clear) VALUES (NEW._row_id,0)
        ON CONFLICT(record_id) DO UPDATE SET is_clear=0;
      END;
  `);
}).immediate();

export const configDigest = (listDir: string) => createHash('sha256').update(JSON.stringify(
  ['outbound.yaml', 'lane.json', 'mcp.json'].map((name) => {
    const path = join(listDir, name);
    return [name, existsSync(path) ? readFileSync(path).toString('base64') : null];
  }),
)).digest('hex');

export const persistRefusal = (db: Db, recordId: string, stepId: string, code: RefusalCode, reason: string, at: string, runId: string) => {
  const detail = reason.replace(/\s+/g, ' ').trim().slice(0, 6000) || code;
  const column = stepStatusColumn(stepId);
  db.transaction(() => {
    db.prepare('INSERT INTO refusals(record_id,step_id,code,detail,occurred_at,run_id) VALUES (?,?,?,?,?,?)')
      .run(recordId, stepId, code, detail, at, runId);
    if (recordId && stepId) {
      ensureRecordColumns({ db, columns: [column] });
      db.prepare(`UPDATE records SET "${column}"=? WHERE _row_id=?`).run(`refused:${code}`, recordId);
    }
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

type Review = { seq: number; verdict: 'pass' | 'fail' | null; reviewed_at: string | null };
const effectiveBatchHistory = (db: Db, asOf: string) => hasFactoryTable(db, 'canary_batches')
  ? db.prepare(`
    SELECT seq,CASE WHEN reviewed_at<=? THEN verdict END AS verdict,
      CASE WHEN reviewed_at<=? THEN reviewed_at END AS reviewed_at
    FROM canary_batches WHERE created_at<=? AND NOT COALESCE(verdict='void' AND reviewed_at<=?,0) ORDER BY seq
  `).all(asOf,asOf,asOf,asOf) as Review[] : [];

const failurePair = (db: Db, history: Review[], asOf: string) => {
  const decision = hasFactoryTable(db, 'canary_decisions')
    ? db.prepare('SELECT through_seq FROM canary_decisions WHERE decided_at<=? ORDER BY id DESC LIMIT 1')
      .get(asOf) as { through_seq: number } | undefined
    : undefined;
  const recent = history.filter((row) => row.seq > (decision?.through_seq ?? 0));
  const second = recent.findIndex((row,index) => row.verdict === 'fail' && recent[index-1]?.verdict === 'fail');
  return second < 0 ? [] : recent.slice(second-1,second+1);
};

export const canaryFailurePair = (db: Db, asOf: string) => failurePair(db, effectiveBatchHistory(db, asOf), asOf);

export const canaryState = (db: Db, policy: CanaryPolicy, asOf: string) => {
  const history = effectiveBatchHistory(db, asOf);
  const reviews = history.filter((row) => row.verdict !== null);
  const confidence = reviews.reduce((value, review) => Math.max(0, Math.min(10, value + (review.verdict === 'pass' ? 1 : -1))), policy.confidence ?? 0);
  return { confidence, fraction: (10 - confidence) / 10, stopped: failurePair(db, history, asOf).length > 0,
    last_verdicts: reviews.slice(-5).map((review) => review.verdict) };
};

export const canaryWindow = (db: Db, policy: CanaryPolicy, digest: string, asOf: string) => {
  const previous = hasFactoryTable(db, 'canary_batches')
    ? db.prepare(`SELECT through_transition FROM canary_batches WHERE config_sha=? AND created_at<=?
      AND NOT COALESCE(verdict='void' AND reviewed_at<=?,0) ORDER BY seq DESC LIMIT 1`)
      .get(digest, asOf, asOf) as { through_transition: number } | undefined
    : undefined;
  const occupied = hasFactoryTable(db, 'canary_batches')
    ? db.prepare('SELECT MAX(through_transition) AS through_transition FROM canary_batches WHERE config_sha=? AND created_at<=?')
      .get(digest, asOf) as { through_transition: number | null } : undefined;
  const state = canaryState(db, policy, asOf);
  const count = !previous ? policy.first_at ?? 10 : state.fraction > 0 ? Math.ceil((policy.batch_size ?? 5) / state.fraction) : null;
  const marker = hasFactoryTable(db, 'factory_clear_state');
  const rows = hasFactoryTable(db, 'stage_transitions') ? db.prepare(`
    SELECT MAX(t.id) AS id,t.record_id FROM stage_transitions t
    ${marker ? 'JOIN factory_clear_state c ON c.record_id=t.record_id AND c.is_clear=1' : ''}
    WHERE t.config_sha=? AND t.stage=? AND t.id>? AND t.entered_at<=?
      AND NOT EXISTS (SELECT 1 FROM stage_transitions b WHERE b.record_id=t.record_id
        AND b.stage='@baseline' AND b.id>t.id AND b.entered_at>=t.entered_at AND b.left_at<=?)
    GROUP BY t.record_id ORDER BY id LIMIT ?
  `).all(digest, marker ? '@canary_arrival' : '@terminal', occupied?.through_transition ?? 0, asOf, asOf, count ?? 0) as { id: number; record_id: string }[] : [];
  return { ...state, rows, count, next_in: count === null ? null : count - rows.length };
};

type BaselineConfig = Parameters<typeof flattenPipelineSteps>[0] & { canary?: CanaryPolicy };
export const baselineFactoryClears = ({ db, listDir, config, now, ids, through = now }: {
  db: Db; listDir: string; config: BaselineConfig; now: string; ids?: string[]; through?: string;
}) => db.transaction(() => {
  const steps = flattenPipelineSteps(config);
  const explicit = config.canary?.baseline_gate;
  const step = explicit ? steps.find(({ id }) => id === explicit) : steps.at(-1);
  const rule = step?.kind === 'filter' && step.type === 'field_check' && Array.isArray(step.conditions)
    && step.conditions.length && !step.when ? step : undefined;
  if ((explicit || ids) && !rule) throw new Error('The canary baseline needs a deterministic, unconditional field-check gate.');
  if (!Number.isFinite(Date.parse(through)) || Date.parse(through) > Date.parse(now)) throw new Error('Invalid baseline arrival cutoff.');
  const selected = ids ? new Set(ids) : null;
  const rows = db.prepare(`
    SELECT r.*,c.is_clear FROM records r LEFT JOIN factory_clear_state c ON c.record_id=r._row_id
    WHERE ${inPlayWhere('r')} AND NOT COALESCE(${committedWhere('r')},0) AND COALESCE(r.review_flagged_at,'')=''
      AND COALESCE(c.is_clear,1)=1
  `).all() as (Record<string, unknown> & { _row_id: string; is_clear: number | null })[];
  const marker = db.prepare("SELECT 1 FROM stage_transitions WHERE record_id=? AND stage='@baseline'");
  const genuine = db.prepare("SELECT 1 FROM stage_transitions WHERE record_id=? AND stage='@canary_arrival'");
  const insert = db.prepare("INSERT INTO stage_transitions(record_id,stage,entered_at,left_at,outcome,config_sha) VALUES (?,'@baseline',?,?,'baseline',?)");
  const latch = db.prepare('INSERT OR IGNORE INTO factory_clear_state(record_id,is_clear) VALUES (?,1)');
  const passed = db.prepare(`SELECT passed FROM pipeline_events WHERE record_id=? AND step_id=? AND occurred_at<=?
    AND COALESCE(reason,'') NOT LIKE 'skipped:%' ORDER BY occurred_at DESC,rowid DESC LIMIT 1`);
  const candidates = rows.filter((row) => {
    if (selected && !selected.has(row._row_id)) return false;
    if (!rule) return row.is_clear === 1;
    const eligible = row.is_clear === 1 || Boolean(explicit) || (passed.get(row._row_id, String(rule.id), through) as { passed: number } | undefined)?.passed === 1;
    return eligible && evaluateFieldCheckGroup({ row, conditions: rule.conditions as unknown[],
      match: String(rule.match ?? 'all'), listDir }).passed;
  });
  if (selected && candidates.length !== selected.size) throw new Error('A reviewed baseline ID is missing, parked, or no longer meets the clear gate.');
  const seeded = candidates.filter(({ _row_id }) => !marker.get(_row_id) && (selected || !genuine.get(_row_id)));
  const digest = configDigest(listDir);
  for (const { _row_id } of seeded) {
    latch.run(_row_id);
    insert.run(_row_id, through, now, digest);
  }
  return { gate: rule ? String(rule.id) : null, baseline: seeded.map(({ _row_id }) => _row_id), through };
}).immediate();

export const terminalArrival = (db: Db, listDir: string, recordId: string, policy: CanaryPolicy, digest: string, now: string) => db.transaction(() => {
  db.prepare("UPDATE stage_transitions SET left_at=?,outcome='moved' WHERE record_id=? AND left_at IS NULL")
    .run(now, recordId);
  const record = db.prepare("SELECT disqualified_gate FROM records WHERE _row_id=?").get(recordId) as
    { disqualified_gate: string } | undefined;
  if (!record || record.disqualified_gate) return;
  const existing = db.prepare("SELECT 1 FROM stage_transitions WHERE record_id=? AND stage='@terminal' AND config_sha=?").get(recordId, digest);
  db.prepare("UPDATE records SET config_sha=? WHERE _row_id=? AND COALESCE(config_sha,'')!=?").run(digest, recordId, digest);
  const insert = db.prepare("INSERT INTO stage_transitions(record_id,stage,entered_at,left_at,outcome,config_sha) VALUES (?,?,?,?,'passed',?)");
  if (!existing) insert.run(recordId, '@terminal', now, now, digest);
  const arrived = db.prepare(`INSERT INTO factory_clear_state(record_id,is_clear) VALUES (?,1)
    ON CONFLICT(record_id) DO UPDATE SET is_clear=1 WHERE is_clear=0`).run(recordId);
  if (!arrived.changes) return;
  insert.run(recordId, '@canary_arrival', now, now, digest);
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
