import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { countEnrichWorkForStep } from '../orchestrator/enrichment/runner.js';
import { flattenPipelineSteps } from '../orchestrator/lib/subpipelines.js';
import { openListDb } from '../orchestrator/runtime/db.js';
import { getDbPath } from '../orchestrator/runtime/paths.js';
import { hasFactoryTable } from '../orchestrator/pipeline/factory-line.js';

type Db = Database.Database;
type Step = ReturnType<typeof flattenPipelineSteps>[number];
type RecordRow = { _row_id: string } & Record<string, unknown>;
type History = { row_id: string; usd: number; at: string };
type Rule = { history_step_ids?: string[]; ledger_label_prefixes?: string[] };
type Policy = {
  default_row_estimate_usd: number; contact_steps: string[];
  cost_history?: Record<string, Rule>;
};
const charge = "COALESCE(billed_usd,nominal_usd,estimate_usd)";
const nativeId = (id: string) => [id, `pipeline_enrich:${id}`];
const listLedger = <T>(listDir: string, reader: (db: Db) => T, empty: T) => {
  const file = join(listDir, '..', '..', 'shared', 'state', 'spend.db');
  if (process.env.AGENCY_SPEND_LEDGER !== '1' || !existsSync(file)) return empty;
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try { return reader(db); } finally { db.close(); }
};
export const factoryLedgerDay = (listDir: string, lane: string, day: string, asOf: string) =>
  listLedger(listDir, (ledger) => ledger.prepare(`
    WITH timed AS (
      SELECT provider,estimate_usd,billed_usd,nominal_usd,
        state='open' OR settled_at IS NULL OR settled_at> ? AS is_open
      FROM reservations WHERE lane=? AND day=? AND reserved_at<=?
    )
    SELECT
      COALESCE(SUM(CASE WHEN is_open THEN estimate_usd ELSE 0 END),0) AS open_usd,
      COALESCE(SUM(CASE WHEN NOT is_open THEN ${charge} ELSE 0 END),0) AS booked_usd,
      COALESCE(SUM(CASE WHEN NOT is_open THEN billed_usd ELSE 0 END),0) AS billed_usd,
      COALESCE(SUM(CASE WHEN NOT is_open AND billed_usd IS NULL THEN ${charge} ELSE 0 END),0) AS unbilled_usd,
      COALESCE(SUM(CASE WHEN NOT is_open AND provider GLOB 'monid:*' THEN billed_usd ELSE 0 END),0) AS monid_billed_usd,
      COALESCE(SUM(CASE WHEN NOT is_open AND provider GLOB 'monid:*' AND billed_usd IS NULL THEN ${charge} ELSE 0 END),0) AS monid_unbilled_usd,
      COUNT(*) AS requests
    FROM timed`).get(asOf,lane,day,asOf) as {
      open_usd: number; booked_usd: number; billed_usd: number; unbilled_usd: number;
      monid_billed_usd: number; monid_unbilled_usd: number; requests: number;
    }, null);

const nativeHistory = (db: Db, ids: string[]) => {
  const params = ids.map(() => '?').join(',');
  const events = db.prepare(`SELECT record_id AS row_id,SUM(usd_cost) AS usd,MAX(occurred_at) AS at
    FROM cost_events WHERE record_id<>'' AND step_id IN (${params}) GROUP BY record_id
    ORDER BY at DESC LIMIT 200`).all(...ids) as History[];
  const reservations = hasFactoryTable(db, 'cost_reservations') ? db.prepare(`
    SELECT record_id AS row_id,SUM(actual_usd) AS usd,MAX(settled_at) AS at FROM cost_reservations
    WHERE record_id<>'' AND step_id IN (${params}) AND status='settled' AND settled_at<>''
    GROUP BY record_id ORDER BY at DESC LIMIT 200`).all(...ids) as History[] : [];
  const out = new Map(reservations.map((entry) => [entry.row_id, entry]));
  for (const event of events) out.set(event.row_id, event);
  return [...out.values()];
};

const history = (db: Db, listDir: string, lane: string, id: string, rule: Rule) => {
  const local = nativeHistory(db, [...new Set([id, ...(rule.history_step_ids ?? [])].flatMap(nativeId))]);
  const prefixes = rule.ledger_label_prefixes ?? [];
  const ledger = prefixes.length ? listLedger(listDir, (ledgerDb) => ledgerDb.prepare(`
    SELECT row_id,SUM(${charge}) AS usd,MAX(settled_at) AS at FROM reservations
    WHERE lane=? AND state='settled' AND row_id<>'' AND (${prefixes.map(() => 'substr(label,1,length(?))=?').join(' OR ')})
    GROUP BY row_id ORDER BY at DESC LIMIT 200`).all(lane, ...prefixes.flatMap((prefix) => [prefix, prefix])) as History[], []) : [];
  const rows = new Map(local.map((row) => [row.row_id, row]));
  for (const row of ledger) {
    const native = rows.get(row.row_id);
    rows.set(row.row_id, { ...row, usd: (native?.usd ?? 0) + row.usd,
      at: native && native.at > row.at ? native.at : row.at });
  }
  return [...rows.values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 200);
};

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

export const estimateFactorySlice = ({ db, listDir, lane, template, steps, rows, additional, sourceUsd, policy }: {
  db: Db; listDir: string; lane: string; template?: string; steps: Step[]; rows: RecordRow[];
  additional: number; sourceUsd: number; policy: Policy;
}) => {
  const known = new Set(policy.contact_steps);
  const relevant = steps.map((step) => ({ step, id: String(step.id) })).filter(({ step, id }) =>
    step.kind === 'enrich' && (step.model || known.has(id) || policy.cost_history?.[id]));
  const attempts = relevant.map(({ step, id }) => ({
    id, rows: countEnrichWorkForStep({ db, listDir, step, stepId: id, rows }).would_enrich,
  })).filter((entry) => entry.rows > 0);
  const templateDir = template && join(listDir, '..', template);
  const templateDb = templateDir && existsSync(getDbPath(templateDir)) ? openListDb({ listDir: templateDir, readonly: true }) : null;
  try {
    const segments = attempts.map(({ id, rows: count }) => {
      const rule = policy.cost_history?.[id] ?? {};
      const own = history(db, listDir, lane, id, rule);
      const inherited = !own.length && templateDb ? history(templateDb, listDir, basename(templateDir), id, rule) : [];
      const recorded = own.length ? own : inherited;
      return {
        step: id, rows: count, basis: own.length ? 'lane' : inherited.length ? 'template' : 'default',
        history_rows: recorded.length,
        usd_per_row: recorded.length ? median(recorded.map(({ usd }) => usd)) : policy.default_row_estimate_usd,
      };
    });
    return {
      estimate_usd: sourceUsd + additional * policy.default_row_estimate_usd
        + segments.reduce((total, component) => total + component.rows * component.usd_per_row, 0),
      basis: { source_usd: sourceUsd, unseen_rows: additional, default_row_estimate_usd: policy.default_row_estimate_usd, steps: segments },
    };
  } finally { templateDb?.close(); }
};

type SpendItem = { provider: string; usd: number; at: string; open: number };
export const factorySliceSpend = ({ db, listDir, lane, tag, since }: {
  db: Db; listDir: string; lane: string; tag?: string; since: string;
}) => {
  const native = db.prepare(`SELECT provider,usd_cost AS usd,occurred_at AS at,0 AS open
    FROM cost_events WHERE occurred_at>=?`).all(since) as SpendItem[];
  const pending = hasFactoryTable(db, 'cost_reservations') ? db.prepare(`
    SELECT provider,reserved_usd AS usd,created_at AS at,1 AS open FROM cost_reservations
    WHERE COALESCE(settled_at,'')='' AND COALESCE(released_at,'')='' AND created_at>=?`).all(since) as SpendItem[] : [];
  const tools = tag ? listLedger(listDir, (ledger) => ledger.prepare(`
    SELECT provider,CASE WHEN state='open' THEN estimate_usd ELSE ${charge} END AS usd,
      CASE WHEN state='open' THEN reserved_at ELSE COALESCE(settled_at,reserved_at) END AS at,
      state='open' AS open FROM reservations WHERE lane=? AND run_tag=? AND (state='open' OR settled_at>=?)`)
    .all(lane, tag, since) as SpendItem[], []) : [];
  const items = [...native, ...pending, ...tools];
  return {
    items,
    actual_usd: items.filter((item) => !item.open).reduce((sum, item) => sum + item.usd, 0),
    open_usd: items.filter((item) => item.open).reduce((sum, item) => sum + item.usd, 0),
  };
};
