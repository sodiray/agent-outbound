import { readDirectKeyPool } from './factory-direct-pool.js';
import { factoryMonidAcks } from './factory-monid-acks.js';
import { factoryMailboxRate } from './factory-mailboxes.js';
import { readContactQueue, verificationQueue } from '../orchestrator/runtime/factory-queue.js';
import { readSupervisor, supervisorLine } from './factory-supervisor-state.js';
import { readRetryWindows, readTransportCooldowns } from '../orchestrator/pipeline/factory-tool-errors.js';
import { factoryLedgerDay } from './factory-budget.js';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, join } from 'node:path';
import { readConfig } from '../orchestrator/lib/config.js';
import { flattenPipelineSteps } from '../orchestrator/lib/subpipelines.js';
import { getDbPath, resolveListDir } from '../orchestrator/runtime/paths.js';
import { openListDb } from '../orchestrator/runtime/db.js';
import { baselineFactoryClears, canaryState, canaryWindow, configDigest, ensureFactorySchema, hasFactoryTable } from '../orchestrator/pipeline/factory-line.js';

import { yieldStatus } from '../orchestrator/pipeline/yield-contracts.js';
import { deriveStations, type Station } from './factory-history.js';
import { factoryRunWindow, readFactoryStall, readWalletObservations, refreshWalletObservations } from './factory-observations.js';
import { resolveActiveContactId } from '../orchestrator/policy/load-contacts.js';

type Row = Record<string, unknown>;
type Section = { rows: Row[]; as_of: string };
const hour = 3_600_000;

const text = (value: unknown) => String(value ?? '').trim();
const canaryContact = (record: Row, contact?: Row) => {
  const recordEmail = text(record.contact_email);
  const leadEmail = text(record.lead_email);
  const recordedType = text(record.contact_type);
  const laneEmail = leadEmail || (recordedType === 'shared_inbox' ? text(record.shared_inbox_email) : '');
  const email = contact ? text(contact.email) : laneEmail || recordEmail;
  const sameMailbox = (candidate: string) => email !== '' && email.toLowerCase() === candidate.toLowerCase();
  const laneMailbox = sameMailbox(laneEmail);
  const canonicalMailbox = sameMailbox(recordEmail);
  const scoped = sameMailbox(laneEmail || recordEmail);
  const type = text(contact?.contact_type) || (scoped ? recordedType : '');
  const shared = type === 'shared_inbox';
  const hasContact = Boolean(type || contact || email);
  const verifier = laneMailbox
    ? text(record.bounceban_verdict) || text(record.contactout_verdict) || text(record.hunter_verdict) : '';
  return {
    contact_name: contact ? text(contact.full_name) || text(contact.name)
      : text(laneEmail ? record.lead_name : record.contact_name),
    contact_title: text(contact ? contact.title : laneEmail ? record.lead_title : record.contact_title),
    contact_email: email,
    contact_type: hasContact ? (shared ? 'shared_inbox' : 'person') : '',
    email_readiness: text(contact?.email_readiness) || (scoped ? text(record.email_readiness) : ''),
    email_verification_status: contact ? text(contact.email_verification_status)
      : verifier || (canonicalMailbox ? text(record.email_verification_status) : ''),
    identity_verdict: text(contact?.identity_verdict) || text(contact?.verification_verdict)
      || (scoped && !shared ? text(record.identity_verdict) || text(record.verification_verdict) : ''),
  };
};

export const assertFactoryRunning = (listDir: string, policy?: Parameters<typeof canaryState>[1]) => {
  if (!policy || !existsSync(getDbPath(listDir))) return;
  const db = openListDb({ listDir, readonly: true });
  try {
    if (canaryState(db, policy, new Date().toISOString()).stopped) {
      throw new Error('ANDON stopped: record a named decision with ao canary resume before starting new work.');
    }
  } finally {
    db.close();
  }
};

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const half = Math.floor(sorted.length / 2);
  if (!sorted.length) return null;
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
};

const minutes = (ms: number | null) => ms === null ? null : Math.round(ms / 6_000) / 10;

const stationEvidence = (entries: Station[]) => {
  const kinds = new Set(entries.map((entry) => entry.evidence));
  return kinds.size === 2 ? 'mixed' : kinds.values().next().value ?? 'unobserved';
};

const spendPolicy = (listDir: string, lane: string, timezone?: string) => {
  const path = join(listDir, '..', '..', 'shared', 'spend-caps.json');
  if (process.env.AGENCY_SPEND_LEDGER !== '1' || !existsSync(path)) {
    return { share: null, zone: timezone || 'UTC' };
  }
  const caps = JSON.parse(readFileSync(path, 'utf8'));
  const share = caps?.lanes && Object.hasOwn(caps.lanes, lane) ? caps.lanes[lane] : null;
  return { share: typeof share === 'number' && Number.isFinite(share) && share >= 0 ? share : null, zone: caps.timezone };
};

export const readFactoryRefusals = (db: ReturnType<typeof openListDb>, cutoff: string, asOf: string) => {
  const toolStops = hasFactoryTable(db, 'factory_tool_stops');
  const refusals = hasFactoryTable(db, 'refusals') ? db.prepare(`
    SELECT code,count(*) AS count FROM refusals WHERE occurred_at BETWEEN ? AND ?
    GROUP BY code ORDER BY count DESC,code
  `).all(cutoff, asOf) as Row[] : [];
  if (toolStops) {
    const toolRows = db.prepare(`SELECT step_id, count, detail, evidence, occurred_at
      FROM factory_tool_stops WHERE occurred_at BETWEEN ? AND ? ORDER BY id DESC`).all(cutoff,asOf) as {
      step_id: string; count: number; detail: string; evidence: string; occurred_at: string;
    }[];
    const byStep = new Map<string, Row>();
    for (const row of toolRows) {
      const existing = byStep.get(row.step_id);
      const evidence = JSON.parse(row.evidence);
      const categories = { ...(existing?.categories as Record<string, number> | undefined) };
      for (const [key, count] of Object.entries(evidence.categories as Record<string, number>)) categories[key] = (categories[key] ?? 0) + count;
      byStep.set(row.step_id, { code: 'tool_error', step_id: row.step_id,
        count: Number(existing?.count ?? 0) + row.count, categories, retryable: (existing?.retryable ?? true) && evidence.retryable,
        detail: existing?.detail ?? row.detail });
    }
    refusals.push(...byStep.values());
  }
  return refusals;
};

const statusLane = (listDir: string, asOf: string, cutoff: string, selectedStage: string, topics: string[]) => {
  const { config, errors } = readConfig(listDir);
  if (errors.length) throw new Error(`Invalid config: ${errors.join('; ')}`);
  const db = openListDb({ listDir, readonly: true });
  try {
    const now = Date.parse(asOf);
    const run = factoryRunWindow(listDir, now);
    const supervisor = readSupervisor(listDir, now);
    const contacts = readContactQueue();
    const verification = readContactQueue(verificationQueue);
    const hasStations = hasFactoryTable(db, 'stage_transitions');
    const observed = (hasStations ? db.prepare(`
      SELECT record_id,stage,entered_at,left_at,outcome,'observed' AS evidence FROM stage_transitions
      WHERE entered_at<=? ORDER BY id
    `).all(asOf) : []) as Station[];
    const steps = flattenPipelineSteps(config);
    const stepIds = [...new Map(steps.map((step) => [String(step.id), { ...step, id: String(step.id) }])).values()];
    const retryWindows = selectedStage ? readRetryWindows(db,asOf,new Set(stepIds.map(({id}) => id))) : [];
    const transitions = [
      ...observed.filter((entry) => !entry.stage.startsWith('@')),
      ...deriveStations(db, stepIds, asOf, new Set(observed.filter((entry) => entry.stage !== '@baseline').map((entry) => entry.record_id))),
    ];
    const refusals = readFactoryRefusals(db, cutoff, asOf);
    const stages = [...new Map([
      ...stepIds.map((step) => [step.id, [] as Station[]] as const),
      ...transitions.map((event) => [event.stage, [] as Station[]] as const),
    ])];
    const byStage = new Map(stages);
    for (const event of transitions) byStage.get(event.stage)?.push(event);
    const activeIds = new Set(run?.ended === null ? run.slice?.ids : []);
    const stationed = [...byStage].map(([stage, entries]) => {
      const waiting = entries.filter((event) => !event.left_at || event.left_at > asOf);
      const advanced = entries.filter((event) => event.left_at && event.left_at <= asOf && event.outcome === 'passed');
      const rejected = entries.filter((event) => event.left_at && event.left_at <= asOf && event.outcome === 'rejected');
      const ages = waiting.map((event) => now - Date.parse(event.entered_at));
      const oldest = ages.reduce((max, age) => Math.max(max, age), 0);
      const last = advanced.reduce((max, event) => Math.max(max, Date.parse(event.left_at)), 0);
      const backlog = waiting.filter(({ record_id }) => !activeIds.has(record_id));
      return {
        stage, waiting: entries.length ? waiting.length : null, median_age_min: minutes(median(ages)),
        oldest_age_min: waiting.length ? minutes(oldest) : null,
        advanced_1h: advanced.filter((event) => Date.parse(event.left_at) > now - hour).length,
        advanced: advanced.length, rejected: rejected.length,
        yield: advanced.length + rejected.length ? advanced.length / (advanced.length + rejected.length) : null,
        last_advanced: last ? new Date(last).toISOString() : null,
        backlog: backlog.length,
        backlog_oldest_min: backlog.length ? minutes(backlog.reduce((oldest,event) => Math.max(oldest,now - Date.parse(event.entered_at)),0)) : null,
        evidence: stationEvidence(entries),
      };
    });
    const latestAdvance = stationed.map((stage) => stage.last_advanced).filter(Boolean).sort().at(-1);
    const { rows: _rows, count: _count, ...canary } = config.canary
      ? canaryWindow(db, config.canary, configDigest(listDir), asOf)
      : { rows: [], count: null, enabled: false, stopped: false };
    const liveStall = readFactoryStall(db,run,now);
    const flags = [
      ...(liveStall ? [liveStall] : []),
      ...(canary.stopped ? [{ flag: 'ANDON', stage: null }] : []),
    ];
    const backlog = stationed.filter((entry) => entry.backlog > 0).map((entry) =>
      ({ flag:'BACKLOG', stage:entry.stage, waiting:entry.backlog, oldest_age_min:entry.backlog_oldest_min }));
    const lane = config.list?.name || basename(listDir);
    const { share, zone } = spendPolicy(listDir, lane, config.operations?.timezone);
    const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
    const dayKey = (value: string) => dayFormat.format(new Date(value));
    const day = dayKey(asOf);
    const items = db.prepare('SELECT occurred_at,usd_cost FROM cost_events WHERE occurred_at BETWEEN ? AND ?')
      .all(new Date(now - 48 * hour).toISOString(), asOf) as { occurred_at: string; usd_cost: number }[];
    const reserved = db.prepare(`
      SELECT COALESCE(SUM(reserved_usd),0) AS usd FROM cost_reservations
      WHERE created_at<=? AND (COALESCE(settled_at,'')='' OR settled_at>?)
      AND (COALESCE(released_at,'')='' OR released_at>?)
    `).get(asOf, asOf, asOf) as { usd: number };
    const native = items.filter((item) => dayKey(item.occurred_at) === day)
      .reduce((sum, item) => sum + item.usd_cost, 0);
    const ledger = factoryLedgerDay(listDir, lane, day, asOf);
    const spend = { day, timezone: zone, spent_usd: native + (ledger?.booked_usd ?? 0),
      reserved_usd: reserved.usd + (ledger?.open_usd ?? 0), share_usd: share,
      ...(ledger ? { ao_spend_usd: native, ledger_billed_usd: ledger.billed_usd,
        ledger_unbilled_usd: ledger.unbilled_usd, monid_billed_usd: ledger.monid_billed_usd,
        monid_unbilled_usd: ledger.monid_unbilled_usd, ledger_requests: ledger.requests } : {}) };
    const stageEntries = byStage.get(selectedStage) ?? [];
    const details = stageEntries.filter((event) => !event.left_at || event.left_at > asOf)
      .map((event) => ({ record_id: event.record_id, entered_at: event.entered_at, age_min: minutes(now - Date.parse(event.entered_at)),
        evidence: event.evidence, wake_at: retryWindows.find((row) => row.record_id === event.record_id && row.step_id === event.stage)?.wake_at ?? null }));
    const stageMetrics = stationed.find(({ stage }) => stage === selectedStage);
    const refusalTotal = refusals.reduce((sum, item) => sum + Number(item.count), 0);
    const stageRefusals = selectedStage && hasFactoryTable(db, 'refusals') ? db.prepare(`
      SELECT record_id,code,detail,occurred_at FROM refusals WHERE step_id=? AND occurred_at<=?
      ORDER BY occurred_at DESC,id DESC LIMIT 10
    `).all(selectedStage, asOf) as Row[] : [];
    if (selectedStage && hasFactoryTable(db, 'factory_tool_stops')) stageRefusals.push(...db.prepare(`
      SELECT 'tool_error' AS code,step_id,count,detail,occurred_at FROM factory_tool_stops
      WHERE step_id=? AND occurred_at<=? ORDER BY occurred_at DESC,id DESC LIMIT 10`).all(selectedStage,asOf) as Row[]);
    const available: Record<string, Row[]> = {
      stages: stationed.map(({ stage, waiting, median_age_min, oldest_age_min, advanced_1h, yield: passRate, evidence }) =>
        ({ stage, waiting, median_age_min, oldest_age_min, advanced_1h, yield: passRate, evidence })),
      refusals,
      spend: [spend],
      canary: [canary],
      stalls: [...flags, ...backlog, { flag: 'FLOW', last_advanced: latestAdvance ?? null, since_advanced_min: latestAdvance ? minutes(now - Date.parse(latestAdvance)) : null }],
      yield: topics.includes('yield') ? yieldStatus(db, listDir, config, configDigest(listDir), asOf) : [],
      stage: [stageMetrics ?? { stage: selectedStage, waiting: null, evidence: 'unobserved' }, ...details, ...stageRefusals],
      supervisor: supervisor ? [supervisor] : [],
      transport: (() => {
        if (!topics.includes('transport')) return [];
        const active = readTransportCooldowns(db,asOf);
        const next = active.filter(({wake_at}) => wake_at > asOf).map(({wake_at}) => wake_at).sort()[0] ?? null;
        return [{ rows:new Set(active.map(({record_id}) => record_id)).size,
          cooling_rows:new Set(active.filter(({wake_at}) => wake_at > asOf).map(({record_id}) => record_id)).size,
          eligible_rows:new Set(active.filter(({wake_at}) => wake_at <= asOf).map(({record_id}) => record_id)).size,
          next_eligible_at:next }];
      })(),
      queue: [{ queue: 'provider:contacts', ...contacts }, { queue:verificationQueue, ...verification }],
      summary: [
        ...stationed.filter(({ stage }) => stepIds.some(({ id }) => id === stage))
          .map(({ stage, waiting, oldest_age_min }) => ({ station: stage, waiting_or_status: waiting, oldest_min: oldest_age_min })),
        { station: 'Refusals · spend', waiting_or_status: `${refusalTotal} · $${spend.spent_usd.toFixed(2)} / ${share === null ? '—' : `$${share.toFixed(2)}`}` },
        { station: 'Flow', waiting_or_status: flags.length
          ? `${flags.at(-1)?.flag === 'ANDON' ? 'ANDON' : `STALL ${flags[0]?.stage}`}${flags.length > 1 ? ` (+${flags.length - 1})` : ''}`
          : 'clear' },
        ...(backlog.length ? [{ station: 'Backlog', waiting_or_status: `${backlog.reduce((sum, row) => sum + row.waiting, 0)} waiting outside live slice`,
          oldest_min: Math.max(...backlog.map((row) => row.oldest_age_min ?? 0)) }] : []),
        ...(supervisor ? [{ station: 'Supervisor', waiting_or_status: supervisorLine(supervisor) }] : []),
        { station: 'Contacts FIFO', waiting_or_status: `depth ${contacts.depth} · waiting ${contacts.waiting} · holders ${contacts.holders.map((holder) => `${holder.lane ?? 'unknown lane'} (PID ${holder.pid})`).join(', ') || 'none'}${contacts.buckets.length ? ' · ' + contacts.buckets.map(({bucket, holders, waiting}) => `${bucket} ${holders} held/${waiting} waiting`).join(' · ') : ''}` },
        ...(process.env.AO_FACTORY_VERIFICATION_BINDING ? [{ station:'Verification FIFO',
          waiting_or_status: `depth ${verification.depth} · waiting ${verification.waiting} · holder ${verification.holder?.lane ?? verification.holder?.pid ?? 'none'}` }] : []),
        { station: 'Canary' , waiting_or_status: 'confidence' in canary
          ? `c${canary.confidence} · ${Math.round(canary.fraction * 100)}% · next ${canary.next_in ?? '—'}` : 'off' },
      ],
    };
    if (topics.includes('acks')) available.acks = factoryMonidAcks(listDir, String(config.list?.name || basename(listDir)), now);
    if (topics.includes('wallets')) available.wallets = readWalletObservations(listDir, asOf);
    return { available, alerted: flags.length > 0 };
  } finally {
    db.close();
  }
};

const defaultTopics = ['summary'];
export const fullStatusTopics = ['stages', 'refusals', 'spend', 'wallets', 'canary', 'stalls', 'yield', 'supervisor', 'queue', 'mailboxes', 'acks', 'transport', 'provider_keys'];

const statusDirectories = (list: string, all: boolean) => {
  const parent = resolveListDir(list || '.');
  if (all && existsSync(getDbPath(parent))) return [parent];
  return all ? readdirSync(parent, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => join(parent, entry.name)).filter((dir) => existsSync(getDbPath(dir))) : [resolveListDir(list)];
};

export const refreshStatusWallets = async (list: string, all: boolean) => {
  for (const directory of statusDirectories(list, all)) {
    const { config, errors } = readConfig(directory);
    if (errors.length) throw new Error(`Invalid config: ${errors.join('; ')}`);
    if (config.factory_run && existsSync(getDbPath(directory))) {
      await refreshWalletObservations(directory, config.factory_run.wallets);
    }
  }
};

export const statusCommand = ({ list, all, flags, asOf, since, stage }: {
  list: string; all: boolean; flags: string[]; asOf: string; since: string; stage: string;
}) => {
  const timestamp = asOf ? Date.parse(asOf) : Date.now();
  if (!Number.isFinite(timestamp)) throw new Error('Invalid --as-of timestamp.');
  const stamp = new Date(timestamp).toISOString();
  const interval = /^(\d+)(m|h|d)$/.exec(since);
  if (!interval || Number(interval[1]) < 1) throw new Error('Use --since with a duration such as 30m, 1h or 1d.');
  const cutoff = new Date(timestamp - Number(interval[1]) * ({ m: 60_000, h: hour, d: 24 * hour })[interval[2]]).toISOString();
  const directories = statusDirectories(list, all);
  if (!directories.length) throw new Error('No list databases found in the selected directory.');
  const topics = flags.length ? [...new Set(flags)] : defaultTopics;
  const reports = directories.map((directory) => ({ lane: basename(directory), ...statusLane(directory, stamp, cutoff, stage, topics) }));
  const sections = Object.fromEntries(topics.map((topic) => [topic, {
    rows: reports.flatMap(({ lane, available }) => {
      const rows = available[topic] ?? [];
      return all ? (rows.length || topic === 'yield' ? rows : [{ count: 0 }]).map((row) => ({ lane, ...row })) : rows;
    }),
    as_of: stamp,
  }]));
  if (topics.includes('provider_keys')) sections.provider_keys = {rows:readDirectKeyPool(),as_of:stamp};
  if (topics.includes('mailboxes')) sections.mailboxes = { rows:factoryMailboxRate(directories[0],timestamp),as_of:stamp };
  return { sections, alerted: reports.some((report) => report.alerted) };
};

const cell = (value: unknown) => value === null || value === undefined ? '—' :
  (Array.isArray(value) ? value.join(', ') : typeof value === 'object' ? JSON.stringify(value) : String(value)).replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ');
export const statusMarkdown = (sections: Record<string, Section>) => Object.entries(sections).map(([topic, section]) => {
  const rowsForOutput = topic === 'queue' ? section.rows.map(({holders, buckets, holder, ...row}) => ({
    ...row,
    holders: (holders as {lane: string | null; pid: number; bucket: string | null}[])
      .map((item) => `${item.lane ?? item.pid}${item.bucket ? ` (${item.bucket})` : ''}`).join(', ') || 'none',
    buckets: (buckets as {bucket: string; holders: number; waiting: number}[])
      .map((item) => `${item.bucket} ${item.holders} held/${item.waiting} waiting`).join(' · ') || 'none',
  })) : section.rows;
  const cols = [...new Set(rowsForOutput.flatMap(Object.keys))];
  const rows = cols.length ? rowsForOutput : [{ result: 'none' }];
  const headers = cols.length ? cols : ['result'];
  const table = (values: unknown[]) => `| ${values.map(cell).join(' | ')} |`;
  return [
    `## ${topic}`, '', table(headers), table(headers.map(() => '---')),
    ...rows.map((row) => table(headers.map((key) => row[key]))), '', `As of ${section.as_of}`, '',
  ].join('\n');
}).join('\n');

export const canaryCommand = ({ action, list, sequence, verdict, note, decision, reviewer, includeVoid = false, fromSeq = 0, throughSeq = 0, legacyIds = '', through = '' }: {
  action: string; list: string; sequence: number; verdict: string; note: string; decision: string; reviewer: string;
  includeVoid?: boolean; fromSeq?: number; throughSeq?: number; legacyIds?: string; through?: string;
}) => {
  if (!['list', 'show', 'review', 'resume', 'void', 'baseline'].includes(action)) throw new Error('Use canary list, show, review, resume, void, or baseline.');
  if (['show', 'review'].includes(action) && (!Number.isSafeInteger(sequence) || sequence < 1)) {
    throw new Error('A positive canary batch sequence is required.');
  }
  const listDir = resolveListDir(list);
  const { config, errors } = readConfig(listDir);
  if (errors.length) throw new Error(`Invalid config: ${errors.join('; ')}`);
  if (!config.canary) throw new Error('This list has no canary policy.');
  const db = openListDb({ listDir, readonly: action === 'list' || action === 'show' });
  const now = new Date().toISOString();
  const actor = reviewer.trim() || userInfo().username;
  try {
    if (action === 'baseline') {
      if (Boolean(legacyIds) !== Boolean(through)) throw new Error('Exact legacy repair needs both --legacy-ids and --through.');
      const ids = legacyIds ? readFileSync(legacyIds,'utf8').split(/\r?\n/).map(text).filter(Boolean) : undefined;
      if (ids && (!ids.length || new Set(ids).size !== ids.length)) throw new Error('Legacy baseline needs a nonempty list of unique row IDs.');
      ensureFactorySchema(db);
      return baselineFactoryClears({ db, listDir, config, now, ids, through: through || now });
    }
    if (action === 'list') {
      const batches = hasFactoryTable(db, 'canary_batches')
        ? db.prepare('SELECT * FROM canary_batches ORDER BY seq').all() as { verdict: string | null }[] : [];
      const voided_count = batches.filter((batch) => batch.verdict === 'void').length;
      const pending_count = batches.filter((batch) => batch.verdict === null).length;
      const { rows: _rows, count: _count, ...state } = canaryWindow(db, config.canary, configDigest(listDir), now);
      return { batches: includeVoid ? batches : batches.filter((batch) => batch.verdict !== 'void'), voided_count, pending_count, ...state };
    }
    if (action === 'show') return db.transaction(() => {
      if (!hasFactoryTable(db, 'canary_batches')) throw new Error(`No canary batch ${sequence}.`);
      const batch = db.prepare('SELECT * FROM canary_batches WHERE seq=?').get(sequence) as { id: number } | undefined;
      if (!batch) throw new Error(`No canary batch ${sequence}.`);
      const records = db.prepare(`
        SELECT r.*,m.record_id
        FROM canary_members m LEFT JOIN records r ON r._row_id=m.record_id
        WHERE m.batch_id=? ORDER BY m.record_id
      `).all(batch.id) as Row[];
      const selectContact = hasFactoryTable(db, 'contacts') ? db.prepare(`
        SELECT * FROM contacts WHERE row_id=?
        ORDER BY CASE WHEN contact_id=? THEN 0 WHEN id=? AND id!='' THEN 1 ELSE 2 END,
          is_primary DESC, created_at, contact_id LIMIT 1
      `) : null;
      const members = records.map((record) => {
        const { record_id, business_name, domain, website, sequence_name, sequence_status,
          disqualified_gate, disqualify_reason, suppressed, config_sha } = record;
        const active = resolveActiveContactId(record);
        const contact = selectContact?.get(record_id, active, active) as Row | undefined;
        return { record_id, business_name, domain, website, ...canaryContact(record, contact),
          cms_match_basis: text(record.cms_match_basis), operating_model: text(record.operating_model),
          sequence_name, sequence_status, disqualified_gate, disqualify_reason, suppressed, config_sha };
      });
      const evidence = db.prepare(`
        SELECT e.record_id,e.step_id,e.kind,e.passed,e.reason,e.occurred_at FROM pipeline_events e
        JOIN canary_members m ON m.record_id=e.record_id
        JOIN canary_batches b ON b.id=m.batch_id
        JOIN stage_transitions t ON t.id=(SELECT MAX(s.id) FROM stage_transitions s
          WHERE s.record_id=m.record_id AND s.config_sha=b.config_sha AND s.id<=b.through_transition
            AND s.stage IN ('@terminal','@canary_arrival'))
        WHERE m.batch_id=? AND e.occurred_at<=t.entered_at ORDER BY e.occurred_at
      `).all(batch.id);
      return { batch, members, evidence };
    })();
    const first = fromSeq || sequence;
    const last = throughSeq || first;
    const invalidVoidRange = !Number.isSafeInteger(fromSeq) || !Number.isSafeInteger(throughSeq)
      || fromSeq < 0 || throughSeq < 0 || Boolean(fromSeq) !== Boolean(throughSeq) || (sequence > 0 && fromSeq > 0);
    if (action === 'void' && (invalidVoidRange || !Number.isSafeInteger(first) || !Number.isSafeInteger(last)
      || first < 1 || last < first || !note.trim())) {
      throw new Error('Use canary void LIST SEQ or --from-seq N --through-seq M with a note.');
    }
    if (action === 'resume' && !decision.trim()) throw new Error('A named --decision is required to resume.');
    if (action === 'review' && (!['pass', 'fail'].includes(verdict) || (verdict === 'fail' && !/\b(one-off|class)\b/i.test(note)))) {
      throw new Error('Use --verdict pass|fail; a fail requires --note describing the one-off or class.');
    }
    ensureFactorySchema(db);
    return db.transaction(() => {
      if (action === 'void') {
        const batches = db.prepare('SELECT id,seq,verdict FROM canary_batches WHERE seq BETWEEN ? AND ? ORDER BY seq')
          .all(first,last) as { id: number; seq: number; verdict: string | null }[];
        if (batches.length !== last-first+1 || batches.some(({ verdict }) => verdict !== null)) {
          throw new Error('Every batch in the void range must exist and be unreviewed.');
        }
        const members = db.prepare(`SELECT b.seq,m.record_id FROM canary_members m
          JOIN canary_batches b ON b.id=m.batch_id WHERE b.seq BETWEEN ? AND ? ORDER BY b.seq,m.record_id`)
          .all(first,last) as { seq: number; record_id: string }[];
        db.prepare("UPDATE canary_batches SET verdict='void',note=?,reviewed_by=?,reviewed_at=? WHERE seq BETWEEN ? AND ?")
          .run(note.trim(),actor,now,first,last);
        const { rows: _rows, count: _count, ...state } = canaryWindow(db, config.canary, configDigest(listDir), now);
        return { verdict: 'void', note: note.trim(), reviewer: actor, voided_at: now,
          sequences: batches.map(({ seq }) => seq), released_memberships: members.length,
          released_records: new Set(members.map(({ record_id }) => record_id)).size, members, ...state };
      }
      if (action === 'resume') {
        const supervisor = readSupervisor(listDir,Date.parse(now));
        const supervisedFailure = supervisor?.phase === 'stopped' && supervisor.reason === 'canary_fail'
          && Boolean(db.prepare(`SELECT 1 FROM canary_batches WHERE verdict='fail'
            AND seq>COALESCE((SELECT MAX(through_seq) FROM canary_decisions),0) LIMIT 1`).get());
        if (!canaryState(db, config.canary, now).stopped && !supervisedFailure) throw new Error('The lane is not stopped.');
        db.prepare(`
          INSERT INTO canary_decisions(through_seq,decision,decided_by,decided_at)
          SELECT COALESCE(MAX(seq),0),?,?,? FROM canary_batches WHERE reviewed_at IS NOT NULL AND verdict IN ('pass','fail')
        `).run(decision.trim(), actor, now);
      } else {
        const update = db.prepare(`
          UPDATE canary_batches SET verdict=?,note=?,reviewed_by=?,reviewed_at=? WHERE seq=? AND verdict IS NULL
        `).run(verdict, note.trim(), actor, now, sequence);
        if (!update.changes) throw new Error(`Canary batch ${sequence} is missing or already reviewed.`);
      }
      return canaryState(db, config.canary, now);
    }).immediate();
  } finally {
    db.close();
  }
};
