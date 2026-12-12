import { assessSliceToolFailures, contactRetryMs, readPendingToolOriginals, readNoMailboxHolds, readRetryWindows, readTransportCooldowns, saveToolStops } from '../orchestrator/pipeline/factory-tool-errors.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { withSingleToolAttempt } from '../orchestrator/lib/provider-retry.js';
import { readConfig } from '../orchestrator/lib/config.js';
import { factoryPreparation } from '../orchestrator/pipeline/factory-preparation.js';
import { hasUnapprovedPipelineReview, runPipelineDataflow } from '../orchestrator/pipeline/dataflow.js';
import { assessYield, saveYieldSlice, yieldLine, type YieldRow } from '../orchestrator/pipeline/yield-contracts.js';
import { baselineFactoryClears, configDigest, ensureFactorySchema, hasFactoryTable, isLaneRefusal, persistRefusal, refusalCode, type RefusalCode } from '../orchestrator/pipeline/factory-line.js';
import { filterRecordsForCanary, assertListAccessForMutation } from '../orchestrator/policy/canary-isolation.js';
import { committedWhere, inPlayWhere, openListDb } from '../orchestrator/runtime/db.js';
import { getLogsDir, resolveListDir } from '../orchestrator/runtime/paths.js';
import { withCommandEnvironment } from '../orchestrator/runtime/providers/command-process.js';
import { contactQueue, contactQueueWait, verificationQueue, withFactoryQueue } from '../orchestrator/runtime/factory-queue.js';
import { runSourcing } from '../orchestrator/sourcing/runner.js';
import { assertFactoryRunning, statusCommand } from './factory-line.js';
import { deriveStations } from './factory-history.js';
import { observeFactoryRun, refreshWalletObservations } from './factory-observations.js';
import { factoryDiscovery } from './factory-discovery.js';
import { factoryVerification } from './factory-verification.js';
import { estimateFactorySlice, factorySliceSpend } from './factory-budget.js';

type Id = { _row_id: string };
type Status = ReturnType<typeof statusCommand>;
export type RunSupervision = {
  walletInterval: number;
  acquire: () => Promise<void>;
  release: () => Promise<void>;
  checkpoint: () => { reason: string; detail: string } | null;
  slice: (ready: number) => void;
  waitForWallet: (detail: string) => Promise<void>;
  walletReady: () => void;
  waitForProvider: (detail: string) => Promise<void>;
  providerReady: () => void;
};
type RunRefusal = { code: RefusalCode; detail: string };
const money = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const idsSql = (ids: Id[]) => ids.map(({ _row_id }) => `'${_row_id.replaceAll("'", "''")}'`).join(',');
const inScope = `${inPlayWhere('r')} AND NOT COALESCE(${committedWhere('r')},0) AND COALESCE(r.review_flagged_at,'')=''`;
const clearWhere = (db: ReturnType<typeof openListDb>) => {
  if (hasFactoryTable(db, 'factory_clear_state')) return `EXISTS (
    SELECT 1 FROM factory_clear_state c WHERE c.record_id=r._row_id AND c.is_clear=1)`;
  if (hasFactoryTable(db, 'stage_transitions')) return `EXISTS (
    SELECT 1 FROM stage_transitions t WHERE t.record_id=r._row_id AND t.stage='@terminal')`;
  return '0';
};

export const factoryRunCommand = async ({ list, until, budget, maxRows, where = '', progress, supervision }: {
  list: string; until: number; budget: number; maxRows: number; where?: string; progress: (text: string) => void; supervision?: RunSupervision;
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
  const { steps, ...preparation } = factoryPreparation(config);
  const stepIds = new Set(steps.map((step) => String(step.id)));
  const orderedSteps = steps.map((step) => ({ id: String(step.id), on_fail: String(step.on_fail ?? '') }));
  const stationOrder = new Map(orderedSteps.map(({ id }, rank) => [id, rank]));
  const reviewIds = steps.filter(({ kind }) => kind === 'review').map(({ id }) => String(id));
  const contacts = new Set(policy.contact_steps);
  const contactParams = [...contacts];
  const ordinaryDiscovery = !policy.contact_gap_ms && (process.env.AGENCY_MONID_TRANSPORT ?? 'http') === 'http'
    && !process.env.AGENCY_MONID_RECOVERY_DIR && !process.env.AGENCY_RATE_LIMIT_CONFIG;
  const discovery = ordinaryDiscovery ? await factoryDiscovery(listDir,steps) : null;
  const priority = discovery?.priority;
  const transportSteps = discovery?.transportSteps ?? new Set<string>();
  const verifier = factoryVerification(listDir,steps,contacts);
  if ([...contacts].some((id) => !steps.some((step) => step.id === id))) throw new Error('Unknown factory_run contact step.');
  const isolation = assertListAccessForMutation(listDir);
  const filter = where.trim();
  const canSource = !filter && isolation.mode === 'off' && Boolean(config.source?.searches?.length || config.source?.strategies?.length);
  const digest = configDigest(listDir);
  const read = <T>(inspect: (db: ReturnType<typeof openListDb>) => T) => {
    const db = openListDb({ listDir, readonly: true });
    try { return inspect(db); } finally { db.close(); }
  };
  const startSnapshot = () => read((db) => db.transaction(() => ({
    ready: filterRecordsForCanary(db.prepare(`
      SELECT r._row_id FROM records r WHERE ${inScope} AND ${clearWhere(db)}
    `).all() as Id[], isolation).length,
    through: hasFactoryTable(db, 'stage_transitions')
      ? (db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM stage_transitions').get() as { id: number }).id : 0,
  }))());
  const backlog = (attempted: Set<string>, count: number, cohort: Set<string> | null, queued: Map<string, number>) => read((db) => {
    const sealedSteps = [...transportSteps].map((step) => `'${step.replaceAll("'", "''")}'`).join(',') || 'NULL';
    const transportEvidence = (source: string) => `AND NOT EXISTS (
      SELECT 1 FROM pipeline_events t WHERE t.record_id=${source}.record_id AND t.step_id=${source}.step_id
      AND t.step_id IN (${sealedSteps})
      AND (t.reason='deferred:tool_error:provider_transport' OR t.reason GLOB 'deferred:tool_error:provider_transport:*')
      AND t.occurred_at>=${source}.occurred_at)`;
    const fenced = hasFactoryTable(db, 'refusals') ? `AND NOT EXISTS (
      SELECT 1 FROM refusals f WHERE f.record_id=r._row_id
        AND f.code IN ('monid_ack_pending','monid_lease_expired')
        ${transportEvidence('f')}
        AND NOT EXISTS (SELECT 1 FROM pipeline_events p WHERE p.record_id=r._row_id AND p.step_id=f.step_id
          AND p.passed=1 AND p.occurred_at>f.occurred_at)
    )` : '';
    const unknownOriginal = `AND NOT EXISTS (
      SELECT 1 FROM errored_events e WHERE e.record_id=r._row_id
        AND e.step_id IN (${contactParams.map(() => '?').join(',')})
        AND lower(e.error) NOT LIKE '%spend ledger: cap%'
        AND lower(e.error) NOT LIKE '%wallet guard:%'
        ${transportEvidence('e')}
        AND NOT EXISTS (
          SELECT 1 FROM pipeline_events p WHERE p.record_id=r._row_id AND p.step_id=e.step_id
            AND p.passed=1 AND p.occurred_at>e.occurred_at
        )
    )`;
    const rows = db.prepare(`
      SELECT r.* FROM records r WHERE ${inScope} AND NOT (${clearWhere(db)}) ${fenced} ${unknownOriginal}
      ORDER BY r.updated_at,r._row_id
    `).all(...contactParams) as (Id & Record<string, unknown>)[];
    const asOf = new Date().toISOString();
    const transportRows = readTransportCooldowns(db,asOf);
    const mailboxHolds = readNoMailboxHolds(db,asOf);
    const recoverable = new Set(transportRows.filter(({ step_id, wake_at }) => transportSteps.has(step_id) && wake_at <= asOf)
      .map(({ record_id, step_id }) => JSON.stringify([record_id,step_id])));
    const cooling = new Set([...readRetryWindows(db, asOf, stepIds), ...readPendingToolOriginals(db, asOf, stepIds)]
      .filter(({ record_id, step_id }) => !recoverable.has(JSON.stringify([record_id,step_id])))
      .concat(mailboxHolds)
      .map(({ record_id }) => record_id));
    const candidates = filterRecordsForCanary(rows.filter((row) => (!cohort || cohort.has(row._row_id)) && !attempted.has(row._row_id) && !cooling.has(row._row_id)), isolation)
      .filter(({ _row_id }) => !hasUnapprovedPipelineReview({ db, recordId: _row_id, reviewIds }));
    if (candidates.length < 2) return candidates;
    const scope = new Set(candidates.map(({ _row_id }) => _row_id));
    const rank = new Map<string, number>();
    const admitStation = ({ record_id, stage }: { record_id: string; stage: string }) => {
      const index = stationOrder.get(stage);
      if (index !== undefined && scope.has(record_id)) rank.set(record_id, Math.max(index, rank.get(record_id) ?? -1));
    };
    for (const station of deriveStations(db, orderedSteps, asOf, new Set(), scope)) {
      if (station.outcome === 'passed' || station.left_at === null) admitStation(station);
    }
    if (hasFactoryTable(db, 'stage_transitions')) {
      const observed = db.prepare(`
        SELECT DISTINCT record_id,stage FROM stage_transitions WHERE outcome='passed' OR left_at IS NULL
      `).iterate() as Iterable<{ record_id: string; stage: string }>;
      for (const station of observed) admitStation(station);
    }
    const contactRank = priority ? stationOrder.get(priority.step) : undefined;
    const scores = new Map(candidates.map((row) => {
      const progress = rank.get(row._row_id) ?? -1;
      const score = contactRank !== undefined && progress >= contactRank-1 && progress <= contactRank
        ? priority?.score(row) : null;
      return [row._row_id, { phase:Number.isFinite(score) ? contactRank! : progress, score:score ?? 0 }];
    }));
    const order = (id: string) => scores.get(id)!;
    return candidates.sort((a, b) => Number(queued.has(a._row_id)) - Number(queued.has(b._row_id))
      || order(b._row_id).phase - order(a._row_id).phase
      || order(b._row_id).score - order(a._row_id).score).slice(0, count);
  });
  const scopeArrivals = (scope: Id[], through: number) => read((db) => {
    if (!hasFactoryTable(db, 'stage_transitions')) return [];
    return db.prepare(`
      SELECT DISTINCT r._row_id FROM stage_transitions t JOIN records r ON r._row_id=t.record_id
      WHERE t.id>? AND t.stage='@canary_arrival' AND t.record_id IN (${idsSql(scope)}) AND ${inScope}
    `).all(through) as Id[];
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
  const preflight = (status: Status, accounted: ReturnType<typeof readSpend>, estimate: number): { code: RefusalCode; detail: string } | null => {
    const spend = status.sections.spend.rows[0];
    const share = money(spend.share_usd) ?? money(policy.daily_share_usd);
    if (share === null) return { code: 'spend_cap', detail: 'No lane spend share is configured.' };
    const runOver = estimate + accounted.actual_usd + accounted.open_usd > runBudget + 1e-9;
    const shareOver = estimate + Number(spend.spent_usd) + Number(spend.reserved_usd) > share + 1e-9;
    if (supervision && (runOver || shareOver)) {
      return { code:'spend_cap', detail:`Slice estimate $${estimate.toFixed(4)} exceeds remaining ${runOver ? 'run budget' : 'lane share'}.` };
    }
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
    if (runOver) {
      return { code: 'spend_cap', detail: `Slice estimate $${estimate.toFixed(4)} exceeds remaining run budget.` };
    }
    if (shareOver) {
      return { code: 'spend_cap', detail: `Slice estimate $${estimate.toFixed(4)} exceeds remaining lane share.` };
    }
    return null;
  };

  const execute = () => withCommandEnvironment(commandEnv, async () => {
    assertFactoryRunning(listDir, config.canary);
    const readCohort = () => filter ? read((db) => new Set(filterRecordsForCanary(db.prepare(
      `SELECT records._row_id FROM records WHERE (${filter})`,
    ).all() as Id[], isolation).map(({ _row_id }) => _row_id))) : null;
    const selection = { cohort:readCohort() };
    const cohortReceipt = () => selection.cohort ? { where:filter,count:selection.cohort.size } : null;
    const cohortLine = () => selection.cohort
      ? ` · cohort: ${filter.replaceAll('\n', '\\n').replaceAll('\r', '\\r')} (${selection.cohort.size})` : '';
    const since = new Date().toISOString();
    const observation: { current?: ReturnType<typeof observeFactoryRun> } = { current:observeFactoryRun(listDir,runId) };
    const watchdog = setInterval(() => {
      try { observation.current?.stall(); }
      catch (error) {
        if (!/^SQLITE_(?:BUSY|LOCKED)/.test(String((error as {code?: string})?.code))) {
          line({ event:'stall_check_unavailable', detail:String(error) });
        }
      }
    },5_000).unref();
    try {
      const db = openListDb({ listDir, readonly: false });
      try {
        ensureFactorySchema(db);
        const baseline = baselineFactoryClears({ db, listDir, config, now: since });
        if (baseline.baseline.length) line({ event: 'baseline', ...baseline });
      } finally { db.close(); }
      const snapshot = startSnapshot();
      const state = { ready: 0, already_ready: snapshot.ready, considered: 0, reserved: 0, spent: 0, slices: 0 };
      if (preparation.dormant_actions.length) progress(`Dormant outbound actions: ${preparation.dormant_actions.join(', ')}\n`);
      line({ event: 'start', preparation, target: until, already_ready: snapshot.ready, ...(selection.cohort ? { cohort:cohortReceipt() } : {}) });
      const attempted = new Set<string>();
      const priorCategories = new Set<string>();
      const contactRetries = new Map<string, number>();
      const recordRefusal = (refusal: RunRefusal) => {
        line({ event: 'refusal', scope: 'lane', ...refusal });
        const db = openListDb({ listDir, readonly: false });
        try { persistRefusal(db, '', '', refusal.code, refusal.detail, new Date().toISOString(), runId); }
        finally { db.close(); }
        progress(`refused:${refusal.code} 1\n  ${refusal.detail}\n`);
      };
      const complete = (reason: string, refusal?: RunRefusal, detail = refusal?.detail) => {
        if (refusal) recordRefusal(refusal);
        if (reason === 'no_candidates') {
          if (!state.slices) progress(`+0 ready this run (${state.ready}/${until}) · ${state.already_ready} already ready\n`);
          progress(`Nothing to do: no eligible candidates remain.${cohortLine()}\n`);
        }
        const exit = reason === 'target' || reason === 'no_candidates' ? 0 : 1;
        line({ event: 'stop', reason, detail, exit, ...state });
        return { ...state, preparation, target: until, run_id: runId, stop: reason, detail, refusal_code: refusal?.code, logfile: log, exit };
      };
      const checkpoint = () => configDigest(listDir) !== digest
        ? { reason:'config_drift', detail:'The lane config changed during the run.' } : supervision?.checkpoint() ?? null;
      const admit = async (estimate: number) => {
        const waiting = { active:false };
        for (;;) {
          const interrupt = checkpoint();
          if (interrupt) return { stopped:complete(interrupt.reason, undefined, interrupt.detail) };
          await refreshWalletObservations(listDir,policy.wallets,undefined,undefined,
            waiting.active ? supervision?.walletInterval : undefined);
          const afterObservation = supervision?.checkpoint();
          if (afterObservation) return { stopped:complete(afterObservation.reason,undefined,afterObservation.detail) };
          const activeBoard = board(['spend','wallets','stalls']);
          if (!waiting.active && activeBoard.alerted) return { stopped:complete('stall_or_andon') };
          const accounted = readSpend(since);
          Object.assign(state, { spent:accounted.actual_usd, reserved:accounted.open_usd });
          const refusal = preflight(activeBoard,accounted,estimate);
          if (!refusal) {
            if (waiting.active) {
              await supervision?.acquire();
              const afterLock = checkpoint();
              if (afterLock) return { stopped:complete(afterLock.reason,undefined,afterLock.detail) };
              selection.cohort=readCohort();
              observation.current=observeFactoryRun(listDir,runId);
              line({ event:'wallet_ready', cohort:cohortReceipt() });
              supervision?.walletReady();
              return { reselect:true };
            }
            return { admitted:true };
          }
          if (!supervision || refusal.code !== 'wallet_floor') {
            if (waiting.active) {
              await supervision?.acquire();
              const afterLock = checkpoint();
              if (afterLock) return { stopped:complete(afterLock.reason,undefined,afterLock.detail) };
            }
            return { stopped:complete('budget_preflight',refusal) };
          }
          if (!waiting.active) {
            recordRefusal(refusal);
            observation.current?.finish();
            observation.current=undefined;
            await supervision.release();
            waiting.active = true;
          }
          line({ event:'wallet_wait', detail:refusal.detail });
          await supervision.waitForWallet(refusal.detail);
        }
      };
      const transport = { detail: '' };
      const pauseForProvider = async (detail: string) => {
        observation.current?.finish();
        observation.current = undefined;
        await supervision?.release();
        line({ event: 'provider_wait', detail });
        if (supervision) await supervision.waitForProvider(detail);
        else {
          progress(`waiting on provider · ${detail}\n`);
          await sleep(3 * contactRetryMs);
        }
        await supervision?.acquire();
        const resumed = checkpoint();
        if (resumed) return complete(resumed.reason, undefined, resumed.detail);
        selection.cohort = readCohort();
        observation.current = observeFactoryRun(listDir, runId);
        line({ event: 'provider_resume', cohort: cohortReceipt() });
        supervision?.providerReady();
        return null;
      };
      while (state.ready < until && state.considered < maxRows) {
        const interrupt = checkpoint();
        if (interrupt) return complete(interrupt.reason, undefined, interrupt.detail);
        const size = Math.min(policy.slice_rows, maxRows - state.considered, until - state.ready);
        const existing = backlog(attempted, size, selection.cohort, contactRetries);
        const short = size - existing.length;
        const toSource = canSource ? short : 0;
        if (!existing.length && !toSource) {
          const next = Math.min(...contactRetries.values());
          if (next > Date.now() && Number.isFinite(next)) {
            const detail = 'Waiting to rejoin the shared contact FIFO.';
            line({ event: 'contact_queue_wait', detail, wake_at: new Date(next).toISOString() });
            progress(`${detail} Next attempt after ${new Date(next).toISOString()}\n`);
            await sleep(next - Date.now());
            continue;
          }
          const nextTransport = supervision && transportSteps.size ? read((db) => {
            const now = new Date().toISOString();
            const scoped = new Set((db.prepare(`SELECT r._row_id FROM records r WHERE ${inScope} AND NOT (${clearWhere(db)})`).all() as Id[])
              .map(({ _row_id }) => _row_id));
            return readTransportCooldowns(db,now).filter(({record_id,step_id,wake_at}) =>
              transportSteps.has(step_id) && scoped.has(record_id) && (!selection.cohort || selection.cohort.has(record_id))
              && !attempted.has(record_id) && wake_at > now)
              .map(({wake_at}) => wake_at).sort()[0];
          }) : undefined;
          if (nextTransport || transport.detail) {
            const paused = await pauseForProvider(nextTransport ? `Next original-only contact readback at ${nextTransport}.` : transport.detail);
            if (paused) return paused;
            continue;
          }
          return complete('no_candidates');
        }
        const estimate = estimateFor(existing, toSource, toSource ? policy.source_max_usd : 0);
        const admission = await admit(estimate.estimate_usd);
        if (admission.stopped) return admission.stopped;
        if (admission.reselect) continue;
        state.slices += 1;
        line({ event: 'admission', slice: state.slices, ...estimate, rows: existing.length + toSource });
        if (toSource) observation.current?.begin('source', [], toSource);
        const sourced = toSource ? await runSourcing({ listDir, limit: toSource }) : null;
        const sourceStall = toSource ? observation.current?.stall() : undefined;
        if (sourceStall) {
          const settled = readSpend(since);
          Object.assign(state,{spent:settled.actual_usd,reserved:settled.open_usd});
          line({event:'source_settled_after_stall', slice:state.slices, sourced:sourced?.inserted_total ?? 0,
            inserted_ids:sourced?.inserted_ids ?? []});
          return complete('stall',undefined,`${sourceStall.stage} stalled since ${sourceStall.stalled_at}.`);
        }
        if (toSource) observation.current?.settle();
        const reportSlice = (pipeline: Awaited<ReturnType<typeof runPipelineDataflow>> | null, yields: YieldRow[] = [],
          deferred = { count: 0, categories: {} as Record<string, number> },
          scope: Id[] = [], arrivals: Id[] = [],
        ) => {
          const settled = readSpend(since);
          Object.assign(state, { spent: settled.actual_usd, reserved: settled.open_usd });
          line({ event: 'settlement', slice: state.slices, spent_usd: settled.actual_usd, open_usd: settled.open_usd });
          const current = board();
          const reasons = Object.entries(deferred.categories).map(([category, count]) =>
            count === deferred.count ? category : `${category}: ${count}`).join(', ');
          const suffix = deferred.count ? ` · deferred: ${deferred.count} (${reasons})` : '';
          const summary_line = `Slice ${state.slices}: +${arrivals.length} ready this run (${state.ready}/${until}) · ${state.already_ready} already ready${cohortLine()}${suffix}`;
          const sample = pipeline && 'yield_sample' in pipeline ? pipeline.yield_sample : undefined;
          const fresh = Object.entries(sample ?? {}).filter(([, counts]) => counts.passed + counts.rejected > 0)
            .map(([step, counts]) => `${step} ${counts.passed + counts.rejected}`);
          line({ event: 'slice', slice: state.slices, sourced: sourced?.inserted_total ?? 0, target: until, pipeline, deferred,
            candidate_ids: scope.map(({ _row_id }) => _row_id), ready_delta: arrivals.length,
            summary_line, ...(selection.cohort ? { cohort:cohortReceipt() } : {}), board: current.sections, ...(yields.length ? { yield: yields } : {}), ...state });
          supervision?.slice(arrivals.length);
          progress(`${summary_line}\n${fresh.length ? `fresh: ${fresh.join(' · ')}\n` : ''}`);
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
          return complete('no_candidates');
        }
        if (sourced) {
          const exactRows = read((db) => db.prepare(`SELECT * FROM records WHERE _row_id IN (${idsSql(scope)})`)
            .all() as (Id & Record<string, unknown>)[]);
          const repriced = estimateFor(exactRows);
          const afterSourcing = await admit(repriced.estimate_usd);
          line({ event: 'pipeline_admission', slice: state.slices, ...repriced, rows: exactRows.length, admitted: !afterSourcing.stopped });
          if (afterSourcing.stopped) return afterSourcing.stopped;
          if (afterSourcing.reselect) continue;
        }
        for (const row of scope) {
          attempted.add(row._row_id);
          contactRetries.delete(row._row_id);
        }
        const yieldFrom = new Date().toISOString();
        observation.current?.begin('pipeline',scope.map(({_row_id}) => _row_id));
        const verifyMoving = async <T>(execute: () => Promise<T>) => {
          const stall = observation.current?.stall();
          if (stall) throw new Error(`Factory run stalled at ${stall.stage}; admission is paused.`);
          return withSingleToolAttempt(execute);
        };
        const scopeIds = new Set(scope.map(({_row_id}) => _row_id));
        const retryAt = new Date().toISOString();
        const transportRecovery = transportSteps.size ? read((db) => new Map(readTransportCooldowns(db,retryAt)
          .filter(({record_id,step_id,wake_at}) => scopeIds.has(record_id) && transportSteps.has(step_id) && wake_at <= retryAt)
          .map((row) => [row.record_id,row]))) : undefined;
        const pipeline = await runPipelineDataflow({
          listDir, where: `_row_id IN (${idsSql(scope)})`,
          factoryTransport: {steps:transportSteps, rows:transportRecovery},
          factoryRowOrder:priority ? [...scopeIds] : undefined,
          factoryAdmission: (stepId, execute) => {
            if (stepId === verifier?.step) return withFactoryQueue(verificationQueue, () => {
              verifier.assertCurrent();
              return verifyMoving(execute);
            },policy.contact_gap_ms,undefined,listDir);
            const routeEnv = discovery?.environment(stepId);
            if (routeEnv) return withCommandEnvironment({...commandEnv, ...routeEnv,
              AO_FACTORY_TRANSPORT_RECOVERY_IDS: JSON.stringify([...transportRecovery?.values() ?? []]
                .filter(({step_id}) => step_id === stepId).map(({record_id}) => record_id)),
            }, () => verifyMoving(execute));
            return contacts.has(stepId) ? withFactoryQueue(contactQueue,() => verifyMoving(execute),
              policy.contact_gap_ms,undefined,listDir) : verifyMoving(execute);
          },
        });
        const stalled = observation.current?.stall();
        observation.current?.settle();
        state.considered += 'records_in' in pipeline ? pipeline.records_in : 0;
        const arrivals = scopeArrivals(scope, snapshot.through);
        state.ready += arrivals.length;
        const yields = (() => {
          if (!('yield_sample' in pipeline) || !pipeline.yield_sample) return [];
          const window = { from: yieldFrom, through: new Date().toISOString() };
          try {
            const fresh = new Set(sourced?.inserted_ids ?? []);
          const sourceCount = scope.filter(({ _row_id }) => fresh.has(_row_id)).length;
          const batchSize = config.canary?.batch_size ?? 5;
            const rows = read((db) => assessYield(db, listDir, config, window, pipeline.yield_sample, batchSize, sourceCount))
              .filter(({ passed, rejected }) => passed + rejected > 0);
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
        for (const error of errors) if (error.category === 'lock_wait' && error.wake_at) {
          contactRetries.set(error.record_id, Date.parse(error.wake_at));
          attempted.delete(error.record_id);
        }
        for (const error of errors) if (error.discoveryHold) {
          line({event:'discovery_hold',record_id:error.record_id,step:error.step,
            reason:error.category,detail:error.sample});
        }
        for (const error of errors) if (error.transport_attempt) {
          attempted.delete(error.record_id);
          line({event:'transport_cooldown',record_id:error.record_id,step:error.step,
            attempt_count:error.transport_attempt,next_eligible_at:error.wake_at});
        }
        const current = reportSlice(pipeline, yields, finding.deferred, scope, arrivals);
        const refusals = 'refusals' in pipeline ? pipeline.refusals : [];
        for (const { code, count, detail } of refusals) {
          line({ event: 'refusal', slice: state.slices, code, count, detail });
          progress(`refused:${code} ${count}\n  ${detail}\n`);
        }
        if (stalled) return complete('stall',undefined,`${stalled.stage} stalled since ${stalled.stalled_at}.`);
        const individual = 'errors' in pipeline ? pipeline.errors : [];
        const laneRefusal = individual.find(({ refusal, error }) => refusal && isLaneRefusal(refusal, error));
        if (laneRefusal) return complete('refused', undefined, `${laneRefusal.refusal}: ${laneRefusal.error}`);
        if (finding.repeatedQueue && contactQueueWait(finding.repeatedQueue.sample)) {
          return complete('refused', { code: 'lock_wait', detail: `Two consecutive slices fully deferred. ${finding.repeatedQueue.sample}` });
        }
        if (finding.stops.length) {
          const db = openListDb({ listDir, readonly: false });
          try { saveToolStops(db, finding.stops, new Date().toISOString(), runId); } finally { db.close(); }
          for (const stop of finding.stops) {
            line({ event: 'refusal', slice: state.slices, code: 'tool_error', ...stop, detail: stop.sample });
            progress(`refused:tool_error ${stop.count} (${stop.step})\n  ${stop.sample}\n`);
          }
          return complete('tool_error',undefined, finding.stops.map(({ step, sample }) => `${step}: ${sample}`).join(' · '));
        }
        if (finding.transportWait) {
          transport.detail = finding.transportWait.sample;
          const paused = await pauseForProvider(transport.detail);
          if (paused) return paused;
          continue;
        }
        transport.detail = '';
        const afterSlice = supervision?.checkpoint();
        if (afterSlice) return complete(afterSlice.reason,undefined,afterSlice.detail);
        if (current.alerted) return complete('stall_or_andon');
      }
      const interrupt = checkpoint();
      return interrupt ? complete(interrupt.reason,undefined,interrupt.detail) : complete(state.ready >= until ? 'target' : 'max_rows');
    } finally {
      clearInterval(watchdog);
      observation.current?.finish();
    }
  });
  return (supervision ? execute() : withFactoryQueue(`lane:${listDir}`,execute)).catch((error: Error) => {
    const code = refusalCode(error.message);
    if (code) {
      line({ event: 'refusal', code, count: 1, detail: error.message });
      progress(`refused:${code} 1\n  ${error.message}\n`);
    }
    line({ event: 'stop', reason: 'error', exit: 1, detail: error.message });
    throw error;
  });
};
