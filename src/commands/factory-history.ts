import type Database from 'better-sqlite3';
import { stepStatusColumn } from '../orchestrator/lib/subpipelines.js';

export type Station = {
  record_id: string; stage: string; entered_at: string; left_at: string | null;
  outcome: string | null; evidence: 'observed' | 'derived';
};
type Step = { id: string; kind?: string; on_fail?: string };
type Event = { record_id: string; step_id: string; passed: number; reason: string; occurred_at: string };
type Verdict = 'passed' | 'rejected' | 'parked';
type Visit = { at: string; verdict: Verdict };
type RecordProjection = Record<string, unknown> & { _row_id: string };

const stamp = (value: unknown) => {
  const time = Date.parse(String(value ?? ''));
  return Number.isFinite(time) ? new Date(time).toISOString() : '';
};

const eventVerdict = (event: Event): Verdict | undefined => {
  const reason = event.reason || '';
  if (/^(?:awaiting_(?:review|manual)|deferred:|refused:)/.test(reason)) return 'parked';
  if (/^(?:skipped:|skipped_idempotent|memoization_hit)/.test(reason)) return undefined;
  return event.passed ? 'passed' : 'rejected';
};

const projectionVerdict = (status: unknown): Verdict | undefined => {
  const value = String(status || '').trim().toLowerCase();
  if (['ok', 'passed', 'completed'].includes(value)) return 'passed';
  if (['failed', 'pending', 'awaiting_review', 'awaiting_manual', 'deferred'].includes(value)
      || value.startsWith('refused:')) return 'parked';
  return undefined;
};

export const deriveStations = (
  db: Database.Database, steps: Step[], asOf: string, observedRecords: Set<string>, scope?: Set<string>,
): Station[] => {
  const order = new Map(steps.map((step, index) => [step.id, { ...step, index }]));
  const visits = new Map<string, Map<string, Visit>>();
  const historicalEvents = db.prepare(`
    SELECT record_id,step_id,passed,reason,occurred_at FROM pipeline_events
    WHERE julianday(occurred_at)<=julianday(?) ORDER BY julianday(occurred_at),rowid
  `).iterate(asOf) as Iterable<Event>;
  for (const event of historicalEvents) {
    if (observedRecords.has(event.record_id) || (scope && !scope.has(event.record_id)) || !order.has(event.step_id)) continue;
    const verdict = eventVerdict(event);
    if (!verdict) continue;
    const byStep = visits.get(event.record_id) ?? new Map<string, Visit>();
    byStep.set(event.step_id, { at: stamp(event.occurred_at), verdict });
    visits.set(event.record_id, byStep);
  }

  const columns = new Set((db.prepare('PRAGMA table_info(records)').all() as { name: string }[]).map(({ name }) => name));
  const projected = steps.map(({ id }) => [id, stepStatusColumn(id)] as const)
    .filter(([, name]) => columns.has(name));
  const fields = [
    '_row_id', 'updated_at', '_updated_at', 'disqualified_at', 'disqualified_gate',
    'sequence_status', 'suppressed', 'suppressed_at', ...projected.map(([, name]) => name),
  ];
  const records = db.prepare(`SELECT ${[...new Set(fields)].map((field) => `"${field}"`).join(',')} FROM records`)
    .iterate() as Iterable<RecordProjection>;
  const result: Station[] = [];
  for (const record of records) {
    const id = record._row_id;
    if (observedRecords.has(id) || (scope && !scope.has(id))) continue;
    const byStep = visits.get(id) ?? new Map<string, Visit>();
    const updated = [stamp(record.updated_at), stamp(record._updated_at)].sort().at(-1);
    if (updated && updated <= asOf) {
      for (const [step, column] of projected) {
        const verdict = projectionVerdict(record[column]);
        if (verdict && !byStep.has(step)) byStep.set(step, { at: updated, verdict });
      }
    }
    const gate = String(record.disqualified_gate || '');
    const droppedAt = stamp(record.disqualified_at);
    const dropped = Boolean(gate && droppedAt && droppedAt <= asOf);
    if (dropped) {
      const gateVisit = byStep.get(gate);
      byStep.set(gate, {
        at: gateVisit?.verdict === 'rejected' ? gateVisit.at : droppedAt,
        verdict: 'rejected',
      });
    }

    const history = [...byStep.entries()];
    for (const [stage, visit] of history) {
      if (visit.verdict === 'parked') continue;
      result.push({ record_id: id, stage, entered_at: visit.at, left_at: visit.at, outcome: visit.verdict, evidence: 'derived' });
    }
    const suppressedAt = stamp(record.suppressed_at);
    const suppressed = suppressedAt ? suppressedAt <= asOf : updated && updated <= asOf
      && !['', '0', 'false', 'no', 'off'].includes(String(record.suppressed ?? '').trim().toLowerCase());
    const optedOut = updated && updated <= asOf && record.sequence_status === 'opted_out';
    if (dropped || suppressed || optedOut) continue;
    const historicalDrop = history.some(([stage, visit]) => visit.verdict === 'rejected' && order.get(stage)?.on_fail === 'drop');
    if (historicalDrop) continue;

    const frontier = history.reduce<{ stage: string; visit: Visit; index: number } | undefined>((current, [stage, visit]) => {
      const index = order.get(stage)?.index;
      if (index === undefined || (current && current.index > index) || visit.verdict === 'rejected') return current;
      return { stage, visit, index };
    }, undefined);
    if (!frontier || (frontier.visit.verdict === 'passed' && frontier.index === steps.length - 1)) continue;
    result.push({
      record_id: id, stage: frontier.stage, entered_at: frontier.visit.at, left_at: null, outcome: null, evidence: 'derived',
    });
  }
  return result;
};
