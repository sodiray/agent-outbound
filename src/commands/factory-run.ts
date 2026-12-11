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
    const ids = db.prepare(`
      SELECT DISTINCT r._row_id FROM stage_transitions t JOIN records r ON r._row_id=t.record_id
      WHERE t.stage='@terminal' AND t.config_sha=? AND ${inPlayWhere('r')}
        AND COALESCE(r.launched_at,'')='' AND r.sequence_status!='opted_out'
        AND COALESCE(r.review_flagged_at,'')=''
    `).all(digest) as Id[];
    return filterRecordsForCanary(ids, isolation).length;
  });
  const backlog = (attempted: Set<string>, count: number) => read((db) => {
    const terminal = hasFactoryTable(db, 'stage_transitions') ? `AND NOT EXISTS (
      SELECT 1 FROM stage_transitions t WHERE t.record_id=r._row_id AND t.stage='@terminal' AND t.config_sha=?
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
    return filterRecordsForCanary(rows.filter((row) => !attempted.has(row._row_id) && !isRecordCommitted(row)), isolation)
      .filter(({ _row_id }) => !hasUnapprovedPipelineReview({ db, recordId: _row_id, reviewIds }))
      .slice(0, count).map(({ _row_id }) => ({ _row_id }));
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
  const preflight = (status: Status, committed: number, estimate: number) => {
    const spend = status.sections.spend.rows[0];
    const share = money(spend.share_usd) ?? money(policy.daily_share_usd);
    if (share === null) return { code: 'spend_cap', detail: 'No lane spend share is configured.' };
    const walletRows = status.sections.wallets.rows;
    const freshAfter = Date.now() - policy.wallet_max_age_minutes * 60_000;
    const wallet = policy.wallets.find((name) => {
      const row = walletRows.find((candidate) => candidate.wallet === name);
      return !row || !Number.isFinite(Date.parse(String(row.observed_at))) || Date.parse(String(row.observed_at)) < freshAfter
        || (money(row.balance_usd) ?? -1) + 1e-9 < committed + estimate;
    });
    if (wallet) {
      const state = walletRows.find((row) => row.wallet === wallet)?.state;
      return { code: 'wallet_floor', detail: `Wallet "${wallet}" lacks a fresh balance covering the $${estimate.toFixed(4)} slice estimate and prior admissions.${typeof state === 'string' && state.startsWith('unreachable since ') ? ` ${state}.` : ''}` };
    }
    if (estimate + committed > runBudget + 1e-9) return { code: 'spend_cap', detail: `Slice estimate $${estimate.toFixed(4)} exceeds remaining run budget.` };
    if (estimate + committed + Number(spend.spent_usd) + Number(spend.reserved_usd) > share + 1e-9) {
      return { code: 'spend_cap', detail: `Slice estimate $${estimate.toFixed(4)} exceeds remaining lane share.` };
    }
    return null;
  };

  return withFactoryQueue(`lane:${listDir}`, () => withCommandEnvironment(commandEnv, async () => {
    assertFactoryRunning(listDir, config.canary);
    const finish = observeFactoryRun(listDir);
    try {
      const state = { ready: readyCount(), considered: 0, reserved: 0, slices: 0 };
      const attempted = new Set<string>();
      const complete = (reason: string, refusal?: { code: string; detail: string }) => {
        if (refusal) {
          line({ event: 'refusal', ...refusal });
          progress(`refused:${refusal.code} 1\n  ${refusal.detail}\n`);
        }
        line({ event: 'stop', reason, ...state });
        return { ...state, target: until, run_id: runId, stop: reason, logfile: log, exit: reason === 'target' ? 0 : 1 };
      };
      if (state.ready >= until) return complete('target');
      while (state.ready < until && state.considered < maxRows) {
        if (configDigest(listDir) !== digest) return complete('config_drift');
        const size = Math.min(policy.slice_rows, maxRows - state.considered, until - state.ready);
        const existing = backlog(attempted, size);
        const short = size - existing.length;
        const estimate = (short && isolation.mode === 'off' ? policy.source_max_usd : 0) + size * policy.row_max_usd;
        await refreshWalletObservations(listDir, policy.wallets);
        const preBoard = board(['spend', 'wallets', 'stalls']);
        if (preBoard.alerted) return complete('stall_or_andon');
        const admission = preflight(preBoard, state.reserved, estimate);
        if (admission) return complete('budget_preflight', admission);
        state.reserved += estimate;
        state.slices += 1;
        line({ event: 'admission', slice: state.slices, estimate_usd: estimate, rows: size });
        const sourced = short && isolation.mode === 'off' ? await runSourcing({ listDir, limit: short }) : null;
        const reportSlice = (pipeline: Awaited<ReturnType<typeof runPipelineDataflow>> | null, yields: YieldRow[] = []) => {
          const current = board();
          line({ event: 'slice', slice: state.slices, sourced: sourced?.inserted_total ?? 0, pipeline, board: current.sections, ...(yields.length ? { yield: yields } : {}), ...state });
          progress(`Slice ${state.slices}: ${state.ready}/${until} ready\n${statusMarkdown(current.sections)}`);
          for (const row of yields.filter((entry) => entry.flag === 'YIELD')) {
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
            const rows = read((db) => assessYield(db, listDir, config, window, pipeline.yield_sample));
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
        const current = reportSlice(pipeline, yields);
        const refusals = 'refusals' in pipeline ? pipeline.refusals : [];
        for (const { code, count, detail } of refusals) {
          line({ event: 'refusal', slice: state.slices, code, count, detail });
          progress(`refused:${code} ${count}\n  ${detail}\n`);
        }
        if (refusals.some(({ code }) => code !== 'review_hold') || ('errored' in pipeline && pipeline.errored)) return complete('refused');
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
    line({ event: 'stop', reason: 'error', detail: error.message });
    throw error;
  });
};
