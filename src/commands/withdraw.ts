import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readConfig } from '../orchestrator/lib/config.js';
import { runPipelineDataflow, withdrawalSteps } from '../orchestrator/pipeline/dataflow.js';
import { ensureFactorySchema, hasFactoryTable } from '../orchestrator/pipeline/factory-line.js';
import { ensureRecordColumns, openGlobalSuppressionDb, openListDb, revokeQueuedDraftsForRecord } from '../orchestrator/runtime/db.js';
import { resolveListDir } from '../orchestrator/runtime/paths.js';
import { assertListAccessForMutation, filterRecordsForCanary } from '../orchestrator/policy/canary-isolation.js';
import { applySuppression, buildSuppressionEntry } from './suppression.js';

type Candidate = {
  record_id: string; launched_at: string; contact_email: string; email_primary: string; domain: string;
};
type Target = { record_id: string; sent: boolean; identifiers: { value: string; type: string }[] };

const sentReceipts = (listDir: string) => {
  const path = join(listDir, 'instantly', 'sent-log.jsonl');
  if (!existsSync(path)) return new Map<string, string[]>();
  const active = new Map<string, string[]>();
  for (const [line, raw] of readFileSync(path, 'utf8').split(/\r?\n/).entries()) {
    if (!raw.trim()) continue;
    const receipt = JSON.parse(raw);
    if (!receipt || typeof receipt !== 'object') throw new Error(`Invalid sent receipt at ${path}:${line + 1}.`);
    if (receipt.superseded_at) continue;
    if (!receipt.row_id || typeof receipt.row_id !== 'string') throw new Error(`Active sent receipt lacks row_id at ${path}:${line + 1}.`);
    const emails = active.get(receipt.row_id) ?? [];
    if (typeof receipt.email === 'string' && receipt.email.trim()) emails.push(receipt.email.trim().toLowerCase());
    active.set(receipt.row_id, emails);
  }
  return active;
};

const idsSql = (ids: string[]) => ids.map((id) => `'${id.replaceAll("'", "''")}'`).join(',');

export const withdrawCommand = async ({ list, batch, from, yes, dryRun, preview }: {
  list: string; batch: number; from: string; yes: boolean; dryRun: boolean;
  preview: (value: { count: number; suppress: number; ids: string[] }) => void;
}) => {
  if (!Number.isSafeInteger(batch) || batch < 1) throw new Error('--since-batch needs a positive batch sequence.');
  const listDir = resolveListDir(list);
  const { config, errors } = readConfig(listDir);
  if (errors.length) throw new Error(`Invalid config: ${errors.join('; ')}`);
  if (!config.canary) throw new Error('Withdrawal requires a canary policy.');
  const steps = from ? withdrawalSteps(config, from) : [];
  const select = (db: ReturnType<typeof openListDb>) => {
    const sent = sentReceipts(listDir);
    if (!hasFactoryTable(db, 'canary_batches')) throw new Error(`No canary batch ${batch}.`);
    const anchor = db.prepare('SELECT config_sha,through_transition,verdict FROM canary_batches WHERE seq=?').get(batch) as
      { config_sha: string; through_transition: number; verdict: string | null } | undefined;
    if (!anchor || anchor.verdict === 'void') throw new Error(`No active canary batch ${batch}.`);
    const candidates = db.prepare(`
      SELECT t.record_id,r.launched_at,r.contact_email,r.email_primary,r.domain
      FROM stage_transitions t JOIN records r ON r._row_id=t.record_id
      WHERE t.stage IN ('@terminal','@canary_arrival') AND t.config_sha=? AND t.id>? GROUP BY t.record_id ORDER BY MIN(t.id)
    `).all(anchor.config_sha, anchor.through_transition) as Candidate[];
    const targets: Target[] = candidates.map((row) => {
      const wasSent = Boolean(row.launched_at || sent.has(row.record_id));
      const original = sent.get(row.record_id);
      const emails = [...new Set((original?.length ? original : [row.contact_email, row.email_primary])
        .map((email) => String(email || '').trim().toLowerCase()).filter(Boolean))];
      const identifiers = emails.length ? emails.map((value) => ({ value, type: 'email' }))
        : row.domain ? [{ value: row.domain, type: 'domain' }] : [];
      return { record_id: row.record_id, sent: wasSent, identifiers: wasSent ? identifiers : [] };
    });
    return { anchor, targets };
  };
  const read = openListDb({ listDir, readonly: true });
  const selected = (() => {
    try { return select(read); } finally { read.close(); }
  })();
  const ids = selected.targets.map(({ record_id }) => record_id);
  const suppress = selected.targets.filter((target) => target.sent);
  const plan = { count: ids.length, suppress: suppress.length, ids };
  preview(plan);
  if (dryRun) return { ...plan, dry_run: true, steps, config_sha: selected.anchor.config_sha };
  if (!yes) throw new Error('Withdrawal requires --yes after reviewing the selection.');
  if (!ids.length) return { ...plan, steps };
  const isolation = assertListAccessForMutation(listDir);
  if (filterRecordsForCanary(ids.map((_row_id) => ({ _row_id })), isolation).length !== ids.length) {
    throw new Error('Withdrawal extends beyond the active record allowlist.');
  }
  if (suppress.some((target) => !target.identifiers.length)) throw new Error('A sent record has no suppression identifier.');
  const db = openListDb({ listDir, readonly: false });
  try {
    ensureFactorySchema(db);
    const at = new Date().toISOString();
    db.transaction(() => {
      if (JSON.stringify(select(db)) !== JSON.stringify(selected)) throw new Error('Withdrawal selection changed; re-preview it.');
      ensureRecordColumns({ db, columns: [{ name: 'factory_withdrawn_batch', type: 'INTEGER' }, 'factory_withdrawn_at'] });
      for (const target of selected.targets) {
        db.prepare(`
          UPDATE records SET factory_withdrawn_batch=?,factory_withdrawn_at=?,
            suppressed=CASE WHEN ? THEN 1 ELSE suppressed END,
            suppressed_at=CASE WHEN ? AND COALESCE(suppressed_at,'')='' THEN ? ELSE suppressed_at END,
            disqualified_at=CASE WHEN COALESCE(disqualified_at,'')='' THEN ? ELSE disqualified_at END,
            disqualified_gate=CASE WHEN COALESCE(disqualified_at,'')='' THEN '@withdrawn' ELSE disqualified_gate END,
            disqualify_reason=CASE WHEN COALESCE(disqualified_at,'')='' THEN ? ELSE disqualify_reason END
          WHERE _row_id=?
        `).run(batch, at, Number(target.sent), Number(target.sent), at, at, `Canary withdrawal after batch ${batch}`, target.record_id);
        revokeQueuedDraftsForRecord({ db, record: { _row_id: target.record_id, disqualified_at: at, disqualified_gate: '@withdrawn' } });
      }
    }).immediate();
    if (suppress.length) {
      const globalDb = openGlobalSuppressionDb({ readonly: false });
      try {
        for (const target of suppress) for (const entry of target.identifiers) {
          applySuppression({ db, globalDb, entry: {
            ...buildSuppressionEntry({ value: entry.value, valueType: entry.type, reason: `canary_batch_${batch}`, source: 'withdraw' }),
            record_id: target.record_id,
          } });
        }
      } finally { globalDb.close(); }
    }
    const currentSent = sentReceipts(listDir);
    if (selected.targets.some(({ record_id, sent: wasSent }) => !wasSent && currentSent.has(record_id))) {
      throw new Error('A new sent receipt appeared; rows remain withdrawn. Re-preview to record suppression.');
    }
  } finally { db.close(); }
  const unsent = selected.targets.filter((target) => !target.sent);
  const recheck = from && unsent.length ? await runPipelineDataflow({
    listDir, where: `_row_id IN (${idsSql(unsent.map(({ record_id }) => record_id))})`,
    withdrawal: { batch, from },
  }) : null;
  return { ...plan, steps, config_sha: selected.anchor.config_sha, recheck };
};
