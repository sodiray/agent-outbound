import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type Database from 'better-sqlite3';
import { readConfig } from '../lib/config.js';
import { flattenPipelineSteps } from '../lib/subpipelines.js';
import { getDbPath } from '../runtime/paths.js';
import { openListDb } from '../runtime/db.js';
import { hasFactoryTable, refusalCode } from './factory-line.js';

type Db = Database.Database;
type Band = readonly [number, number];
type Tally = { passed: number; rejected: number };
type Config = { extends?: string; pipeline?: unknown };
type YieldSpec = { id: string; kind: string; declared?: Band };
type Window = { from: string; through: string };
export type YieldRow = Tally & {
  stage: string; pass_rate: number | null; expect: Band; source: 'explicit' | 'lane' | 'template';
  reference_rows: number | null; flag: 'YIELD' | 'warming' | null; from: string; through: string;
};

const tolerance = 0.10;
const ownMinimum = 200;
const latestWindowMs = 24 * 60 * 60_000;
const emptyTally = (): Tally => ({ passed: 0, rejected: 0 });
const sampleSize = ({ passed, rejected }: Tally) => passed + rejected;

const specs = (config: Config): YieldSpec[] => flattenPipelineSteps(config, { includeExpect: true }).flatMap((step) => {
  const id = String(step.id || '');
  const declared = (step.expect as { pass_rate?: Band } | undefined)?.pass_rate;
  return id && (declared || config.extends) ? [{ id, kind: String(step.kind), declared }] : [];
});

export const hasYieldContracts = (config: Config) => specs(config).length > 0;

export const countYieldDecision = (reason: string): boolean => !refusalCode(reason) &&
  !/^(?:skip(?:ped)?[:_]|memoization_hit\b|unchanged[_ :]|deferred[:_]|awaiting\b|awaiting_|wake_at\b|pending\b|provider[_ :]|errored\b|tool_call:|failed[:_]|error[:_])/i.test(reason.trim());

const historyTallies = (db: Db, ids: string[], through: string, from?: string) => {
  const counts = new Map<string, Tally>();
  const seen = new Map<string, Set<string>>();
  if (!ids.length) return counts;
  const events = db.prepare(`
    SELECT p.record_id,p.step_id,p.passed,p.reason FROM pipeline_events p
    WHERE p.step_id IN (${ids.map(() => '?').join(',')})
      AND julianday(p.occurred_at) ${from ? '<=' : '<'} julianday(?)
      ${from ? 'AND julianday(p.occurred_at)>=julianday(?)' : ''}
      AND COALESCE(p.reason,'') NOT GLOB 'skipped:*'
      AND COALESCE(p.reason,'') NOT GLOB 'memoization_hit*'
      AND NOT EXISTS (
        SELECT 1 FROM errored_events e WHERE e.record_id=p.record_id AND e.step_id=p.step_id
          AND e.occurred_at=p.occurred_at
      )
    ORDER BY julianday(p.occurred_at) DESC,p.rowid DESC
  `).iterate(...ids, through, ...(from ? [from] : [])) as Iterable<{
    record_id: string; step_id: string; passed: number; reason: string;
  }>;
  for (const event of events) {
    if (!countYieldDecision(event.reason || '')) continue;
    const records = seen.get(event.step_id) ?? new Set<string>();
    if (records.has(event.record_id)) continue;
    records.add(event.record_id);
    seen.set(event.step_id, records);
    const tally = counts.get(event.step_id) ?? emptyTally();
    if (event.passed) tally.passed += 1;
    else tally.rejected += 1;
    counts.set(event.step_id, tally);
  }
  return counts;
};

const inferredBand = (tally: Tally): Band => {
  const rate = tally.passed / sampleSize(tally);
  return [Math.max(0, rate - tolerance), Math.min(1, rate + tolerance)];
};

const referenceBands = (db: Db, listDir: string, config: Config, steps: YieldSpec[], cutoff: string) => {
  const learned = new Map<string, { expect: Band; source: 'explicit' | 'lane' | 'template'; reference_rows: number | null }>();
  const implicit = steps.filter((step) => !step.declared);
  const local = historyTallies(db, implicit.map(({ id }) => id), cutoff);
  const inherited = implicit.filter(({ id }) => sampleSize(local.get(id) ?? emptyTally()) < ownMinimum);
  const templateDir = config.extends && join(dirname(listDir), config.extends);
  const template = (() => {
    if (!inherited.length || !templateDir || templateDir === listDir || !existsSync(getDbPath(templateDir))) return new Map<string, Tally>();
    const { config: reference, errors } = readConfig(templateDir);
    if (errors.length) throw new Error(`Invalid yield template "${config.extends}": ${errors.join('; ')}`);
    const kinds = new Map(flattenPipelineSteps(reference).map((step) => [step.id, step.kind]));
    const ids = inherited.filter(({ id, kind }) => kinds.get(id) === kind).map(({ id }) => id);
    const templateDb = openListDb({ listDir: templateDir, readonly: true });
    try { return historyTallies(templateDb, ids, cutoff); } finally { templateDb.close(); }
  })();
  for (const { id, declared } of steps) {
    const own = local.get(id);
    const inherited = template.get(id);
    if (declared) learned.set(id, { expect: declared, source: 'explicit', reference_rows: null });
    else if (own && sampleSize(own) >= ownMinimum) learned.set(id, { expect: inferredBand(own), source: 'lane', reference_rows: sampleSize(own) });
    else if (inherited && sampleSize(inherited)) learned.set(id, { expect: inferredBand(inherited), source: 'template', reference_rows: sampleSize(inherited) });
  }
  return learned;
};

export const assessYield = (db: Db, listDir: string, config: Config, window: Window, sample?: Record<string, Tally>, minimumFresh = 0, freshRows = Number.POSITIVE_INFINITY): YieldRow[] => {
  const steps = specs(config);
  if (!steps.length) return [];
  const bands = referenceBands(db, listDir, config, steps, window.from);
  const tallies = sample === undefined
    ? historyTallies(db, [...bands.keys()], window.through, window.from)
    : new Map(Object.entries(sample));
  return [...bands].map(([stage, band]) => {
    const metrics = tallies.get(stage) ?? emptyTally();
    const total = sampleSize(metrics);
    const pass_rate = total ? metrics.passed / total : null;
    const flag = minimumFresh && Math.min(total, freshRows) < minimumFresh ? 'warming' as const : pass_rate !== null && (pass_rate < band.expect[0] - 1e-12 || pass_rate > band.expect[1] + 1e-12)
      ? 'YIELD' as const : null;
    return { stage, ...metrics, pass_rate, ...band, flag, ...window };
  });
};

export const saveYieldSlice = (db: Db, digest: string, window: Window, rows: YieldRow[]) => {
  if (!rows.some((row) => row.pass_rate !== null || row.flag === 'warming')) return;
  db.exec(`CREATE TABLE IF NOT EXISTS factory_yield_slices (
    id INTEGER PRIMARY KEY, config_sha TEXT NOT NULL, through_at TEXT NOT NULL, rows_json TEXT NOT NULL
  )`);
  db.prepare('INSERT INTO factory_yield_slices(config_sha,through_at,rows_json) VALUES (?,?,?)')
    .run(digest, window.through, JSON.stringify(rows));
};

export const yieldStatus = (db: Db, listDir: string, config: Config, digest: string, asOf: string): YieldRow[] => {
  if (!hasYieldContracts(config)) return [];
  const latest = hasFactoryTable(db, 'factory_yield_slices') ? db.prepare(`
    SELECT rows_json FROM factory_yield_slices WHERE config_sha=? AND through_at<=? AND through_at>=?
    ORDER BY through_at DESC,id DESC LIMIT 1
  `).get(digest, asOf, new Date(Date.parse(asOf) - latestWindowMs).toISOString()) as { rows_json: string } | undefined : undefined;
  return latest ? JSON.parse(latest.rows_json) as YieldRow[] : assessYield(db, listDir, config, {
    from: new Date(Date.parse(asOf) - latestWindowMs).toISOString(), through: asOf,
  });
};

export const yieldLine = (row: YieldRow) =>
  row.flag === 'warming' ? `warming ${row.stage} (${sampleSize(row)} fresh decisions)` :
  `YIELD ${row.stage} ${((row.pass_rate ?? 0) * 100).toFixed(1)}% (${row.passed}/${sampleSize(row)}); expected ${(row.expect[0] * 100).toFixed(1)}–${(row.expect[1] * 100).toFixed(1)}% (${row.source})`;
