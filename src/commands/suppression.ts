import { randomUUID } from 'node:crypto';
import { resolveListDir } from '../orchestrator/runtime/paths.js';
import {
  addSuppression,
  openGlobalSuppressionDb,
  openListDb,
  revokeQueuedDraftsForSuppression,
} from '../orchestrator/runtime/db.js';
import { readJsonlRows, rowString } from './jsonl-input.js';

const DEFAULT_TYPE = 'email';
const DEFAULT_REASON = 'manual_suppress';
const DEFAULT_SOURCE = 'operator';

export type SuppressionEntry = {
  id: string;
  value: string;
  value_type: string;
  scope: string;
  reason: string;
  source: string;
  record_id: string;
  created_at: string;
};

export const buildSuppressionEntry = ({
  value,
  valueType = DEFAULT_TYPE,
  reason = DEFAULT_REASON,
  source = DEFAULT_SOURCE,
}: {
  value: string;
  valueType?: string;
  reason?: string;
  source?: string;
}): SuppressionEntry => ({
  id: randomUUID(),
  value: String(value || '').trim().toLowerCase(),
  value_type: String(valueType || DEFAULT_TYPE).trim().toLowerCase(),
  scope: 'global',
  reason: String(reason || DEFAULT_REASON),
  source: String(source || DEFAULT_SOURCE),
  record_id: '',
  created_at: new Date().toISOString(),
});

const findExactSuppression = ({ db, value, valueType }: { db: any; value: string; valueType: string }) => db.prepare(`
  SELECT entry_id FROM suppression
  WHERE (identifier_value = ? AND identifier_type = ?)
     OR (value = ? AND value_type = ?)
  LIMIT 1
`).get(value, valueType, value, valueType) as { entry_id?: string } | undefined;

/**
 * The list-DB half of one suppression: the registry row (with its compliance_log
 * audit row, written by addSuppression) and revocation of queued drafts to the
 * suppressed recipient. `skipExisting` makes it idempotent for bulk input: an
 * identifier already in the list registry gets no second row, but revocation
 * still runs (a no-op when nothing is queued).
 */
export const applyListSuppression = ({
  db,
  entry,
  skipExisting = false,
}: {
  db: any;
  entry: SuppressionEntry;
  skipExisting?: boolean;
}) => {
  const existing = skipExisting ? findExactSuppression({ db, value: entry.value, valueType: entry.value_type }) : undefined;
  if (!existing) addSuppression({ db, entry });
  const draftsRevoked = revokeQueuedDraftsForSuppression({
    db,
    value: entry.value,
    valueType: entry.value_type,
    reason: entry.reason,
  });
  return { written: !existing, existing_entry_id: String(existing?.entry_id || ''), drafts_revoked: draftsRevoked };
};

/** The global-registry half of one suppression. Same idempotency rule as the list half. */
export const applyGlobalSuppression = ({
  globalDb,
  entry,
  skipExisting = false,
}: {
  globalDb: any;
  entry: SuppressionEntry;
  skipExisting?: boolean;
}) => {
  const existing = skipExisting
    ? findExactSuppression({ db: globalDb, value: entry.value, valueType: entry.value_type })
    : undefined;
  if (!existing) addSuppression({ db: globalDb, entry });
  return { written: !existing };
};

type BulkSuppressResult = {
  line: number;
  status: 'suppressed' | 'already_suppressed' | 'valid' | 'invalid';
  type?: string;
  value?: string;
  reason?: string;
  entry_id?: string;
  list_written?: boolean;
  global_written?: boolean;
  drafts_revoked?: number;
  error?: string;
};

/**
 * `suppress <list> --file rows.jsonl`, rows `{type, value, reason}`. Each row has
 * the single-row command's semantics (list + global registry row, compliance
 * audit, queued-draft revocation). One list-DB open and transaction, one global
 * DB transaction. Every row is validated first: if any row is invalid nothing
 * is written. Re-running the same file is a no-op apart from re-checking drafts.
 */
export const suppressBulkCommand = ({ list, file, source = DEFAULT_SOURCE }: { list: string; file: string; source?: string }) => {
  const parsed = readJsonlRows({ file, command: 'suppress' });
  const results: BulkSuppressResult[] = parsed.map(({ line, row, error }) => {
    if (error) return { line, status: 'invalid', error };
    const value = rowString(row, 'value');
    const type = rowString(row, 'type');
    const reason = rowString(row, 'reason');
    if (value === null || type === null || reason === null) {
      return { line, status: 'invalid', error: 'type, value and reason must be strings.' };
    }
    if (!value) return { line, status: 'invalid', error: 'value is required.' };
    return {
      line,
      status: 'suppressed',
      type: (type || DEFAULT_TYPE).toLowerCase(),
      value: value.toLowerCase(),
      reason: reason || DEFAULT_REASON,
    };
  });
  const invalid = results.filter((result) => result.status === 'invalid');
  if (invalid.length > 0) {
    return {
      status: 'rejected',
      file,
      rows: results.length,
      invalid: invalid.length,
      note: 'No rows were written: fix the invalid rows and re-run (the command is idempotent).',
      results: results.map((result) => (result.status === 'invalid' ? result : { ...result, status: 'valid' })),
    };
  }

  const listDir = resolveListDir(list);
  const db = openListDb({ listDir, readonly: false });
  const globalDb = openGlobalSuppressionDb({ readonly: false });
  try {
    const entries = results.map((result) => buildSuppressionEntry({
      value: String(result.value),
      valueType: String(result.type),
      reason: String(result.reason),
      source,
    }));
    db.transaction(() => {
      entries.forEach((entry, index) => {
        const applied = applyListSuppression({ db, entry, skipExisting: true });
        Object.assign(results[index], {
          status: applied.written ? 'suppressed' : 'already_suppressed',
          entry_id: applied.written ? entry.id : applied.existing_entry_id,
          list_written: applied.written,
          drafts_revoked: applied.drafts_revoked,
        });
      });
    })();
    globalDb.transaction(() => {
      entries.forEach((entry, index) => {
        results[index].global_written = applyGlobalSuppression({ globalDb, entry, skipExisting: true }).written;
      });
    })();
    const count = (status: string) => results.filter((result) => result.status === status).length;
    return {
      status: 'applied',
      file,
      rows: results.length,
      suppressed: count('suppressed'),
      already_suppressed: count('already_suppressed'),
      global_written: results.filter((result) => result.global_written).length,
      drafts_revoked: results.reduce((sum, result) => sum + Number(result.drafts_revoked || 0), 0),
      results,
    };
  } finally {
    db.close();
    globalDb.close();
  }
};
