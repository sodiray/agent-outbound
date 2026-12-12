import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getEnv } from '../orchestrator/runtime/env.js';
import { openListDb } from '../orchestrator/runtime/db.js';
import { withFactoryQueue } from '../orchestrator/runtime/factory-queue.js';
import { getGlobalModelsPath, getInternalDir } from '../orchestrator/runtime/paths.js';

type WalletSuccess = { wallet: string; balance_usd: number; observed_at: string };
type WalletFailure = { wallet: string; attempted_at: string; unreachable_since: string };
type WalletEntry = WalletSuccess | WalletFailure;

const runFile = (listDir: string) => join(getInternalDir(listDir), 'factory-run-active.json');
const walletFile = (listDir: string) => join(getInternalDir(listDir), 'wallet-balances.json');
const tenMinutes = 600_000;
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
export const readLocal = (path: string): unknown => {
  try { return readJson(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return null;
  }
};
export const atomicJson = (path: string, value: unknown) => {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
};
const object = (data: unknown): Record<string, unknown> =>
  data && typeof data === 'object' ? data as Record<string, unknown> : {};
const isoNow = () => new Date().toISOString();
const when = (value: unknown) => typeof value === 'string' ? Date.parse(value) : Number.NaN;
const money = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
export const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
};

const stallMs = 600_000;
type SliceObservation = { phase: string; ids: string[]; count: number; started_at: string };
type Stall = { flag: 'STALL'; stage: string; waiting: number; oldest_age_min: number; threshold_min: number; stalled_at: string };
type RunObservation = { pid: number; run_id: string; started_at: string; ended_at?: string; slice?: SliceObservation; stall?: Stall };
type RunWindow = { started: number; ended: number | null; runId?: string; slice?: SliceObservation; stall?: Stall };

export const observeFactoryRun = (listDir: string, runId: string) => {
  const observation: RunObservation = { pid: process.pid, run_id: runId, started_at: isoNow() };
  const save = () => atomicJson(runFile(listDir), observation);
  save();
  return {
    begin: (phase: string, ids: string[], count = ids.length) => {
      observation.slice = { phase, ids, count, started_at: isoNow() };
      save();
    },
    settle: () => { delete observation.slice; save(); },
    stall: () => {
      if (observation.stall || !observation.slice) return observation.stall;
      if (Date.now() - when(observation.slice.started_at) < stallMs) return undefined;
      const db = openListDb({ listDir, readonly: true });
      try {
        const flag = readFactoryStall(db, {
          started: when(observation.started_at), ended: null, runId, slice: observation.slice,
        },Date.now());
        if (flag) { observation.stall = flag; save(); }
        return flag;
      } finally { db.close(); }
    },
    finish: () => { observation.ended_at = isoNow(); save(); },
  };
};

export const factoryRunWindow = (listDir: string, now: number): RunWindow | null => {
  const raw = object(readLocal(runFile(listDir)));
  const started = when(raw.started_at);
  const ended = when(raw.ended_at);
  const pid = raw.pid;
  const runId = typeof raw.run_id === 'string' ? raw.run_id : undefined;
  if (!Number.isFinite(started) || started > now) return null;
  const slice = raw.slice as SliceObservation | undefined;
  const stall = raw.stall as Stall | undefined;
  if (Number.isFinite(ended) && ended <= now) return { started, ended, runId, slice, stall };
  if ((Number.isFinite(ended) && ended > now) ||
      (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 && alive(pid))) {
    return { started, ended: null, runId, slice, stall };
  }
  return null;
};

export const readFactoryStall = (db: ReturnType<typeof openListDb>, run: RunWindow | null, now: number): Stall | undefined => {
  if (!run) return;
  if (run.stall && when(run.stall.stalled_at) <= now && (run.ended === null || now - run.ended <= stallMs)) return run.stall;
  if (run.ended !== null || !run.slice) return;
  const { phase, ids, count, started_at } = run.slice;
  const started = when(started_at);
  if (!Number.isFinite(started) || started < run.started || now - started < stallMs || !count) return;
  const hasStations = db.prepare("SELECT 1 FROM sqlite_master WHERE name='stage_transitions' AND type='table'").get();
  const asOf = new Date(now).toISOString();
  const sqlIds = JSON.stringify(ids);
  const last = hasStations && ids.length ? (db.prepare(`
    SELECT MAX(left_at) AS last FROM stage_transitions
    WHERE record_id IN (SELECT value FROM json_each(?)) AND left_at BETWEEN ? AND ?
      AND outcome IN ('passed','rejected') AND stage NOT LIKE '@%'
  `).get(sqlIds, started_at, asOf) as { last: string | null }).last : null;
  const progress = Math.max(started, last ? when(last) : 0);
  if (now - progress < stallMs) return;
  const station = hasStations && ids.length ? db.prepare(`
    SELECT stage,COUNT(*) AS waiting, MIN(entered_at) AS oldest FROM stage_transitions
    WHERE record_id IN (SELECT value FROM json_each(?)) AND entered_at<=?
      AND (left_at IS NULL OR left_at>?) AND stage NOT LIKE '@%'
    GROUP BY stage ORDER BY oldest LIMIT 1
  `).get(sqlIds,asOf,asOf) as { stage: string; waiting: number; oldest: string } | undefined : undefined;
  return { flag:'STALL', stage:station?.stage ?? phase, waiting:station?.waiting ?? count,
    oldest_age_min:Math.round((now - (station ? when(station.oldest) : started)) / 60_000),
    threshold_min:stallMs / 60_000, stalled_at:new Date(progress + stallMs).toISOString() };
};

const entriesAt = (listDir: string, at: number): WalletEntry[] => {
  const data = readLocal(walletFile(listDir)) ?? [];
  if (!Array.isArray(data)) throw new Error('wallet-balances.json must be an array of wallet observations.');
  return data.flatMap((item): WalletEntry[] => {
    const row = object(item);
    const { wallet, balance_usd, observed_at, attempted_at, unreachable_since } = row;
    if (typeof wallet !== 'string') return [];
    if (money(balance_usd) && typeof observed_at === 'string' && when(observed_at) <= at) {
      return [{ wallet, balance_usd, observed_at }];
    }
    if (typeof attempted_at === 'string' && typeof unreachable_since === 'string' &&
        when(attempted_at) <= at && when(unreachable_since) <= when(attempted_at)) {
      return [{ wallet, attempted_at, unreachable_since }];
    }
    return [];
  }).sort((a, b) => when('observed_at' in a ? a.observed_at : a.attempted_at) -
                    when('observed_at' in b ? b.observed_at : b.attempted_at));
};

export const readWalletObservations = (listDir: string, asOf: string) => {
  const entries = entriesAt(listDir, Date.parse(asOf));
  const wallets = [...new Set(entries.map(({ wallet }) => wallet))];
  return wallets.length ? wallets.map((wallet) => {
    const own = entries.filter((entry) => entry.wallet === wallet);
    const last = own.at(-1);
    const good = [...own].reverse().find((entry): entry is WalletSuccess => 'observed_at' in entry);
    return {
      wallet, balance_usd: good?.balance_usd ?? null, observed_at: good?.observed_at ?? null,
      state: last && 'unreachable_since' in last ? `unreachable since ${last.unreachable_since}` : 'observed',
    };
  }) : [{ state: 'unobserved', balance_usd: null }];
};

const openRouterKey = () => {
  const config = object(readLocal(getGlobalModelsPath()));
  const provider = object(object(config.providers).openrouter);
  const key = provider.api_key;
  return typeof key === 'string' && key.trim() ? key.trim() : getEnv('OPENROUTER_API_KEY');
};

const fetchers: Record<string, () => Promise<number>> = {
  monid: async () => {
    const { stdout } = await promisify(execFile)('monid', ['balance', '-j'], { timeout: 8_000 });
    const value = object(object(JSON.parse(stdout)).balance).value;
    if (!money(value)) throw new Error('Invalid Monid balance.');
    return value;
  },
  openrouter: async () => {
    const key = openRouterKey();
    if (!key) throw new Error('No OpenRouter credential.');
    const response = await fetch('https://openrouter.ai/api/v1/credits', {
      headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8_000), redirect: 'error',
    });
    if (!response.ok) throw new Error('OpenRouter credits unavailable.');
    const { total_credits, total_usage } = object(object(await response.json()).data);
    if (!money(total_credits) || !money(total_usage) || !money(total_credits - total_usage)) {
      throw new Error('Invalid OpenRouter credits.');
    }
    return total_credits - total_usage;
  },
};

export const refreshWalletObservations = async (
  listDir: string, requested: string[], observe = fetchers, clock = Date.now, cacheMs = tenMinutes,
) => {
  const wallets = [...new Set(requested)].filter((wallet) => Object.hasOwn(observe, wallet));
  if (!wallets.length) return;
  await withFactoryQueue(`wallets:${listDir}`, async () => {
    const now = clock();
    const entries = entriesAt(listDir, now);
    const newest = [...entries].reverse();
    const updates = await Promise.all(wallets.map(async (wallet): Promise<WalletEntry[]> => {
      const latest = newest.find((entry) => entry.wallet === wallet);
      const checked = latest && ('observed_at' in latest ? latest.observed_at : latest.attempted_at);
      if (checked && now - when(checked) < cacheMs) return [];
      try {
        const balance = await observe[wallet]();
        if (!money(balance)) throw new Error('Invalid wallet balance.');
        return [{ wallet, balance_usd: balance, observed_at: new Date(clock()).toISOString() }];
      } catch {
        const attempted_at = new Date(clock()).toISOString();
        const unreachable_since = latest && 'unreachable_since' in latest ? latest.unreachable_since : attempted_at;
        return [{ wallet, attempted_at, unreachable_since }];
      }
    }));
    if (updates.some((update) => update.length)) atomicJson(walletFile(listDir), [...entries, ...updates.flat()]);
  });
};
