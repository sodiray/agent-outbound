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

type SuppressionRow = Record<string, any> & { entry_id: string };

const findExactSuppression = ({ db, value, valueType }: { db: any; value: string; valueType: string }) => db.prepare(`
  SELECT * FROM suppression
  WHERE (identifier_value = ? AND identifier_type = ?)
     OR (value = ? AND value_type = ?)
  ORDER BY created_at ASC, entry_id ASC
  LIMIT 1
`).get(value, valueType, value, valueType) as SuppressionRow | undefined;

/** A list registry row as an addSuppression entry, keeping its entry_id and every field. */
const entryFromRow = (row: SuppressionRow) => ({
  entry_id: String(row.entry_id),
  id: String(row.id || row.entry_id),
  identifier_value: String(row.identifier_value || row.value || ''),
  identifier_type: String(row.identifier_type || row.value_type || ''),
  value: String(row.value || row.identifier_value || ''),
  value_type: String(row.value_type || row.identifier_type || ''),
  scope: String(row.scope || 'global'),
  reason: String(row.reason || ''),
  source: String(row.source || ''),
  row_id: String(row.row_id || ''),
  created_at: String(row.created_at || ''),
});

const rowFromEntry = (entry: SuppressionEntry): SuppressionRow => ({
  entry_id: entry.id,
  id: entry.id,
  identifier_value: entry.value,
  identifier_type: entry.value_type,
  value: entry.value,
  value_type: entry.value_type,
  scope: entry.scope,
  reason: entry.reason,
  source: entry.source,
  row_id: entry.record_id,
  created_at: entry.created_at,
});

/**
 * The list-DB half of one suppression: the registry row (with its compliance_log
 * audit row, written by addSuppression) and revocation of queued drafts to the
 * suppressed recipient. `skipExisting` makes it idempotent for bulk input: an
 * identifier already in the list registry gets no second row — its existing row
 * (and entry_id) is returned for mirroring — but revocation still runs (a no-op
 * when nothing is queued).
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
  const row = existing || rowFromEntry(entry);
  const draftsRevoked = revokeQueuedDraftsForSuppression({
    db,
    value: entry.value,
    valueType: entry.value_type,
    reason: entry.reason,
  });
  return { written: !existing, row, drafts_revoked: draftsRevoked };
};

/**
 * The list and global registries are separate SQLite files, so a suppression
 * cannot commit to both atomically. The list row is the source of truth; its
 * global mirror is the global row with the SAME entry_id, written from the list
 * row's own fields. Writing the mirror is idempotent (keyed by entry_id), so a
 * failed or interrupted global write is repaired by re-running the command or
 * by the reconcile every suppress runs, and `unsuppress` always finds the
 * mirror by entry_id.
 */
export const mirrorListSuppression = ({ globalDb, row }: { globalDb: any; row: SuppressionRow }): boolean => {
  const present = globalDb.prepare('SELECT 1 FROM suppression WHERE entry_id = ? LIMIT 1').get(String(row.entry_id));
  if (present) return false;
  addSuppression({ db: globalDb, entry: entryFromRow(row) });
  return true;
};

/**
 * Repair list rows declared global-scope that have no global mirror (a global
 * write that failed after the list write committed). Runs inside the caller's
 * global transaction; returns the repaired rows so the caller can audit them in
 * the list DB once the global commit succeeded.
 */
const repairMissingGlobalMirrors = ({ db, globalDb }: { db: any; globalDb: any }): SuppressionRow[] => {
  const rows = db.prepare("SELECT * FROM suppression WHERE scope = 'global' AND entry_id != ''").all() as SuppressionRow[];
  return rows.filter((row) => mirrorListSuppression({ globalDb, row }));
};

const auditRepairedMirrors = ({ db, repaired }: { db: any; repaired: SuppressionRow[] }) => {
  const at = new Date().toISOString();
  repaired.forEach((row) => insertComplianceLog({
    db,
    entry: {
      record_id: String(row.row_id || ''),
      action: 'suppress_mirror_repaired',
      reason: 'global_mirror_missing',
      payload: {
        entry_id: String(row.entry_id),
        identifier: String(row.identifier_value || row.value || ''),
        identifier_type: String(row.identifier_type || row.value_type || ''),
        suppressed_reason: String(row.reason || ''),
        suppressed_source: String(row.source || ''),
        suppressed_at: String(row.created_at || ''),
      },
      occurred_at: at,
    },
  }));
};

const globalMirrorFailure = (error: unknown, fields: Record<string, unknown>) => new AgentOutboundError({
  code: 'INTERNAL_ERROR',
  message: `The list suppression registry was updated, but writing the global mirror failed: ${String((error as Error)?.message || error)}`,
  hint: 'The list rows are committed and suppress this list now. Re-run the same command (it is idempotent) or any later `suppress` to write the missing global mirror rows.',
  retryable: true,
  fields,
});

/**
 * Mirror `rows` to the global registry and repair any other missing mirrors, in
 * one global transaction; audit repairs in the list DB after it commits.
 */
export const syncGlobalSuppressionMirrors = ({ db, globalDb, rows }: { db: any; globalDb: any; rows: SuppressionRow[] }) => {
  const outcome = globalDb.transaction(() => {
    const written = new Set<string>();
    rows.forEach((row) => { if (mirrorListSuppression({ globalDb, row })) written.add(String(row.entry_id)); });
    const repaired = repairMissingGlobalMirrors({ db, globalDb });
    return { written, repaired };
  })();
  auditRepairedMirrors({ db, repaired: outcome.repaired });
  return outcome;
};

const entryViewFromRow = (row: SuppressionRow): SuppressionEntry => ({
  id: String(row.entry_id),
  value: String(row.identifier_value || row.value || ''),
  value_type: String(row.identifier_type || row.value_type || ''),
  scope: String(row.scope || ''),
  reason: String(row.reason || ''),
  source: String(row.source || ''),
  record_id: String(row.row_id || ''),
  created_at: String(row.created_at || ''),
});

/**
 * One suppression end to end: list half, then its global mirror (plus repairs).
 * Like bulk mode, an identifier already in the list registry (any reason) is
 * not written again: its stored row is reused and mirrored by its own entry_id.
 * That is what makes re-running after a failed global write a repair rather
 * than a second suppression with a new id.
 */
export const applySuppression = ({ db, globalDb, entry }: { db: any; globalDb: any; entry: SuppressionEntry }) => {
  const applied = db.transaction(() => applyListSuppression({ db, entry, skipExisting: true }))();
  try {
    const { repaired } = syncGlobalSuppressionMirrors({ db, globalDb, rows: [applied.row] });
    return { entry: entryViewFromRow(applied.row), written: applied.written, mirrors_repaired: repaired.length };
  } catch (error) {
    throw globalMirrorFailure(error, { entry_id: String(applied.row.entry_id), list_written: true });
  }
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
 * audit, queued-draft revocation). One list-DB open and transaction, then one
 * global DB transaction (separate files: not atomic together — see
 * mirrorListSuppression). Every row is validated first: if any row is invalid
 * nothing is written. Re-running the same file is a no-op apart from
 * re-checking drafts, and it completes any global mirror a failed run left out.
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
    const listRows: SuppressionRow[] = [];
    db.transaction(() => {
      entries.forEach((entry, index) => {
        const applied = applyListSuppression({ db, entry, skipExisting: true });
        listRows[index] = applied.row;
        Object.assign(results[index], {
          status: applied.written ? 'suppressed' : 'already_suppressed',
          entry_id: String(applied.row.entry_id),
          list_written: applied.written,
          drafts_revoked: applied.drafts_revoked,
        });
      });
    })();
    let synced;
    try {
      synced = syncGlobalSuppressionMirrors({ db, globalDb, rows: listRows });
    } catch (error) {
      throw globalMirrorFailure(error, {
        file,
        rows: results.length,
        list_written: results.filter((result) => result.list_written).length,
      });
    }
    results.forEach((result) => { result.global_written = synced.written.has(String(result.entry_id)); });
    const count = (status: string) => results.filter((result) => result.status === status).length;
    return {
      status: 'applied',
      file,
      rows: results.length,
      suppressed: count('suppressed'),
      already_suppressed: count('already_suppressed'),
      global_written: results.filter((result) => result.global_written).length,
      mirrors_repaired: synced.repaired.length,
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
 * The global mirror is deleted before the list row (see the comment inline), so
 * a failure part-way is finished by re-running the same command.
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

    // Global mirror first, then the list row: the list row is the source of
    // truth, so if either half fails the list row survives, still suppresses
    // this list, and a re-run finds it and finishes. (Deleting the list row
    // first could orphan its global mirror where no later unsuppress can see it.)
    const globalRemoved = new Set<string>();
    // An identifier can stay suppressed after its row is removed: another row in
    // this list, another list's global row, or a domain entry still covers it.
    const stillSuppressed = new Set<string>();
    if (removable.length > 0) {
      const globalDb = openGlobalSuppressionDb({ readonly: false });
      try {
        const deleteGlobal = globalDb.prepare('DELETE FROM suppression WHERE entry_id = ?');
        try {
          globalDb.transaction(() => {
            for (const row of removable) {
              if (Number(deleteGlobal.run(row.entry_id)?.changes || 0) > 0) globalRemoved.add(String(row.entry_id));
            }
          })();
        } catch (error) {
          throw new AgentOutboundError({
            code: 'INTERNAL_ERROR',
            message: `Removing the global mirror rows failed; nothing was removed: ${String((error as Error)?.message || error)}`,
            hint: 'Re-run the same unsuppress command.',
            retryable: true,
            fields: { selector, matched: matched.length },
          });
        }

        const removedAt = new Date().toISOString();
        const auditReason = String(reason || DEFAULT_UNSUPPRESS_REASON);
        const deleteRow = db.prepare('DELETE FROM suppression WHERE entry_id = ?');
        const removeListRows = db.transaction(() => {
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
                  global_removed: globalRemoved.has(String(row.entry_id)),
                  selector,
                },
                occurred_at: removedAt,
              },
            });
          }
        });
        try {
          removeListRows();
        } catch (error) {
          throw new AgentOutboundError({
            code: 'INTERNAL_ERROR',
            message: `Removed ${globalRemoved.size} global mirror row(s), but removing the list rows failed: ${String((error as Error)?.message || error)}`,
            hint: 'The list rows are intact and still suppress this list. Re-run the same unsuppress command to finish; a `suppress` run before that restores their global mirrors.',
            retryable: true,
            fields: { selector, matched: matched.length, global_removed: globalRemoved.size },
          });
        }

        // A concurrent `suppress` reconcile between the two deletes would have
        // re-mirrored the then-present list rows; sweep their ids once more now
        // that the list rows are gone (idempotent: usually deletes nothing).
        try {
          for (const row of removable) {
            if (Number(deleteGlobal.run(row.entry_id)?.changes || 0) > 0) globalRemoved.add(String(row.entry_id));
          }
        } catch {
          // Best effort: the list rows are gone, so a leftover mirror is only
          // reachable by entry_id; it is reported via still_suppressed below.
        }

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
