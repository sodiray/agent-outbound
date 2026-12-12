import { supervisorLaneLease } from './factory-supervisor-lock.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { readConfig } from '../orchestrator/lib/config.js';
import { canaryState, configDigest, hasFactoryTable } from '../orchestrator/pipeline/factory-line.js';
import { assertListAccessForMutation } from '../orchestrator/policy/canary-isolation.js';
import { openListDb } from '../orchestrator/runtime/db.js';
import { withFactoryQueue } from '../orchestrator/runtime/factory-queue.js';
import { getDbPath, resolveListDir } from '../orchestrator/runtime/paths.js';
import { existsSync } from 'node:fs';
import { applyFactoryRelease, pendingFactoryRelease } from './factory-release.js';
import { factoryRunCommand } from './factory-run.js';
import { writeSupervisor, type SupervisorState } from './factory-supervisor-state.js';

type RunArgs = Omit<Parameters<typeof factoryRunCommand>[0], 'budget' | 'supervision'>;
const timestamp = () => new Date().toISOString();
const signals = ['SIGTERM','SIGINT','SIGHUP'] as const;

export const superviseFactoryRun = async ({ total, runCap, walletInterval, ...args }: RunArgs & {
  total: number; runCap: number; walletInterval: number;
}) => {
  if (![args.until, args.maxRows, total].every((number) => Number.isSafeInteger(number) && number > 0)
    || !Number.isFinite(runCap) || runCap <= 0 || !Number.isFinite(walletInterval) || walletInterval < 1 || walletInterval > 3_600_000) {
    throw new Error('Use positive --until, --until-total, --run-cap-usd, --max-rows and a wallet interval of at most one hour.');
  }
  if (process.env.AGENCY_SPEND_LEDGER === '1'
    && (process.env.AGENCY_SPEND_RUN_TAG?.trim() || process.env.AGENCY_SPEND_RUN_BUDGET_USD?.trim())) {
    throw new Error('Keep-alive requires fresh run tags. Remove the preassigned single-run ledger authority.');
  }
  const listDir = resolveListDir(args.list);
  assertListAccessForMutation(listDir);
  const {config, errors} = readConfig(listDir);
  if (errors.length) throw new Error(errors.join('; '));
  if (!config.canary || !config.factory_run || !existsSync(getDbPath(listDir))) {
    throw new Error('Keep-alive requires an existing lane and its canary and factory_run policy.');
  }
  const laneConfig = {policy:config.canary,digest:configDigest(listDir)};
  const stopSignal = new AbortController();
  const stop = () => stopSignal.abort();
  for (const signal of signals) process.on(signal, stop);
  try {
    return await withFactoryQueue(`supervisor:${listDir}`, async () => {
      const state: SupervisorState = { pid:process.pid, started_at:timestamp(), phase:'running', slices:0, runs:0, ready:0, total };
      const worker = { run:factoryRunCommand };
      const tranche = { started:Date.now(), ready:0, considered:0, charged:0 };
      const lease: { current: Awaited<ReturnType<typeof supervisorLaneLease>> } = { current:null };
      const update = (patch: Partial<SupervisorState>) => {
        Object.assign(state, patch);
        writeSupervisor(listDir,state,lease.current?.owner);
      };
      const finish = (reason: string, detail?: string, exit = 1) => {
        update({ phase:exit === 0 ? 'complete' : 'stopped', ended_at:timestamp(), waiting_since:undefined, reason, detail });
        args.progress(reason === 'cohort_exhausted' ? 'cohort exhausted: 0 pending\n'
          : `supervisor ${state.phase}: ${reason}${detail ? ` · ${detail}` : ''}\n`);
        return { ...state, stop:reason, exit };
      };
      const checkpoint = () => {
        if (stopSignal.signal.aborted) return {reason:'interrupted',detail:'Operator signal received.'};
        if (lease.current && !lease.current.valid()) return {reason:'lock_lost',detail:'The lane lease ended unexpectedly.'};
        if (configDigest(listDir) !== laneConfig.digest) return {reason:'config_drift',detail:'The lane config changed during supervision.'};
        const db = openListDb({listDir,readonly:true});
        try {
          if (!hasFactoryTable(db,'canary_batches')) return null;
          if (canaryState(db,laneConfig.policy,timestamp()).stopped) return {reason:'andon',detail:'Two failing canary batches. A named decision is required.'};
          const last = db.prepare(`SELECT seq FROM canary_batches WHERE verdict='fail'
            AND seq>COALESCE((SELECT MAX(through_seq) FROM canary_decisions),0) ORDER BY seq LIMIT 1`).get() as {seq:number}|undefined;
          return last ? {reason:'canary_fail',detail:`Canary batch ${last.seq} failed. A named decision is required.`} : null;
        } finally {db.close();}
      };
      const wait = async (ms: number) => {
        try { await sleep(ms,undefined,{signal:stopSignal.signal}); }
        catch (error) { if (!stopSignal.signal.aborted) throw error; }
      };
      const release = async () => {
        const previous = lease.current;
        lease.current = null;
        if (previous) await previous.release();
      };
      const acquire = async () => {
        while (!lease.current && !stopSignal.signal.aborted) {
          lease.current = await supervisorLaneLease(listDir);
          if (lease.current) {
            update({ phase:'running', detail:undefined });
            break;
          }
          update({ phase:'waiting_lane', detail:'Another lane writer holds the lock.' });
          args.progress('waiting for lane lock · another writer is active\n');
          await wait(walletInterval);
        }
      };
      const install = async (resumes: boolean) => {
        const pending = pendingFactoryRelease(listDir);
        if (!pending || stopSignal.signal.aborted) return false;
        await acquire();
        if (!lease.current?.valid() || stopSignal.signal.aborted) return false;
        if (configDigest(listDir) !== laneConfig.digest) return false;
        update({phase:'installing_release',waiting_since:undefined});
        const result = await applyFactoryRelease(listDir,pending,lease.current.owner);
        if (result.runner) {
          Object.assign(process.env,result.environment);
          worker.run = result.runner;
          Object.assign(laneConfig,{digest:result.configSha,policy:result.policy});
        }
        const message = result.receipt
          ? `installed ${result.receipt.release} at ${result.receipt.at}${resumes ? ', resumed' : ''}`
          : `release ${pending.manifest.release} failed: ${result.detail}; previous release retained`;
        update({phase:'running',release_note:message});
        args.progress(message+'\n');
        tranche.started=Date.now();
        return true;
      };
      const runCheckpoint = () => {
        const judgement = checkpoint();
        if (judgement) return judgement;
        const pending = pendingFactoryRelease(listDir);
        return pending && (state.phase === 'waiting_wallet' || state.phase === 'waiting_provider'
          || Date.now()-Math.max(tranche.started,Date.parse(pending.queued_at))>=pending.max_chain_ms)
          ? {reason:'release_boundary',detail:`Staged release ${pending.manifest.release} at a settled boundary.`} : null;
      };
      update({});
      try {
        for (;;) {
          const judgement = checkpoint();
          if (judgement) return finish(judgement.reason,judgement.detail,judgement.reason === 'interrupted' ? 130 : 1);
          if (state.ready >= total) return finish('until_total',undefined,0);
          await acquire();
          const beforeRun = checkpoint();
          if (beforeRun) return finish(beforeRun.reason,beforeRun.detail,beforeRun.reason==='interrupted' ? 130 : 1);
          if (state.runs === 0 && await install(true)) {
            const afterInstall = checkpoint();
            if (afterInstall) return finish(afterInstall.reason,afterInstall.detail,afterInstall.reason==='interrupted' ? 130 : 1);
          }
          update({runs:state.runs+1});
          const result = await worker.run({
            ...args, list:listDir, budget:Math.max(0,runCap-tranche.charged), maxRows:args.maxRows-tranche.considered,
            until:Math.min(args.until-tranche.ready,total-state.ready),
            supervision:{
              checkpoint:runCheckpoint, walletInterval, acquire, release,
              slice:(ready) => update({slices:state.slices+1,ready:state.ready+ready}),
              waitForWallet:async (detail) => {
                update({phase:'waiting_wallet',waiting_since:state.waiting_since ?? timestamp(),detail});
                args.progress(`waiting on wallet since ${state.waiting_since} · ${detail}\n`);
                await wait(walletInterval);
              },
              waitForProvider: async (detail) => {
                update({phase:'waiting_provider',waiting_since:timestamp(),detail});
                args.progress(`waiting on provider since ${state.waiting_since} · ${detail}\n`);
                await wait(walletInterval);
              },
              providerReady: () => update({phase:'running',waiting_since:undefined,detail:undefined}),
              walletReady: () => {
                update({phase:'running',waiting_since:undefined,detail:undefined});
                args.progress('wallet floor cleared · resuming the same run\n');
              },
            },
          });
          if (result.stop === 'target') {
            await install(state.ready < total);
            Object.assign(tranche,{started:Date.now(),ready:0,considered:0,charged:0});
            await release();
            update({});
            if (state.ready < total) await wait(100);
            continue;
          }
          if (result.stop === 'release_boundary') {
            const progress = 'considered' in result ? result : null;
            tranche.considered += progress?.considered ?? 0;
            tranche.ready += progress?.ready ?? 0;
            tranche.charged += (progress?.spent ?? 0) + (progress?.reserved ?? 0);
            const resumes = state.ready < total && tranche.considered < args.maxRows && tranche.ready < args.until;
            await install(resumes);
            if (resumes) continue;
            if (state.ready >= total) return finish('until_total',undefined,0);
            if (tranche.considered >= args.maxRows) return finish('max_rows');
            Object.assign(tranche,{started:Date.now(),ready:0,considered:0,charged:0});
            await release();
            update({});
            continue;
          }
          if (!['interrupted','lock_lost','config_drift'].includes(result.stop)) await install(false);
          if (result.stop === 'no_candidates') return finish('cohort_exhausted',undefined,0);
          return finish(result.refusal_code ?? result.stop,result.detail,result.stop === 'interrupted' ? 130 : 1);
        }
      } catch (error) {
        return finish('error',error instanceof Error ? error.message : String(error));
      } finally {
        await release();
      }
    });
  } finally {
    for (const signal of signals) process.off(signal,stop);
  }
};
