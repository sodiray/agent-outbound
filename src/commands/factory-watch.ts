import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { canaryFailurePair, hasFactoryTable, isLaneRefusal, refusalCodes } from '../orchestrator/pipeline/factory-line.js';
import { getDbPath, getLogsDir, resolveListDir } from '../orchestrator/runtime/paths.js';
import { canaryCommand, readFactoryRefusals, statusCommand, statusMarkdown } from './factory-line.js';
import { factoryRunWindow } from './factory-observations.js';

type Row = Record<string, unknown>;
const conditions = ['next-canary', 'stall', 'andon', 'run-end', 'refusal', 'any'] as const;
type Condition = typeof conditions[number];
type RunEnd = { condition: 'run-end'; at: string; result: { run: Row & { run_id: string }; final_slice: Row | null } };
type Hit = RunEnd | { condition: Exclude<Condition, 'any' | 'run-end'>; at: string; result: Record<string, Row | Row[] | null> };

const measure = (text: string, bare: number) => {
  const result = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(text);
  const value = result ? Number(result[1]) * ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[result[2]] ?? bare) : 0;
  if (!Number.isFinite(value) || value < 1) throw new Error(`Invalid watch duration "${text}".`);
  return value;
};

const unlessMissing = <T>(read: () => T, fallback: T) => {
  try { return read(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return fallback;
  }
};

const byTime = (a: Hit, b: Hit) => Date.parse(a.at) - Date.parse(b.at);
const journalHits = (listDir: string, since: number, want: (condition: Condition) => boolean, acceptsRefusal: (code: string, note?: Row) => boolean): Hit[] => {
  const dir = getLogsDir(listDir);
  return unlessMissing(() => readdirSync(dir), []).flatMap((file) => {
    const runId = /^factory-run-([a-f0-9-]+)\.jsonl$/.exec(file)?.[1];
    if (!runId) return [];
    const lines = unlessMissing(() => readFileSync(join(dir, file), 'utf8'), '').split('\n').slice(0, -1);
    const notes: Row[] = lines.filter(Boolean).map((line) => JSON.parse(line));
    const stop = notes.filter((note) => note.event === 'stop').at(-1);
    const output: Hit[] = [];
    if (want('run-end') && stop) {
      const slice = notes.filter((note) => note.event === 'slice').at(-1);
      const final_slice = slice ? { slice: slice.slice, ready: slice.ready,
        target: slice.target, line: slice.summary_line ?? `Slice ${slice.slice}: ${slice.ready}/${slice.target ?? '—'} ready` } : null;
      output.push({ condition: 'run-end', at: String(stop.at), result: { run: { ...stop, run_id: runId }, final_slice } });
    }
    if (want('refusal')) {
      const refusal = notes.find((note) => note.event === 'refusal' && Date.parse(String(note.at)) >= since && acceptsRefusal(String(note.code), note));
      if (refusal) output.push({ condition: 'refusal', at: String(refusal.at), result: { refusal } });
    }
    return output;
  });
};

const canaryShow = (listDir: string, sequence: number) =>
  canaryCommand({ action: 'show', list: listDir, sequence, verdict: '', note: '', decision: '', reviewer: '' });

export const watchFactory = async ({ list, condition, timeout, interval, code, since = '' }: {
  list: string; condition: string; timeout: string; interval: string; code: string; since?: string;
}) => {
  if (!conditions.some((entry) => entry === condition)) throw new Error(`Use one of: ${conditions.join(', ')}.`);
  if (code && (!['refusal', 'any'].includes(condition) || !(code === 'tool_error' || refusalCodes.some((key) => key === code)))) {
    throw new Error('Use --code with refusal or any and a recognized refusal code.');
  }
  const wait = measure(timeout, 1000);
  const cadence = measure(interval, 1000);
  const armed = Date.now();
  const deadline = armed + wait;
  const listDir = resolveListDir(list);
  const want = (key: Condition) => condition === 'any' || condition === key;
  if (since && !want('refusal')) throw new Error('Use --since with refusal or any.');
  const window = factoryRunWindow(listDir, armed);
  const active = window?.ended === null ? window : null;
  const cutoff = since
    ? (/^\d{4}-\d{2}-\d{2}T/.test(since) ? Date.parse(since) : armed - measure(since, 1000))
    : condition === 'any' ? armed : active?.started ?? armed;
  if (!Number.isFinite(cutoff)) throw new Error('Invalid --since. Use an ISO timestamp or a duration such as 1h.');
  const eligibleCodes = [...refusalCodes, 'tool_error'].filter((key) =>
    (!code || code === key) && (condition !== 'any' || isLaneRefusal(key) || key === 'tool_error'));
  const acceptsRefusal = (key: string, note?: Row) => eligibleCodes.some((entry) => entry === key)
    && (condition !== 'any' || !note || note.scope === 'lane' || isLaneRefusal(key, String(note.detail ?? '')) || key === 'tool_error');
  const sinceIso = new Date(cutoff).toISOString();
  const anySince = condition === 'any' ? sinceIso : null;
  const board = (flags: string[]) => statusCommand({ list: listDir, all: false, flags, asOf: '', since: '1h', stage: '' }).sections;
  const attempt = (): Hit | undefined => {
    const db = new Database(getDbPath(listDir), { readonly: true, fileMustExist: true, timeout: 50 });
    try {
      const hits: Hit[] = [];
      if (hasFactoryTable(db, 'canary_batches')) {
        if (want('next-canary')) {
          const batch = db.prepare(`SELECT seq,created_at FROM canary_batches WHERE verdict IS NULL
            AND (? IS NULL OR julianday(created_at)>=julianday(?)) ORDER BY seq LIMIT 1`)
            .get(anySince, anySince) as { seq: number; created_at: string } | undefined;
          if (batch) hits.push({ condition: 'next-canary', at: batch.created_at, result: canaryShow(listDir, batch.seq) as Hit['result'] });
        }
        if (want('andon')) {
          const pair = canaryFailurePair(db, new Date().toISOString());
          if (pair.length) hits.push({ condition: 'andon', at: pair.map((row) => row.reviewed_at ?? '').sort().at(-1) ?? '', result: {
            batches: db.prepare('SELECT * FROM canary_batches WHERE seq IN (?,?) ORDER BY seq').all(...pair.map(({ seq }) => seq)) as Row[],
          } });
        }
      }
      if (want('stall')) {
        const sections = board(['stalls','stages']);
        for (const flag of sections.stalls.rows.filter((entry) => entry.flag === 'STALL')) {
          const stage = sections.stages.rows.find((row) => row.stage === flag.stage);
          hits.push({ condition: 'stall', at: String(flag.stalled_at ?? sections.stalls.as_of),
            result: { stage: { ...flag, waiting: flag.waiting ?? stage?.waiting ?? null } } });
        }
      }
      if (want('refusal') && eligibleCodes.length && hasFactoryTable(db, 'refusals')) {
        const refusal = db.prepare(`SELECT * FROM refusals WHERE julianday(occurred_at)>=julianday(?) AND (${condition === 'any' ? `code<>'lock_wait' OR record_id='' OR (detail NOT LIKE '%timed out waiting for factory queue "provider:contacts"%' AND detail NOT LIKE '%timed out waiting for factory queue "provider:verification"%')` : '1'}) AND code IN (${eligibleCodes.map(() => '?').join(',')}) ORDER BY julianday(occurred_at),id LIMIT 1`)
          .get(sinceIso, ...eligibleCodes) as Row | undefined;
        if (refusal) hits.push({ condition: 'refusal', at: String(refusal.occurred_at), result: { refusal } });
      }
      if (want('refusal') && acceptsRefusal('tool_error') && hasFactoryTable(db, 'factory_tool_stops')) {
        const stop = db.prepare(`SELECT 'tool_error' AS code, step_id, count, detail, evidence, occurred_at, run_id
          FROM factory_tool_stops WHERE julianday(occurred_at)>=julianday(?) ORDER BY julianday(occurred_at),id LIMIT 1`).get(sinceIso) as Row | undefined;
        if (stop) {
          const { evidence, ...fields } = stop;
          hits.push({condition:'refusal',at:String(fields.occurred_at),
            result:{refusal:{...fields,...JSON.parse(String(evidence))}}});
        }
      }
      const journal = want('run-end') || want('refusal') ? journalHits(listDir, cutoff, want, acceptsRefusal) : [];
      const stops = journal.filter((hit) => hit.condition === 'run-end').sort(byTime);
      hits.push(...journal.filter((hit) => hit.condition === 'refusal'));
      if (condition === 'any') hits.push(...stops);
      if (condition === 'run-end') {
        const stopped = stops.find((hit) => Date.parse(hit.at) >= (active?.started ?? armed) &&
          (!active?.runId || hit.result.run?.run_id === active.runId));
        return stopped ?? (active ? undefined : stops.at(-1));
      }
      const hit = hits.filter(({ at }) => condition !== 'any' || Date.parse(at) >= cutoff).sort(byTime)[0];
      if (hit?.condition !== 'refusal') return hit;
      const refusal = hit.result.refusal as Row;
      const grouped = readFactoryRefusals(db, sinceIso, new Date().toISOString())
        .filter((row) => row.code === refusal.code && (!row.step_id || !refusal.step_id || row.step_id === refusal.step_id));
      return { ...hit, result: { refusal, refusals: grouped.length ? grouped : [
        { code: refusal.code, count: refusal.count ?? 1, detail: refusal.detail },
      ] } };
    } finally { db.close(); }
  };
  const busy = (error: unknown) => /^SQLITE_(BUSY|LOCKED)/.test(String((error as { code?: string })?.code));
  const poll = () => {
    try { return attempt(); }
    catch (error) { if (!busy(error)) throw error; }
    return undefined;
  };
  for (;;) {
    const event = poll();
    if (event) return { exit: 0, ...event };
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(cadence, remaining, 2_147_483_647));
  }
  const as_of = new Date().toISOString();
  const summary = (() => {
    try { return board([]).summary; }
    catch (error) {
      if (!busy(error)) throw error;
      return { as_of, rows: [{ state: 'database busy at timeout' }] };
    }
  })();
  return { exit: 2, condition: 'timeout' as const, at: as_of, result: { message: 'nothing happened', summary } };
};

export const watchMarkdown = (event: Awaited<ReturnType<typeof watchFactory>>) => {
  if (event.condition === 'timeout') return `nothing happened\n\n${statusMarkdown({ summary: event.result.summary })}`;
  if (event.condition === 'refusal') return `# refusal\n\n${statusMarkdown({
    refusals: { rows: event.result.refusals as Row[], as_of: event.at },
  })}`;
  const sections = Object.fromEntries(Object.entries(event.result).map(([key, rows]) =>
    [key, { rows: rows === null ? [] : Array.isArray(rows) ? rows : [rows], as_of: event.at }]));
  return `# ${event.condition}\n\n${statusMarkdown(sections)}`;
};
