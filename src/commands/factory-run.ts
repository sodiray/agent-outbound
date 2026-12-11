import { assessSliceToolFailures, readPendingToolOriginals, readRetryWindows, saveToolStops } from '../orchestrator/pipeline/factory-tool-errors.js';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { readConfig } from '../orchestrator/lib/config.js';
import { flattenPipelineSteps } from '../orchestrator/lib/subpipelines.js';
import { hasUnapprovedPipelineReview, runPipelineDataflow } from '../orchestrator/pipeline/dataflow.js';
import { assessYield, saveYieldSlice, yieldLine, type YieldRow } from '../orchestrator/pipeline/yield-contracts.js';
import { configDigest, hasFactoryTable, refusalCode } from '../orchestrator/pipeline/factory-line.js';
import { filterRecordsForCanary, assertListAccessForMutation } from '../orchestrator/policy/canary-isolation.js';
import { inPlayWhere, isRecordCommitted, openListDb } from '../orchestrator/runtime/db.js';
import { getLogsDir, resolveListDir } from '../orchestrator/runtime/paths.js';
import { withCommandEnvironment } from '../orchestrator/runtime/providers/command-process.js';
import { withFactoryQueue } from '../orchestrator/runtime/factory-queue.js';
import { runSourcing } from '../orchestrator/sourcing/runner.js';
import { assertFactoryRunning, statusCommand, statusMarkdown } from './factory-line.js';
import { observeFactoryRun, refreshWalletObservations } from './factory-observations.js';
import { estimateFactorySlice, factorySliceSpend } from './factory-budget.js';

type Id = { _row_id: string };
type Status = ReturnType<typeof statusCommand>;
const money = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const idsSql = (ids: Id[]) => ids.map(({ _row_id }) => `'${_row_id.replaceAll("'", "''")}'`).join(',');

export const factoryRunCommand = async ({ list, until, budget, maxRows, progress }: {
  list: string; until: number; budget: number; maxRows: number; progress: (text: string) => void;
}) => {
  if (!Number.isSafeInteger(until) || until < 1 || money(budget) === null ||
      !Number.isSafeInteger(maxRows) || maxRows < 1) {
    throw new Error('Use --until N ready --budget USD and a positive --max-rows if supplied.');
  }
  const listDir = resolveListDir(list);
  const { config, errors } = readConfig(listDir);
  if (errors.length) throw new Error(`Invalid config: ${errors.join('; ')}`);
  const policy = config.factory_run;
  if (!config.canary || !policy) throw new Error('--until requires canary and factory_run policy blocks.');
  const steps = flattenPipelineSteps(config);
  const stepIds = new Set(steps.map((step) => String(step.id)));
  const reviewIds = steps.filter(({ kind }) => kind === 'review').map(({ id }) => String(id));
  const contacts = new Set(policy.contact_steps);
  const contactParams = [...contacts];
  if ([...contacts].some((id) => !steps.some((step) => step.id === id))) throw new Error('Unknown factory_run contact step.');
  if (steps.some((step) => /^(?:send_|linkedin_connect$|action$|on_event$)/.test(String(step.kind || '')) || step.side_effecting === true)) {
    throw new Error('Bounded runs require a preparation-only pipeline.');
  }
  if (steps.some((step) => JSON.stringify(step.tool ?? {}).includes('"external_mutation"'))) {
    throw new Error('Bounded runs refuse an external-mutation tool.');
  }
  const isolation = assertListAccessForMutation(listDir);
  const digest = configDigest(listDir);
  const read = <T>(inspect: (db: ReturnType<typeof openListDb>) => T) => {
    const db = openListDb({ listDir, readonly: true });
    try { return inspect(db); } finally { db.close(); }
  };
  const readyCount = () => read((db) => {
    if (!hasFactoryTable(db, 'stage_transitions')) return 0;
    const cleared = hasFactoryTable(db, 'factory_clear_state')
      ? 'AND NOT EXISTS (SELECT 1 FROM factory_clear_state c WHERE c.record_id=r._row_id AND c.is_clear=0)' : '';
    const ids = db.prepare(`
      SELECT DISTINCT r._row_id FROM stage_transitions t JOIN records r ON r._row_id=t.record_id
      WHERE t.stage='@terminal' AND t.config_sha=? AND ${inPlayWhere('r')}
        AND COALESCE(r.launched_at,'')='' AND r.sequence_status!='opted_out'
        AND COALESCE(r.review_flagged_at,'')='' ${cleared}
    `).all(digest) as Id[];
    return filterRecordsForCanary(ids, isolation).length;
  });
  const backlog = (attempted: Set<string>, count: number) => read((db) => {
    const terminal = hasFactoryTable(db, 'stage_transitions') ? `AND NOT EXISTS (
      SELECT 1 FROM stage_transitions t WHERE t.record_id=r._row_id AND t.stage='@terminal' AND t.config_sha=?
        ${hasFactoryTable(db, 'factory_clear_state') ?
          'AND NOT EXISTS (SELECT 1 FROM factory_clear_state c WHERE c.record_id=r._row_id AND c.is_clear=0)' : ''}
    )` : '';
    const fenced = hasFactoryTable(db, 'refusals') ? `AND NOT EXISTS (
      SELECT 1 FROM refusals f WHERE f.record_id=r._row_id
        AND f.code IN ('monid_ack_pending','monid_lease_expired')
        AND NOT EXISTS (SELECT 1 FROM pipeline_events p WHERE p.record_id=r._row_id AND p.step_id=f.step_id
          AND p.passed=1 AND p.occurred_at>f.occurred_at)
    )` : '';
    const unknownOriginal = `AND NOT EXISTS (
      SELECT 1 FROM errored_events e WHERE e.record_id=r._row_id
        AND e.step_id IN (${contactParams.map(() => '?').join(',')})
        AND lower(e.error) NOT LIKE '%spend ledger: cap%'
        AND lower(e.error) NOT LIKE '%wallet guard:%'
        AND NOT EXISTS (
          SELECT 1 FROM pipeline_events p WHERE p.record_id=r._row_id AND p.step_id=e.step_id
            AND p.passed=1 AND p.occurred_at>e.occurred_at
        )
    )`;
    const rows = db.prepare(`
      SELECT r.* FROM records r WHERE ${inPlayWhere('r')} AND r.sequence_status!='opted_out'
        AND COALESCE(r.review_flagged_at,'')='' ${terminal} ${fenced} ${unknownOriginal}
      ORDER BY r.updated_at,r._row_id
    `).all(...(terminal ? [digest] : []), ...contactParams) as (Id & Record<string, unknown>)[];
    const asOf = new Date().toISOString();
    const cooling = new Set([...readRetryWindows(db, asOf, stepIds), ...readPendingToolOriginals(db, asOf, stepIds)]
      .map(({ record_id }) => record_id));
    return filterRecordsForCanary(rows.filter((row) => !attempted.has(row._row_id) && !cooling.has(row._row_id) && !isRecordCommitted(row)), isolation)
      .filter(({ _row_id }) => !hasUnapprovedPipelineReview({ db, recordId: _row_id, reviewIds }))
      .slice(0, count);
  });
  const board = (flags: string[] = []) => statusCommand({ list: listDir, all: false, flags, asOf: '', since: '1h', stage: '' });
  const runId = randomUUID();
  const useAgencyLedger = process.env.AGENCY_SPEND_LEDGER === '1';
  const existingTag = process.env.AGENCY_SPEND_RUN_TAG?.trim();
  const existingBudget = process.env.AGENCY_SPEND_RUN_BUDGET_USD?.trim();
  if (useAgencyLedger && (Boolean(existingTag) !== Boolean(existingBudget) || (existingBudget && money(Number(existingBudget)) === null))) {
    throw new Error('The existing spend-ledger run authority is incomplete or invalid.');
  }
  const runBudget = useAgencyLedger && existingBudget ? Math.min(budget, Number(existingBudget)) : budget;
  const commandEnv = useAgencyLedger ? {
    AGENCY_SPEND_LEDGER: '1',
    AGENCY_SPEND_RUN_TAG: existingTag || `ao-factory-${runId}`,
    AGENCY_SPEND_RUN_BUDGET_USD: String(runBudget),
  } : {};

  const logDir = getLogsDir(listDir);
  const log = join(logDir, `factory-run-${runId}.jsonl`);
  const line = (value: Record<string, unknown>) => {
    mkdirSync(logDir, { recursive: true });
    appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), ...value }) + '\n');
  };
  const lane = config.list?.name || listDir.split('/').at(-1) || listDir;
  const effectivePolicy = { ...policy, contact_steps: policy.contact_steps,
    default_row_estimate_usd: policy.default_row_estimate_usd ?? policy.row_max_usd ?? .10 };
  const estimateFor = (rows: (Id & Record<string, unknown>)[], additional = 0, sourceUsd = 0) =>
    read((db) => estimateFactorySlice({ db, listDir, lane, template: config.extends, steps, rows,
      additional, sourceUsd, policy: effectivePolicy }));
  const readSpend = (since: string) => read((db) => factorySliceSpend({
    db, listDir, lane, tag: commandEnv.AGENCY_SPEND_RUN_TAG, since,
  }));
  const preflight = (status: Status, accounted: ReturnType<typeof readSpend>, estimate: number) => {
    const spend = status.sections.spend.rows[0];
    const share = money(spend.share_usd) ?? money(policy.daily_share_usd);
    if (share === null) return { code: 'spend_cap', detail: 'No lane spend share is configured.' };
    const walletRows = status.sections.wallets.rows;
    const freshAfter = Date.now() - policy.wallet_max_age_minutes * 60_000;
    const wallet = policy.wallets.find((name) => {
      const row = walletRows.find((candidate) => candidate.wallet === name);
      const observed = Date.parse(String(row?.observed_at));
      if (!row || !Number.isFinite(observed) || observed < freshAfter) return true;
      const debits = accounted.items.filter((item) => (item.open || Date.parse(item.at) > observed)
        && (!item.provider || item.provider === name || item.provider.startsWith(name + ':')))
        .reduce((sum, item) => sum + item.usd, 0);
      return (money(row.balance_usd) ?? -1) + 1e-9 < debits + estimate;
    });
    if (wallet) {
      const state = walletRows.find((row) => row.wallet === wallet)?.state;
      return { code: 'wallet_floor', detail: `Wallet "${wallet}" lacks a fresh balance covering the $${estimate.toFixed(4)} slice estimate and unreflected charges.${typeof state === 'string' && state.startsWith('unreachable since ') ? ` ${state}.` : ''}` };
    }
    if (estimate + accounted.actual_usd + accounted.open_usd > runBudget + 1e-9) {
      return { code: 'spend_cap', detail: `Slice estimate $${estimate.toFixed(4)} exceeds remaining run budget.` };
    }
    if (estimate + Number(spend.spent_usd) + Number(spend.reserved_usd) > share + 1e-9) {
      return { code: 'spend_cap', detail: `Slice estimate $${estimate.toFixed(4)} exceeds remaining lane share.` };
    }
    return null;
  };

  return withFactoryQueue(`lane:${listDir}`, () => withCommandEnvironment(commandEnv, async () => {
    assertFactoryRunning(listDir, config.canary);
    const since = new Date().toISOString();
    const finish = observeFactoryRun(listDir);
    try {
      const state = { ready: readyCount(), considered: 0, reserved: 0, spent: 0, slices: 0 };
      const attempted = new Set<string>();
      const priorCategories = new Set<string>();
      const complete = (reason: string, refusal?: { code: string; detail: string }) => {
        if (refusal) {
          line({ event: 'refusal', ...refusal });
          progress(`refused:${refusal.code} 1\n  ${refusal.detail}\n`);
        }
        line({ event: 'stop', reason, exit: reason === 'target' ? 0 : 1, ...state });
        return { ...state, target: until, run_id: runId, stop: reason, logfile: log, exit: reason === 'target' ? 0 : 1 };
      };
      if (state.ready >= until) return complete('target');
      while (state.ready < until && state.considered < maxRows) {
        if (configDigest(listDir) !== digest) return complete('config_drift');
        const size = Math.min(policy.slice_rows, maxRows - state.considered, until - state.ready);
        const existing = backlog(attempted, size);
        const short = size - existing.length;
        const toSource = isolation.mode === 'off' ? short : 0;
        const estimate = estimateFor(existing, toSource, toSource ? policy.source_max_usd : 0);
        await refreshWalletObservations(listDir, policy.wallets);
        const preBoard = board(['spend', 'wallets', 'stalls']);
        if (preBoard.alerted) return complete('stall_or_andon');
        const accounted = readSpend(since);
        const admission = preflight(preBoard, accounted, estimate.estimate_usd);
        if (admission) return complete('budget_preflight', admission);
        Object.assign(state, { spent: accounted.actual_usd, reserved: accounted.open_usd });
        state.slices += 1;
        line({ event: 'admission', slice: state.slices, ...estimate, rows: existing.length + toSource });
        const sourced = short && isolation.mode === 'off' ? await runSourcing({ listDir, limit: short }) : null;
        const reportSlice = (pipeline: Awaited<ReturnType<typeof runPipelineDataflow>> | null, yields: YieldRow[] = [],
          deferred = { count: 0, categories: {} as Record<string, number> },
        ) => {
          const settled = readSpend(since);
          Object.assign(state, { spent: settled.actual_usd, reserved: settled.open_usd });
          line({ event: 'settlement', slice: state.slices, spent_usd: settled.actual_usd, open_usd: settled.open_usd });
          const current = board();
          const reasons = Object.entries(deferred.categories).map(([category, count]) =>
            count === deferred.count ? category : `${category}: ${count}`).join(', ');
          const suffix = deferred.count ? ` · deferred: ${deferred.count} (${reasons})` : '';
          const summary_line = `Slice ${state.slices}: ${state.ready}/${until} ready${suffix}`;
          line({ event: 'slice', slice: state.slices, sourced: sourced?.inserted_total ?? 0, target: until, pipeline, deferred,
            summary_line, board: current.sections, ...(yields.length ? { yield: yields } : {}), ...state });
          progress(`${summary_line}\n${statusMarkdown(current.sections)}`);
          for (const row of yields.filter((entry) => entry.flag !== null)) {
            const message = yieldLine(row);
            line({ event: 'yield', slice: state.slices, ...row, message });
            progress(`${message}\n`);
          }
          return current;
        };
        if (sourced?.status === 'partial') {
          const details = sourced.errors.map((error: unknown) => typeof error === 'string' ? error : JSON.stringify(error));
          for (const detail of details) {
            const code = refusalCode(detail);
            if (code) {
              line({ event: 'refusal', slice: state.slices, code, count: 1, detail });
              progress(`refused:${code} 1\n  ${detail}\n`);
            }
          }
          line({ event: 'source_partial', slice: state.slices, details });
          reportSlice(null);
          return complete('source_partial');
        }
        const scope = [...new Map([
          ...existing, ...(sourced?.inserted_ids ?? []).map((_row_id: string) => ({ _row_id })),
        ].map((row) => [row._row_id, row])).values()].slice(0, size);
        if (!scope.length) {
          reportSlice(null);
          return complete('exhausted');
        }
        if (sourced) {
          const exactRows = read((db) => db.prepare(`SELECT * FROM records WHERE _row_id IN (${idsSql(scope)})`)
            .all() as (Id & Record<string, unknown>)[]);
          const repriced = estimateFor(exactRows);
          const current = board(['spend', 'wallets', 'stalls']);
          if (current.alerted) return complete('stall_or_andon');
          const sourceCharges = readSpend(since);
          Object.assign(state, { spent: sourceCharges.actual_usd, reserved: sourceCharges.open_usd });
          const afterSourcing = preflight(current, sourceCharges, repriced.estimate_usd);
          line({ event: 'pipeline_admission', slice: state.slices, ...repriced, rows: exactRows.length, admitted: !afterSourcing });
          if (afterSourcing) return complete('budget_preflight', afterSourcing);
        }
        for (const row of scope) attempted.add(row._row_id);
        state.considered += scope.length;
        const yieldFrom = new Date().toISOString();
        const pipeline = await runPipelineDataflow({
          listDir, where: `_row_id IN (${idsSql(scope)})`,
          factoryAdmission: (stepId, execute) => contacts.has(stepId)
            ? withFactoryQueue('provider:contacts', execute, policy.contact_gap_ms) : execute(),
        });
        state.ready = readyCount();
        const yields = (() => {
          if (!('yield_sample' in pipeline) || !pipeline.yield_sample) return [];
          const window = { from: yieldFrom, through: new Date().toISOString() };
          try {
            const fresh = new Set(sourced?.inserted_ids ?? []);
          const sourceCount = scope.filter(({ _row_id }) => fresh.has(_row_id)).length;
          const batchSize = config.canary?.batch_size ?? 5;
          const rows = read((db) => assessYield(db, listDir, config, window, pipeline.yield_sample, batchSize, sourceCount));
            const db = openListDb({ listDir, readonly: false });
            try { saveYieldSlice(db, digest, window, rows); } finally { db.close(); }
            return rows;
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            line({ event: 'yield_unavailable', slice: state.slices, detail });
            progress(`Yield unavailable for slice ${state.slices}: ${detail}\n`);
            return [];
          }
        })();
        const errors = 'tool_failures' in pipeline ? pipeline.tool_failures ?? [] : [];
        const finding = assessSliceToolFailures(errors, 'records_in' in pipeline ? pipeline.records_in : scope.length, priorCategories);
        priorCategories.clear();
        for (const category of finding.categories) priorCategories.add(category);
        const current = reportSlice(pipeline, yields, finding.deferred);
        const refusals = 'refusals' in pipeline ? pipeline.refusals : [];
        for (const { code, count, detail } of refusals) {
          line({ event: 'refusal', slice: state.slices, code, count, detail });
          progress(`refused:${code} ${count}\n  ${detail}\n`);
        }
        if (refusals.some(({ code }) => code !== 'review_hold')) return complete('refused');
        if (finding.stops.length) {
          const db = openListDb({ listDir, readonly: false });
          try { saveToolStops(db, finding.stops, new Date().toISOString(), runId); } finally { db.close(); }
          for (const stop of finding.stops) {
            line({ event: 'refusal', slice: state.slices, code: 'tool_error', ...stop, detail: stop.sample });
            progress(`refused:tool_error ${stop.count} (${stop.step})\n  ${stop.sample}\n`);
          }
          return complete('tool_error');
        }
        if (current.alerted) return complete('stall_or_andon');
      }
      return complete(state.ready >= until ? 'target' : 'max_rows');
    } finally {
      finish();
    }
  })).catch((error: Error) => {
    const code = refusalCode(error.message);
    if (code) {
      line({ event: 'refusal', code, count: 1, detail: error.message });
      progress(`refused:${code} 1\n  ${error.message}\n`);
    }
    line({ event: 'stop', reason: 'error', exit: 1, detail: error.message });
    throw error;
  });
};
