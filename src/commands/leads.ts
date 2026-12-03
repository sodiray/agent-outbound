import { resolveListDir } from '../orchestrator/runtime/paths.js';
import { runPipelineDataflow } from '../orchestrator/pipeline/dataflow.js';
import { addSingleLead } from '../orchestrator/sourcing/single-lead.js';
import {
  clearFieldOverrides,
  FIELD_OVERRIDE_PROTECTED,
  getRecordById,
  insertFieldOverride,
  listFieldOverridesForRecord,
  openListDb,
  quoteIdentifier,
  reconcileFieldOverrides,
  resolveRecordRef,
} from '../orchestrator/runtime/db.js';
import { readJsonlRows, rowString } from './jsonl-input.js';
import { leadStatus } from '../orchestrator/runtime/status.js';
import { AgentOutboundError } from '../orchestrator/runtime/contract.js';

const sqlString = (value: string) => `'${String(value || '').replace(/'/g, "''")}'`;

export const leadAddCommand = async ({
  list,
  name,
  near = '',
  query = '',
  run = false,
  dryRun = false,
  max = 5,
}: {
  list: string;
  name: string;
  near?: string;
  query?: string;
  run?: boolean;
  dryRun?: boolean;
  max?: number;
}) => {
  const listDir = resolveListDir(list);
  const intake = await addSingleLead({
    listDir,
    name,
    near,
    query,
    max,
    dryRun,
  });
  const rowId = String(intake.record?.row_id || '').trim();
  const where = rowId ? `_row_id = ${sqlString(rowId)}` : '';
  const pipelineRun = async () => {
    if (!run || dryRun || !rowId) return null;
    const pipeline = await runPipelineDataflow({ listDir, where });
    return {
      where,
      pipeline,
    };
  };

  return {
    ...intake,
    run: await pipelineRun(),
  };
};

const fieldOverrideView = (row: any) => ({
  id: String(row.id || ''),
  field: String(row.field || ''),
  value: row.value === null || row.value === undefined ? null : String(row.value),
  reason: String(row.reason || ''),
  created_by: String(row.created_by || ''),
  created_at: String(row.created_at || ''),
  ...(String(row.cleared_at || '').trim() ? { cleared_at: String(row.cleared_at), cleared_by: String(row.cleared_by || '') } : {}),
});

const LEAD_SET_NOTE = 'This field is now human-owned: enrichment and scoring reruns will not change it. Use `lead unset` to release it.';

const fieldValueOrNull = (value: unknown) => (value === null || value === undefined ? null : String(value));

// The validation `insertFieldOverride` applies, run up front so a bulk batch can
// reject every bad row before writing any.
const fieldSetError = ({ db, field }: { db: any; field: string }): string => {
  const fieldName = String(field || '').trim();
  if (!fieldName) return 'field is required.';
  if (FIELD_OVERRIDE_PROTECTED.has(fieldName)) {
    return `Field "${fieldName}" cannot be manually overridden — it is owned by the pipeline. Use the matching command (override drop/keep, suppress) instead.`;
  }
  const exists = db.prepare('SELECT 1 FROM pragma_table_info(\'records\') WHERE name = ?').get(fieldName);
  if (!exists) return `Unknown record field "${fieldName}". Run \`schema <list> --table records\` to see available columns.`;
  return '';
};

// Manually set a record field ("the decision maker is Teresa"). The value is
// written immediately AND registered as an active field override, so pipeline
// and scoring reruns re-assert it instead of clobbering it.
export const leadSetCommand = ({ list, ref, field, value, reason = '', createdBy = '', file = '' }: { list: string; ref: string; field: string; value: string; reason?: string; createdBy?: string; file?: string }) => {
  if (String(file || '').trim()) return leadSetBulkCommand({ list, file, createdBy });
  if (!String(field || '').trim()) throw new AgentOutboundError({ code: 'INVALID_ARGUMENT', message: 'lead set requires --field FIELD.', retryable: false });
  if (value === undefined) throw new AgentOutboundError({ code: 'INVALID_ARGUMENT', message: 'lead set requires --value VALUE.', retryable: false });
  const listDir = resolveListDir(list);
  const db = openListDb({ listDir, readonly: false });
  try {
    const record = resolveRecordRef({ db, ref });
    const recordId = String(record._row_id);
    const previous = record[String(field).trim()];
    const override = insertFieldOverride({ db, recordId, field, value, reason, createdBy });
    reconcileFieldOverrides({ db });
    const after = getRecordById({ db, id: recordId });
    return {
      status: 'field_set',
      record: { row_id: recordId, business_name: String(record.business_name || '') },
      field: override.field,
      previous_value: fieldValueOrNull(previous),
      value: override.value,
      reason: override.reason,
      lead_status: leadStatus(after),
      note: LEAD_SET_NOTE,
    };
  } finally {
    db.close();
  }
};

type BulkLeadSetResult = {
  line: number;
  status: 'field_set' | 'unchanged' | 'superseded_in_batch' | 'valid' | 'invalid' | 'failed';
  ref?: string;
  row_id?: string;
  business_name?: string;
  field?: string;
  previous_value?: string | null;
  value?: string | null;
  reason?: string;
  override_id?: string;
  error?: string;
};

/**
 * `lead set <list> --file rows.jsonl`, rows `{ref, field, value, reason}` (optional
 * `by`, else the --by flag). Each row has the single-row command's semantics: an
 * active field override (superseding the previous one, which stays as history)
 * stamped onto the record. One open, one transaction, one override reconcile.
 * Every row is validated first; if any row is invalid — or any write fails —
 * nothing is written. The file is desired state: when several rows set the same
 * record field, the last one wins and the earlier ones are `superseded_in_batch`
 * (not written). A row whose active override already holds the same value,
 * reason and author is `unchanged`, so re-running a file is a no-op.
 */
export const leadSetBulkCommand = ({ list, file, createdBy = '' }: { list: string; file: string; createdBy?: string }) => {
  const parsed = readJsonlRows({ file, command: 'lead set' });
  const listDir = resolveListDir(list);
  const db = openListDb({ listDir, readonly: false });
  try {
    const authors: string[] = [];
    const byRowIdStatement = db.prepare('SELECT * FROM records WHERE _row_id = ?');
    const byRowId = { get: (ref: string) => (ref ? byRowIdStatement.get(ref) : undefined) };
    const results: BulkLeadSetResult[] = parsed.map(({ line, row, error }, index) => {
      if (error) return { line, status: 'invalid', error };
      const ref = rowString(row, 'ref');
      const field = rowString(row, 'field');
      const reason = rowString(row, 'reason');
      const by = rowString(row, 'by');
      const rawValue = row?.value;
      if (ref === null || field === null || reason === null || by === null) {
        return { line, status: 'invalid', error: 'ref, field, reason and by must be strings.' };
      }
      if (rawValue === undefined || rawValue === null || typeof rawValue === 'object') {
        return { line, status: 'invalid', ref, field, error: 'value is required and must be a string, number or boolean.' };
      }
      const fieldError = fieldSetError({ db, field });
      if (fieldError) return { line, status: 'invalid', ref, field, error: fieldError };
      let record;
      try {
        // A row id resolves by primary key; anything else goes through the
        // single-row resolver (id, then exact and partial business name).
        record = byRowId.get(ref) || resolveRecordRef({ db, ref });
      } catch (refError) {
        return { line, status: 'invalid', ref, field, error: String((refError as Error)?.message || refError) };
      }
      authors[index] = by || String(createdBy || '');
      return {
        line,
        status: 'field_set',
        ref,
        row_id: String(record._row_id),
        business_name: String(record.business_name || ''),
        field,
        value: String(rawValue),
        reason,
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

    const lastRowFor = new Map<string, number>();
    results.forEach((result, index) => lastRowFor.set(`${result.row_id}\u0000${result.field}`, index));
    let failedAt = -1;
    try {
      db.transaction(() => {
        results.forEach((result, index) => {
          if (lastRowFor.get(`${result.row_id}\u0000${result.field}`) !== index) {
            result.status = 'superseded_in_batch';
            return;
          }
          failedAt = index;
          const recordId = String(result.row_id);
          const field = String(result.field);
          const author = authors[index];
          const active = listFieldOverridesForRecord({ db, recordId })
            .find((override: any) => String(override.field) === field);
          result.previous_value = fieldValueOrNull(
            db.prepare(`SELECT ${quoteIdentifier(field)} AS value FROM records WHERE _row_id = ?`).get(recordId)?.value,
          );
          if (
            active
            && fieldValueOrNull(active.value) === result.value
            && String(active.reason || '') === String(result.reason || '')
            && String(active.created_by || '') === author
          ) {
            result.status = 'unchanged';
            result.override_id = String(active.id || '');
            return;
          }
          const override = insertFieldOverride({ db, recordId, field, value: result.value, reason: result.reason, createdBy: author });
          result.override_id = override.id;
        });
        failedAt = -1;
        reconcileFieldOverrides({ db });
      })();
    } catch (writeError) {
      if (failedAt >= 0) {
        results[failedAt].status = 'failed';
        results[failedAt].error = String((writeError as Error)?.message || writeError);
      }
      return {
        status: 'rejected',
        file,
        rows: results.length,
        failed: 1,
        error: String((writeError as Error)?.message || writeError),
        note: 'The batch was rolled back: no rows were written.',
        results: failedAt >= 0 ? [results[failedAt]] : [],
      };
    }
    const count = (status: string) => results.filter((result) => result.status === status).length;
    return {
      status: 'applied',
      file,
      rows: results.length,
      field_set: count('field_set'),
      unchanged: count('unchanged'),
      superseded_in_batch: count('superseded_in_batch'),
      note: LEAD_SET_NOTE,
      results,
    };
  } finally {
    db.close();
  }
};

export const leadUnsetCommand = ({ list, ref, field = null, clearedBy = '' }: { list: string; ref: string; field?: string | null; clearedBy?: string }) => {
  const listDir = resolveListDir(list);
  const db = openListDb({ listDir, readonly: false });
  try {
    const record = resolveRecordRef({ db, ref });
    const cleared = clearFieldOverrides({ db, recordId: String(record._row_id), field, clearedBy });
    if (cleared.length === 0) {
      return { status: 'noop', record: { row_id: String(record._row_id), business_name: String(record.business_name || '') }, note: 'No matching active field overrides to clear.' };
    }
    return {
      status: 'field_overrides_cleared',
      record: { row_id: String(record._row_id), business_name: String(record.business_name || '') },
      cleared: cleared.map(fieldOverrideView),
      note: 'Released fields keep their current values but the pipeline may overwrite them on the next run.',
    };
  } finally {
    db.close();
  }
};

export const leadOverridesCommand = ({ list, ref }: { list: string; ref: string }) => {
  const listDir = resolveListDir(list);
  const db = openListDb({ listDir, readonly: true });
  try {
    const record = resolveRecordRef({ db, ref });
    const recordId = String(record._row_id);
    return {
      record: { row_id: recordId, business_name: String(record.business_name || '') },
      lead_status: leadStatus(record),
      active: listFieldOverridesForRecord({ db, recordId }).map(fieldOverrideView),
      history: listFieldOverridesForRecord({ db, recordId, includeCleared: true }).map(fieldOverrideView),
    };
  } finally {
    db.close();
  }
};
