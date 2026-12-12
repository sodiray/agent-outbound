import { createHash } from 'node:crypto';
import { contactQueueForWait } from '../runtime/factory-queue.js';
import type Database from 'better-sqlite3';
import { refusalCode, type RefusalCode } from './factory-line.js';

type Db = Database.Database;
export type ToolFailure = {
  category: string; retryable: boolean; wake_at: string | null; site_unreachable: boolean; sample: string; refusal?: RefusalCode; originalPending?: boolean; connectWait?: boolean; originDeferred?: boolean; rowTransport?: boolean; discoveryHold?: boolean;
};
export type SliceToolFailure = ToolFailure & { step: string; record_id: string; transport_attempt?: number };
type FaultEnvelope = { retryable?: unknown; category?: unknown; service?: unknown; failures?: { category?: unknown; service?: unknown }[] };
const hours = 3_600_000;
export const contactRetryMs = 10_000;
export const isProviderTransportWait = (category: string) => category === 'provider_transport';
export const custodyWake = (at: string) => new Date(Date.parse(at) + hours / 2).toISOString();
export const transportWake = (at: string, attempt: number) =>
  new Date(Date.parse(at) + Math.min(360, 5 * 3 ** (attempt - 1)) * 60_000).toISOString();
export const toolErrorWake = (at: string) => new Date(Date.parse(at) + 6 * hours).toISOString();
const dns = /^(?:dns(?:_.*)?|nxdomain|enotfound|eai_noname|err_name_not_resolved)$/i;
const block = /^(?:http_403|http_429|.*bot[-_ ]?block.*)$/i;
const categoryName = (value: unknown) =>
  typeof value === 'string' && /^[a-z0-9_-]{1,64}$/i.test(value) ? value.toLowerCase() : '';
const cleanSample = (reason: string) => reason
  .replace(/\(node:\d+\) ExperimentalWarning:[^\n]*?(?=\s*\(Use [^\n]*?show where the warning was created\)|\n|$)/g, '')
  .replace(/\(Use [^\n]*?show where the warning was created\)/g, '')
  .replace(/\s+/g, ' ').trim().slice(0, 1000);

export const classifyToolFailure = (reason: string, at: string, siteFetch = false): ToolFailure => {
  const sample = cleanSample(reason);
  if (/Command provider [^\n]*? exited with 1.*stderr:\s*no_known_mailboxes:/i.test(sample)) {
    return {category:'no_known_mailboxes',retryable:false,wake_at:null,site_unreachable:false,discoveryHold:true,sample};
  }
  if (/Command provider .*? exited with /i.test(reason) && /factory_discovery_backoff:/i.test(reason)) {
    return { category:'bucket_backoff', retryable:true, wake_at:new Date(Date.parse(at) + 60_000).toISOString(),
      site_unreachable:false, sample };
  }
  const match = /(?:retryable )?enrichment error:\s*(\{[^\n]*\})/i.exec(reason);
  const payload: FaultEnvelope | null = (() => {
    if (!match) return null;
    try { return JSON.parse(match[1]) as FaultEnvelope; } catch { return null; }
  })();
  const categories = Array.isArray(payload?.failures)
    ? payload.failures.map((failure) => categoryName(failure?.category)).filter(Boolean)
    : [categoryName(payload?.category)].filter(Boolean);
  const faults = Array.isArray(payload?.failures) ? payload.failures
    : payload?.category ? [payload] : [];
  const firstPartyDns = categories.length > 0 && categories.every((name) => dns.test(name))
    && faults.every((item) => !item?.service || item.service === 'first_party');
  const site_unreachable = siteFetch && firstPartyDns;
  const isProvider = (item: NonNullable<FaultEnvelope['failures']>[number]) =>
    Boolean(item?.service) && item.service !== 'first_party';
  const providerThrottle = faults.some((item) => isProvider(item)
    && ['http_429', 'rate_limited', 'too_many_requests'].includes(categoryName(item?.category)));
  const providerDenied = faults.some((item) => isProvider(item) && categoryName(item?.category) === 'http_403');
  const firstPartyBlock = faults.some((item) => item?.service === 'first_party' && block.test(categoryName(item.category)));
  const guard = refusalCode(reason);
  const refusal = providerThrottle ? 'rate_limited' : guard === 'rate_limited' && firstPartyBlock ? undefined : guard;
  const interval = (name: string) => block.test(name) ? 24 : dns.test(name) ? 0 : 6;
  const primary = [...categories].sort((a,b) => interval(b) - interval(a))[0];
  const http = /\bHTTP[ _]([45]\d\d)\b/i.exec(reason)?.[1];
  const transport = /^(?:monid_timeout|(?:und_err_)?connect_timeout|connection|fetch_failed|timeout|http_5\d\d)$/i;
  const originalPending = /Command provider [^\n]*? exited with /i.test(reason) &&
    /Monid submit is awaiting an acknowledged run ID|\b(?:monid_ack_pending|monid_lease_expired)\b/i.test(reason);
  const providerTransport = !refusal && !originalPending && (faults.some((item) => isProvider(item) && transport.test(categoryName(item.category)))
    || (!faults.some((item) => item?.service === 'first_party')
      && /\b(?:monid_timeout|monid request timed out; retry the tool step|fetch failed|(?:und_err_)?connect_timeout)\b|Command provider [^\n]*? timed out after /i.test(sample)));
  const reportedRetry = /Command provider [^\n]*? exited with 1\b[^\n]*?\bstderr:\s*retryable enrichment error\b[:\s-]*(.*)/i.exec(reason);
  if (reportedRetry) {
    const detail = reportedRetry[1].trim();
    const plain = /^(?:category[=:]\s*)?([a-z0-9_-]+)(?=$|[:;])/i.exec(detail)?.[1];
    const category = primary || (detail.startsWith('{') ? 'provider_transport' : categoryName(plain)) || 'provider_transport';
    const custody = originalPending || providerTransport || ['monid_timeout', 'provider_transport'].includes(category);
    return {
      category, retryable: true, site_unreachable: false, rowTransport: true, sample,
      ...(custody ? { originalPending: true } : {}),
      wake_at: custody ? custodyWake(at) : new Date(Date.parse(at) + (interval(category) || 6) * hours).toISOString(),
    };
  }
  const category = providerTransport ? 'provider_transport' : primary || (http ? `http_${http}` : /\b(?:timed out|timeout|etimedout)\b/i.test(reason) ? 'timeout' : 'tool_failure');
  const retryable = payload?.retryable === true && !site_unreachable && !refusal && !providerDenied;
  const connectWait = retryable && /^(?:und_err_)?connect_timeout$/i.test(category);
  const originDeferred = siteFetch && retryable && faults.length > 0
    && faults.every((item) => item.service === 'first_party')
    && /^(?:http_5\d\d|(?:und_err_)?connect_timeout|econnreset|etimedout|timeout|und_err_socket)$/i.test(category);
  return { category, retryable, site_unreachable, sample, ...(refusal ? { refusal } : {}),
    ...(originalPending ? { originalPending } : {}), ...(connectWait ? { connectWait } : {}),
    ...(originDeferred ? { originDeferred } : {}),
    wake_at: retryable ? new Date(Date.parse(at) + (interval(category) || 6) * hours).toISOString() : null };
};

type WakeRow = { record_id: string; step_id: string; occurred_at: string; wake_at: string };
type LegacyRow = Pick<WakeRow, 'record_id' | 'step_id' | 'occurred_at'> & { error: string };
export const readRetryWindows = (db: Db, asOf: string, stepIds: Set<string>, includeElapsed = false) => {
  const rows = new Map<string, WakeRow>();
  const key = (row: WakeRow | LegacyRow) => JSON.stringify([row.record_id,row.step_id]);
  const joinedPass = `AND NOT EXISTS (SELECT 1 FROM pipeline_events p
    WHERE p.record_id=e.record_id AND p.step_id=e.step_id AND p.passed=1
      AND COALESCE(p.reason,'') NOT LIKE 'skipped:%' AND p.occurred_at>e.occurred_at AND p.occurred_at<=?)`;
  const persisted = db.prepare(`SELECT e.record_id,e.step_id,e.occurred_at,e.wake_at FROM pipeline_events e
    WHERE e.occurred_at<=? AND COALESCE(e.wake_at,'')<>'' AND e.passed=0
    ${includeElapsed ? '' : 'AND e.wake_at>?'} ${joinedPass}
    ORDER BY e.occurred_at,e.rowid`).all(asOf, ...(includeElapsed ? [] : [asOf]), asOf) as WakeRow[];
  for (const row of persisted) if (stepIds.has(row.step_id)) rows.set(key(row),row);
  const hasErrors = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='errored_events'").get();
  if (!hasErrors) return [...rows.values()];
  const legacy = db.prepare(`SELECT e.record_id,e.step_id,e.occurred_at,e.error FROM errored_events e
    WHERE e.kind='enrich' AND e.occurred_at<=? AND e.error LIKE '%enrichment error:%'
      ${includeElapsed ? '' : 'AND e.occurred_at>=?'} ${joinedPass}
      AND NOT EXISTS (SELECT 1 FROM errored_events newer WHERE newer.record_id=e.record_id
        AND newer.step_id=e.step_id AND newer.occurred_at<=? AND (newer.occurred_at>e.occurred_at
          OR (newer.occurred_at=e.occurred_at AND newer.rowid>e.rowid)))
    ORDER BY e.occurred_at,e.rowid`).all(asOf, ...(includeElapsed ? [] : [new Date(Date.parse(asOf) - 24 * hours).toISOString()]), asOf, asOf) as LegacyRow[];
  for (const item of legacy) {
    if (!stepIds.has(item.step_id) || (rows.get(key(item))?.occurred_at ?? '') >= item.occurred_at) continue;
    const failure = classifyToolFailure(item.error, item.occurred_at);
    if (failure.wake_at && (includeElapsed || failure.wake_at > asOf)) rows.set(key(item), {
      record_id: item.record_id, step_id: item.step_id, occurred_at: item.occurred_at, wake_at: failure.wake_at,
    });
  }
  return [...rows.values()];
};

const noMailboxReason = 'deferred:no_known_mailboxes:';
export const noMailboxEvent = (row:Record<string,unknown>) => noMailboxReason + createHash('sha256')
  .update(JSON.stringify([row.domain,row.website,row.site_urls,row.site_text].map((value)=>String(value ?? '')))).digest('hex');
export const readNoMailboxHolds = (db:Db,asOf:string) => (db.prepare(`
  SELECT r.*, e.step_id AS held_step, e.reason AS held_reason FROM pipeline_events e JOIN records r ON r._row_id=e.record_id
  WHERE e.occurred_at<=? AND e.passed=0 AND e.reason LIKE 'deferred:no_known_mailboxes:%'
  AND NOT EXISTS (SELECT 1 FROM pipeline_events p WHERE p.record_id=e.record_id AND p.step_id=e.step_id
    AND p.passed=1 AND COALESCE(p.reason,'') NOT LIKE 'skipped:%' AND p.occurred_at>e.occurred_at AND p.occurred_at<=?)
`).all(asOf,asOf) as (Record<string,unknown> & {_row_id:string;held_step:string;held_reason:string})[])
  .filter((row)=>row.held_reason===noMailboxEvent(row))
  .map((row)=>({record_id:row._row_id,step_id:row.held_step}));

const transportReason = 'deferred:tool_error:provider_transport';
export const readTransportCooldowns = (db: Db, asOf: string) => {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pipeline_events'").get()) return [];
  const rows = db.prepare(`
    SELECT e.record_id,e.step_id,e.reason,e.occurred_at,e.wake_at FROM pipeline_events e
    WHERE e.occurred_at<=? AND e.passed=0 AND (e.reason=? OR e.reason GLOB ?)
      AND NOT EXISTS (SELECT 1 FROM pipeline_events p WHERE p.record_id=e.record_id AND p.step_id=e.step_id
        AND p.passed=1 AND COALESCE(p.reason,'') NOT LIKE 'skipped:%' AND p.occurred_at>e.occurred_at AND p.occurred_at<=?)
    ORDER BY e.occurred_at,e.rowid
  `).all(asOf,transportReason,`${transportReason}:*`,asOf) as (WakeRow & {reason:string})[];
  const latest = new Map(rows.map((row) => [JSON.stringify([row.record_id,row.step_id]),row]));
  return [...latest.values()].map(({reason,...row}) => {
    const attempt_count = Number(/^deferred:tool_error:provider_transport:retry:(\d+)$/.exec(reason)?.[1] ?? 1);
    return {...row,attempt_count,wake_at:reason.includes(':retry:') ? row.wake_at : transportWake(row.occurred_at,1)};
  });
};

export const readPendingToolOriginals = (db: Db, asOf: string, stepIds: Set<string>) => {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
  const sources = [
    { table: 'errored_events', filter: "(e.error LIKE '%monid_ack_pending%' OR e.error LIKE '%monid_lease_expired%' OR e.error LIKE '%Monid submit is awaiting an acknowledged run ID%')" },
    { table: 'pipeline_events', filter: "(e.reason='deferred:tool_error:provider_transport' OR e.reason GLOB 'deferred:tool_error:provider_transport:*')" },
    { table: 'refusals', filter: "e.code IN ('monid_ack_pending','monid_lease_expired')" },
  ].filter(({ table }) => exists.get(table));
  return sources.flatMap(({ table, filter }) => db.prepare(`SELECT DISTINCT e.record_id,e.step_id FROM ${table} e
    WHERE e.occurred_at<=? AND ${filter}
      AND NOT EXISTS (SELECT 1 FROM pipeline_events p WHERE p.record_id=e.record_id AND p.step_id=e.step_id
        AND p.passed=1 AND COALESCE(p.reason,'') NOT LIKE 'skipped:%' AND p.occurred_at>e.occurred_at AND p.occurred_at<=?)
    `).all(asOf,asOf) as Pick<WakeRow,'record_id'|'step_id'>[])
    .filter(({ step_id }) => stepIds.has(step_id));
};

const tally = (items: SliceToolFailure[]) => {
  const distinct = [...new Map(items.map((item) => [JSON.stringify([item.record_id,item.category]),item])).values()];
  return Object.fromEntries([...new Set(distinct.map((item) => item.category))].sort().map((category) =>
    [category, distinct.filter((item) => item.category === category).length]));
};

export const assessSliceToolFailures = (errors: SliceToolFailure[], size: number, previous: Set<string>) => {
  const queueWaits = errors.filter(({ category }) => category === 'lock_wait');
  const queues = new Set(queueWaits.map(({sample}) => contactQueueForWait(sample)));
  const whollyQueued = queues.size === 1 && !queues.has(undefined) && size > 0 && new Set(queueWaits.map(({ record_id }) => record_id)).size === size
    && errors.every(({ category }) => category === 'lock_wait');
  const queueKey = JSON.stringify([[...queues][0], 'lock_wait']);
  const providerWaits = errors.filter(({ category, originalPending, connectWait }) => originalPending || connectWait
    || category === 'monid_ack_pending' || isProviderTransportWait(category));
  const transportWait = size > 0 && new Set(providerWaits.map(({ record_id }) => record_id)).size === size
    ? providerWaits[0] : undefined;
  const operational = errors.filter((error) => error.category !== 'lock_wait' && error.category !== 'bucket_backoff' && !error.originDeferred && !error.rowTransport && !error.discoveryHold && !providerWaits.includes(error));
  const categories = new Set(operational.map(({ step, category }) => JSON.stringify([step, category])));
  if (whollyQueued) categories.add(queueKey);
  const deferred = errors.filter((error) => error.wake_at || error.discoveryHold);
  const byStep = [...new Set(operational.map((item) => item.step))].map((step) => {
    const items = operational.filter((item) => item.step === step);
    const nonDeferred = new Set(items.filter((item) => !item.retryable).map((item) => item.record_id)).size;
    const repeated = [...new Set(items.map((item) => item.category))]
      .filter((category) => previous.has(JSON.stringify([step, category]))).sort();
    const stop = (size > 0 && nonDeferred >= Math.ceil(size / 2)) || repeated.length > 0;
    const sample = (items.find((item) => repeated.includes(item.category)) ?? items[0]).sample;
    return { step, count: new Set(items.map((item) => item.record_id)).size, categories: tally(items),
      non_deferred: nonDeferred, retryable: items.every((item) => item.retryable), repeated, sample, stop };
  });
  return { categories, transportWait, repeatedQueue: whollyQueued && previous.has(queueKey) ? queueWaits[0] : undefined, deferred: { count: new Set(deferred.map((item) => item.record_id)).size, categories: tally(deferred) },
    stops: byStep.filter((step) => step.stop).map(({ stop: _stop, ...step }) => step) };
};

export type ToolStop = ReturnType<typeof assessSliceToolFailures>['stops'][number];
export const saveToolStops = (db: Db, stops: ToolStop[], at: string, runId: string) => db.transaction(() => {
  db.exec(`CREATE TABLE IF NOT EXISTS factory_tool_stops (
    id INTEGER PRIMARY KEY, step_id TEXT NOT NULL, count INTEGER NOT NULL,
    detail TEXT NOT NULL, evidence TEXT NOT NULL, occurred_at TEXT NOT NULL, run_id TEXT NOT NULL
  )`);
  const insert = db.prepare('INSERT INTO factory_tool_stops(step_id,count,detail,evidence,occurred_at,run_id) VALUES (?,?,?,?,?,?)');
  for (const stop of stops) insert.run(stop.step, stop.count, stop.sample, JSON.stringify(stop), at, runId);
}).immediate();
