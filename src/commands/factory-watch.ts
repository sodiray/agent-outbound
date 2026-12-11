import Database from 'better-sqlite3';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { hasFactoryTable, refusalCodes } from '../orchestrator/pipeline/factory-line.js';
import { getDbPath, getLogsDir, resolveListDir } from '../orchestrator/runtime/paths.js';
import { canaryCommand, statusCommand, statusMarkdown } from './factory-line.js';

type Row = Record<string, unknown>;
const conditions = ['next-canary', 'stall', 'andon', 'run-end', 'refusal', 'any'] as const;
type Condition = typeof conditions[number];
type Hit = { condition: Exclude<Condition, 'any'>; at: string; result: Record<string, Row | Row[] | null> };

const measure = (text: string, bare: number) => {
  const result = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(text);
  const value = result ? Number(result[1]) * ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[result[2]] ?? bare) : 0;
  if (!Number.isFinite(value) || value < 1) throw new Error(`Invalid watch duration "${text}".`);
  return value;
};

const journalHits = (listDir: string, since: string, want: (condition: Condition) => boolean, code: string): Hit[] => {
  const dir = getLogsDir(listDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((file) => /^factory-run-[a-f0-9-]+\.jsonl$/.test(file)).flatMap((file) => {
    const path = join(dir, file);
    if (Math.ceil(statSync(path).mtimeMs) < Date.parse(since)) return [];
    const lines = readFileSync(path, 'utf8').split('\n').slice(0, -1);
    const notes: Row[] = lines.filter(Boolean).map((line) => JSON.parse(line));
    const stop = notes.filter((note) => note.event === 'stop').at(-1);
    const output: Hit[] = [];
    if (want('run-end') && stop && String(stop.at) >= since) {
      const slice = notes.filter((note) => note.event === 'slice').at(-1);
      const final_slice = slice ? { slice: slice.slice, ready: slice.ready,
        target: slice.target, line: slice.summary_line ?? `Slice ${slice.slice}: ${slice.ready}/${slice.target ?? '—'} ready` } : null;
      output.push({ condition: 'run-end', at: String(stop.at), result: { run: { run_id: file.slice('factory-run-'.length, -'.jsonl'.length), ...stop }, final_slice } });
    }
    if (want('refusal')) {
      const refusal = notes.find((note) => note.event === 'refusal' && String(note.at) >= since && (!code || note.code === code));
      if (refusal) output.push({ condition: 'refusal', at: String(refusal.at), result: { refusal } });
    }
    return output;
  });
};

const canaryShow = (listDir: string, sequence: number) =>
  canaryCommand({ action: 'show', list: listDir, sequence, verdict: '', note: '', decision: '', reviewer: '' });

export const watchFactory = async ({ list, condition, timeout, interval, code }: {
  list: string; condition: string; timeout: string; interval: string; code: string;
}) => {
  if (!conditions.some((entry) => entry === condition)) throw new Error(`Use one of: ${conditions.join(', ')}.`);
  if (code && (!['refusal', 'any'].includes(condition) || !(code === 'tool_error' || refusalCodes.some((key) => key === code)))) {
    throw new Error('Use --code with refusal or any and a recognized refusal code.');
  }
  const wait = measure(timeout, 1000);
  const cadence = measure(interval, 1000);
  const started = new Date().toISOString();
  const deadline = Date.now() + wait;
  const listDir = resolveListDir(list);
  const want = (key: Condition) => condition === 'any' || condition === key;
  const board = (flags: string[]) => statusCommand({ list: listDir, all: false, flags, asOf: '', since: '1h', stage: '' }).sections;
  const attempt = (): Hit | undefined => {
    const db = new Database(getDbPath(listDir), { readonly: true, fileMustExist: true, timeout: 50 });
    try {
      const hits: Hit[] = [];
      if (hasFactoryTable(db, 'canary_batches')) {
        if (want('next-canary')) {
          const batch = db.prepare('SELECT seq,created_at FROM canary_batches WHERE verdict IS NULL ORDER BY seq LIMIT 1').get() as { seq: number; created_at: string } | undefined;
          if (batch) hits.push({ condition: 'next-canary', at: batch.created_at, result: canaryShow(listDir, batch.seq) as Hit['result'] });
        }
        if (want('andon')) {
          const after = hasFactoryTable(db, 'canary_decisions')
            ? "AND a.seq > COALESCE((SELECT through_seq FROM canary_decisions ORDER BY id DESC LIMIT 1),0)" : '';
          const pair = db.prepare(`SELECT a.seq AS first,b.seq AS second,MAX(a.reviewed_at,b.reviewed_at) AS at
            FROM canary_batches a JOIN canary_batches b ON b.seq=a.seq+1
            WHERE a.verdict='fail' AND b.verdict='fail' ${after} ORDER BY at,a.seq LIMIT 1`)
            .get() as { first: number; second: number; at: string } | undefined;
          if (pair) hits.push({ condition: 'andon', at: pair.at, result: {
            batches: db.prepare('SELECT * FROM canary_batches WHERE seq IN (?,?) ORDER BY seq').all(pair.first, pair.second) as Row[],
          } });
        }
      }
      if (want('stall')) {
        const sections = board(['stalls','stages']);
        for (const flag of sections.stalls.rows.filter((entry) => entry.flag === 'STALL')) {
          const stage = sections.stages.rows.find((row) => row.stage === flag.stage);
          hits.push({ condition: 'stall', at: String(flag.stalled_at ?? sections.stalls.as_of),
            result: { stage: { ...flag, waiting: stage?.waiting ?? null } } });
        }
      }
      if (want('refusal') && hasFactoryTable(db, 'refusals')) {
        const refusal = db.prepare(`SELECT * FROM refusals WHERE occurred_at>=? AND (?='' OR code=?) ORDER BY occurred_at,id LIMIT 1`)
          .get(started, code, code) as Row | undefined;
        if (refusal) hits.push({ condition: 'refusal', at: String(refusal.occurred_at), result: { refusal } });
      }
      if (want('refusal') && (!code || code === 'tool_error') && hasFactoryTable(db, 'factory_tool_stops')) {
        const stop = db.prepare(`SELECT 'tool_error' AS code, step_id, count, detail, evidence, occurred_at, run_id
          FROM factory_tool_stops WHERE occurred_at>=? ORDER BY occurred_at,id LIMIT 1`).get(started) as Row | undefined;
        if (stop) {
          const { evidence, ...fields } = stop;
          hits.push({condition:'refusal',at:String(fields.occurred_at),
            result:{refusal:{...fields,...JSON.parse(String(evidence))}}});
        }
      }
      if (want('run-end') || want('refusal')) hits.push(...journalHits(listDir, started, want, code));
      return hits.sort((a,b) => a.at.localeCompare(b.at))[0];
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
  const sections = Object.fromEntries(Object.entries(event.result).map(([key, rows]) =>
    [key, { rows: rows === null ? [] : Array.isArray(rows) ? rows : [rows], as_of: event.at }]));
  return `# ${event.condition}\n\n${statusMarkdown(sections)}`;
};
