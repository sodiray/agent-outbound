import { randomUUID } from 'node:crypto';
import { resolveListDir } from '../orchestrator/runtime/paths.js';
import {
  addSuppression,
  hasSuppression,
  insertComplianceLog,
  openGlobalSuppressionDb,
  openListDb,
  revokeQueuedDraftsForSuppression,
} from '../orchestrator/runtime/db.js';
import { AgentOutboundError } from '../orchestrator/runtime/contract.js';
import { readJsonlRows, rowString } from './jsonl-input.js';

const DEFAULT_TYPE = 'email';
const DEFAULT_REASON = 'manual_suppress';
const DEFAULT_SOURCE = 'operator';
const DEFAULT_UNSUPPRESS_REASON = 'manual_unsuppress';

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

const GLOB_HINT = 'a glob (`*` matches any run of characters, `?` one character); a plain string is an exact match';

/**
 * `unsuppress <list> --value V | --where-reason PATTERN [--type T] [--dry-run]`.
 * Removes matching rows from this list's suppression registry, plus the global
 * registry row each one was mirrored to (same entry_id) — never global rows
 * another list wrote. Each removal writes an `unsuppress` compliance_log row.
 *
 * Only rows the operator wrote (`source = operator`: `suppress`, `suppress
 * --file`) are removable by default. Rows written by the engine itself —
 * bounces, opt-out replies, forget requests, CRM do-not-contact — are reported
 * as protected unless `allSources` is set.
 */
export const unsuppressCommand = ({
  list,
  value = '',
  whereReason = '',
  valueType = '',
  dryRun = false,
  allSources = false,
  reason = DEFAULT_UNSUPPRESS_REASON,
}: {
  list: string;
  value?: string;
  whereReason?: string;
  valueType?: string;
  dryRun?: boolean;
  allSources?: boolean;
  reason?: string;
}) => {
  const normalizedValue = String(value || '').trim().toLowerCase();
  const reasonPattern = String(whereReason || '').trim();
  const normalizedType = String(valueType || '').trim().toLowerCase();
  if (!normalizedValue && !reasonPattern) {
    throw new AgentOutboundError({
      code: 'INVALID_ARGUMENT',
      message: 'unsuppress requires a selector: --value VALUE and/or --where-reason PATTERN.',
      hint: `--where-reason is ${GLOB_HINT}. Add --dry-run to preview the matching rows.`,
      retryable: false,
    });
  }

  const clauses: string[] = [];
  const params: string[] = [];
  if (normalizedValue) {
    clauses.push('(identifier_value = ? OR value = ?)');
    params.push(normalizedValue, normalizedValue);
  }
  if (reasonPattern) {
    clauses.push('reason GLOB ?');
    params.push(reasonPattern);
  }
  if (normalizedType) {
    clauses.push('(identifier_type = ? OR value_type = ?)');
    params.push(normalizedType, normalizedType);
  }

  const listDir = resolveListDir(list);
  const db = openListDb({ listDir, readonly: dryRun });
  try {
    const matched = db.prepare(`
      SELECT entry_id, identifier_value, identifier_type, value, value_type, scope, reason, source, row_id, created_at
      FROM suppression
      WHERE ${clauses.join(' AND ')}
      ORDER BY created_at ASC, entry_id ASC
    `).all(...params) as Array<Record<string, any>>;
    const view = (row: Record<string, any>) => ({
      entry_id: String(row.entry_id || ''),
      type: String(row.identifier_type || row.value_type || ''),
      value: String(row.identifier_value || row.value || ''),
      reason: String(row.reason || ''),
      source: String(row.source || ''),
      created_at: String(row.created_at || ''),
    });
    const removable = matched.filter((row) => allSources || String(row.source || '') === DEFAULT_SOURCE);
    const protectedRows = matched.filter((row) => !removable.includes(row));
    const selector = {
      ...(normalizedValue ? { value: normalizedValue } : {}),
      ...(reasonPattern ? { where_reason: reasonPattern } : {}),
      ...(normalizedType ? { type: normalizedType } : {}),
    };
    const protectedNote = protectedRows.length > 0
      ? `${protectedRows.length} matching row(s) were written by the engine (bounce, opt-out, forget, CRM, ...) and are protected; pass --all-sources to remove them too.`
      : undefined;
    if (dryRun) {
      return {
        status: 'dry_run',
        selector,
        matched: matched.length,
        would_remove: removable.length,
        protected: protectedRows.length,
        rows: removable.map(view),
        protected_rows: protectedRows.map(view),
        ...(protectedNote ? { note: protectedNote } : {}),
      };
    }

    const removedAt = new Date().toISOString();
    const auditReason = String(reason || DEFAULT_UNSUPPRESS_REASON);
    const deleteRow = db.prepare('DELETE FROM suppression WHERE entry_id = ?');
    db.transaction(() => {
      for (const row of removable) {
        deleteRow.run(row.entry_id);
        insertComplianceLog({
          db,
          entry: {
            record_id: String(row.row_id || ''),
            action: 'unsuppress',
            reason: auditReason,
            payload: {
              identifier: String(row.identifier_value || row.value || ''),
              identifier_type: String(row.identifier_type || row.value_type || ''),
              entry_id: String(row.entry_id || ''),
              suppressed_reason: String(row.reason || ''),
              suppressed_source: String(row.source || ''),
              suppressed_at: String(row.created_at || ''),
              scope: String(row.scope || ''),
              selector,
            },
            occurred_at: removedAt,
          },
        });
      }
    })();

    const globalRemoved = new Set<string>();
    // An identifier can stay suppressed after its row is removed: another row in
    // this list, another list's global row, or a domain entry still covers it.
    const stillSuppressed = new Set<string>();
    if (removable.length > 0) {
      const globalDb = openGlobalSuppressionDb({ readonly: false });
      try {
        const deleteGlobal = globalDb.prepare('DELETE FROM suppression WHERE entry_id = ?');
        globalDb.transaction(() => {
          for (const row of removable) {
            if (Number(deleteGlobal.run(row.entry_id)?.changes || 0) > 0) globalRemoved.add(String(row.entry_id));
          }
        })();
        for (const row of removable) {
          const identifier = { value: String(row.identifier_value || row.value || ''), valueType: String(row.identifier_type || row.value_type || '') };
          if (hasSuppression({ db, ...identifier }) || hasSuppression({ db: globalDb, ...identifier })) {
            stillSuppressed.add(String(row.entry_id));
          }
        }
      } finally {
        globalDb.close();
      }
    }

    return {
      status: removable.length > 0 ? 'unsuppressed' : 'noop',
      selector,
      matched: matched.length,
      removed: removable.length,
      global_removed: globalRemoved.size,
      still_suppressed: stillSuppressed.size,
      protected: protectedRows.length,
      rows: removable.map((row) => ({
        ...view(row),
        global_removed: globalRemoved.has(String(row.entry_id)),
        still_suppressed: stillSuppressed.has(String(row.entry_id)),
      })),
      protected_rows: protectedRows.map(view),
      note: [
        protectedNote,
        stillSuppressed.size > 0
          ? `${stillSuppressed.size} removed identifier(s) are still suppressed by another entry (another row here, another list's global row, or a domain entry); see rows[].still_suppressed.`
          : undefined,
        removable.length > 0 ? 'Drafts revoked by the original suppression stay revoked.' : undefined,
      ].filter(Boolean).join(' ') || undefined,
    };
  } finally {
    db.close();
  }
};
