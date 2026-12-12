import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readConfig } from '../lib/config.js';
import { normalizeDomain, rowToRecordShape } from '../lib/record.js';
import { matchExcludeRule, normalizeExcludeRules } from '../lib/source-exclude.js';
import { assertListAccessForMutation } from '../policy/canary-isolation.js';
import { derivePhoneConfidence } from '../policy/evidence.js';
import { ensureRecordColumns, openListDb, upsertRecord } from '../runtime/db.js';
import { resolveListDir } from '../runtime/paths.js';

type Fields = Record<string, unknown>;
const asObject = (value: unknown): Fields => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a source membership object.');
  return value as Fields;
};
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const memberDomain = (value: unknown) => {
  const raw = text(value).toLowerCase().replace(/\.$/, '');
  if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9][a-z0-9-]*$/.test(raw)) {
    throw new Error('Every source member needs an exact hostname in domain.');
  }
  return normalizeDomain(raw);
};
const scalar = (value: unknown) => ['string','number','boolean'].includes(typeof value);
const allowedOutput = /^(?:business_name|manufacturer_name|address|city|state|zip|postal_code|country|domain|website|phone|google_place_id|place_id|source_[a-zA-Z0-9_]+|maps_[a-zA-Z0-9_]+)$/;

export const sourceMembership = ({ list, file, strategyId, dryRun, expectedSha }: {
  list: string; file: string; strategyId: string; dryRun: boolean; expectedSha?: string;
}) => {
  const listDir = resolveListDir(list);
  if (!dryRun) assertListAccessForMutation(listDir);
  const { config, errors } = readConfig(listDir);
  if (errors.length) throw new Error(errors.join('; '));
  const strategies = config.source?.strategies ?? [];
  const strategy = strategies.find((entry) => entry.id === strategyId && entry.kind === 'keyword_geo');
  if (!strategy) throw new Error('Select a configured keyword_geo strategy with --strategy.');
  const projection = Object.entries(strategy.output_map ?? {});
  if (projection.some(([key, path]) => !allowedOutput.test(key) || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(String(path)))) {
    throw new Error('Membership requires a flat sourcing-only strategy output_map.');
  }
  const bytes = readFileSync(file);
  const manifest = asObject(JSON.parse(bytes.toString('utf8')));
  const label = text(manifest.label);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/.test(label) || !Array.isArray(manifest.members) || !manifest.members.length) {
    throw new Error('Membership needs an immutable label and at least one member.');
  }
  const sha = createHash('sha256').update(bytes).digest('hex');
  if (expectedSha !== undefined && expectedSha !== sha) throw new Error('Source manifest SHA-256 did not match.');
  const at = new Date().toISOString();
  const members = manifest.members.map((member: unknown, index: number) => {
    const input = asObject(member);
    const domain = memberDomain(input.domain);
    const name = text(input.business_name || input.name || input.manufacturer_name);
    if (!name) throw new Error(`Member ${index + 1} has no business name.`);
    const website = new URL(text(input.source_website || input.website) || `https://${domain}/`);
    if (!['https:', 'http:'].includes(website.protocol) || website.username || website.password || normalizeDomain(website.href) !== domain) {
      throw new Error(`Member ${index + 1} has a website outside its domain.`);
    }
    const fields: Fields = { ...input, domain, website: website.href, source_website: website.href,
      name, business_name: name, manufacturer_name: text(input.manufacturer_name) || name, source_id: domain };
    const mapped = Object.fromEntries(projection.map(([key, field]) => {
      const value = fields[String(field)];
      if (!scalar(value)) throw new Error(`Member ${index + 1} lacks strategy field ${String(field)}.`);
      return [key, value];
    }));
    return {
      ...mapped, _row_id: randomUUID(), business_name: name, domain,
      source_website: website.href, source: strategy.kind, source_id: domain,
      source_query: text(input.source_keyword || manifest.term),
      sourced_at: at, source_pass: label,
      ...Object.fromEntries(['address','city','state','zip','country','source_keyword','source_metro','source_page','maps_type']
        .filter((key) => scalar(input[key]) && !Object.hasOwn(mapped,key)).map((key) => [key,input[key]])),
    };
  });
  const db = openListDb({ listDir, readonly: dryRun });
  try {
    const run = () => {
      const hasReceipts = db.prepare("SELECT 1 FROM sqlite_master WHERE name='source_membership_receipts'").get();
      const existing = hasReceipts ? db.prepare('SELECT sha256,strategy,receipt FROM source_membership_receipts WHERE label=?')
        .get(label) as {sha256:string; strategy:string; receipt:string} | undefined : undefined;
      if (existing && (existing.sha256 !== sha || existing.strategy !== strategyId)) throw new Error(`Source label ${label} is already bound to different bytes or strategy.`);
      if (existing && !dryRun) return { ...JSON.parse(existing.receipt), replay: true, inserted: 0,
        inserted_ids: [], rowid_range: null, planned_inserts: 0, original_receipt: JSON.parse(existing.receipt) };
      const cols = new Set((db.prepare('PRAGMA table_info(records)').all() as {name:string}[]).map(({name}) => name));
      const historical = db.prepare(`SELECT domain,website,${cols.has('source_website') ? 'source_website' : "'' AS source_website"} FROM records`).iterate() as Iterable<{domain:string; website:string; source_website:string}>;
      const known = new Set<string>();
      for (const row of historical) for (const value of [row.domain,row.website,row.source_website]) {
        if (value) known.add(normalizeDomain(value).replace(/\.$/, ''));
      }
      const seen = new Set<string>();
      const counts = { deduped_against_lane: 0, duplicate_members: 0, excluded: 0 };
      const rules = normalizeExcludeRules(config.source?.exclude);
      const candidates = members.filter((row) => {
        if (seen.has(row.domain)) { counts.duplicate_members += 1; return false; }
        seen.add(row.domain);
        if (known.has(row.domain)) { counts.deduped_against_lane += 1; return false; }
        if (matchExcludeRule({ row, rules, listDir })) { counts.excluded += 1; return false; }
        return true;
      });
      const inserted: { rowid: number; id: string }[] = [];
      if (!dryRun) {
        ensureRecordColumns({ db, columns: [...new Set(candidates.flatMap(Object.keys))].filter((key) => !cols.has(key)) });
        const readId = db.prepare('SELECT rowid FROM records WHERE _row_id=?');
        for (const row of candidates) {
          const shape = rowToRecordShape({ listName: config.list?.name || 'list', row });
          upsertRecord({ db, row: { ...shape, phone_confidence: derivePhoneConfidence(shape) } });
          const { rowid } = readId.get(row._row_id) as {rowid:number};
          inserted.push({ rowid, id: row._row_id });
        }
      }
      const result = { label, manifest_sha256: sha, strategy: strategyId, membership_count: members.length, dry_run: dryRun,
        planned_inserts: candidates.length, inserted: inserted.length, ...counts, rowid_range: inserted.length
          ? [inserted[0].rowid, inserted[inserted.length - 1].rowid] : null,
        inserted_ids: inserted.map(({ id }) => id), replay: Boolean(existing), original_receipt: existing ? JSON.parse(existing.receipt) : null };
      if (!dryRun && !existing) {
        db.exec('CREATE TABLE IF NOT EXISTS source_membership_receipts (label TEXT PRIMARY KEY, sha256 TEXT NOT NULL, strategy TEXT NOT NULL, receipt TEXT NOT NULL)');
        db.prepare('INSERT INTO source_membership_receipts VALUES (?,?,?,?)').run(label, sha, strategyId, JSON.stringify(result));
      }
      return result;
    };
    return dryRun ? db.transaction(run)() : db.transaction(run).immediate();
  } finally { db.close(); }
};
