import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const pendingMarker = Number.MAX_SAFE_INTEGER;
const leaseAge = 30 * 60_000;

export const factoryMonidAcks = (listDir: string, lane: string, now: number) => {
  const state = join(listDir,'..','..','shared','state');
  const registry = join(state,'monid-runs.sqlite');
  const ledger = join(state,'spend.db');
  if (!existsSync(registry) || !existsSync(ledger)) return [];
  const db = new Database(registry,{readonly:true,fileMustExist:true,timeout:500});
  try {
    db.pragma('query_only = ON');
    db.prepare('ATTACH DATABASE ? AS spend').run(ledger);
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'").get()
      || !db.prepare("SELECT 1 FROM spend.sqlite_master WHERE type='table' AND name='reservations'").get()) return [];
    const expiries=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='monid_lease_expiries'").get());
    const archived=expiries ? 'e.expired_ms' : 'NULL';
    const submitted=expiries ? 'COALESCE(e.submitted_ms, ?-r.lease_until)' : '?-r.lease_until';
    return db.prepare(`
      WITH claims AS (
        SELECT s.provider,s.endpoint,${submitted} submitted_ms,${archived} archived_ms,
          CASE
            WHEN s.label LIKE 'mfg-maps:%' THEN 'maps-sweep'
            WHEN s.label LIKE 'cms-%' THEN 'CMS Maps'
            WHEN s.label LIKE 'hunter-domain:%' OR s.label LIKE 'email-find:%' OR s.label LIKE 'email-finder:%' THEN 'find_contact'
            WHEN s.provider='monid:anyapi' AND s.endpoint='/email.verify' THEN 'AnyAPI verify'
            ELSE COALESCE(NULLIF(CASE WHEN instr(s.label,':')>0 THEN substr(s.label,1,instr(s.label,':')-1) ELSE s.label END,''),'unlabeled')
          END AS tool
        FROM runs r JOIN spend.reservations s ON s.id=r.reservation_id
        ${expiries ? 'LEFT JOIN monid_lease_expiries e ON e.input_key=r.input_key' : ''}
        WHERE s.lane=? AND r.run_id IS NULL AND (r.lease_until>4503599627370496
          ${expiries ? 'OR (r.lease_until=0 AND e.input_key IS NOT NULL)' : ''})
      )
      SELECT tool,provider,endpoint,COUNT(*) AS pending,
        SUM(CASE WHEN archived_ms<=? THEN 1 ELSE 0 END) AS expired_held,
        SUM(CASE WHEN (archived_ms IS NULL OR archived_ms>?) AND submitted_ms<=? THEN 1 ELSE 0 END) AS eligible_for_expiry,
        ROUND((?-MIN(submitted_ms))/60000.0,1) AS oldest_min,
        ROUND((?-MAX(submitted_ms))/60000.0,1) AS newest_min
      FROM claims WHERE submitted_ms<=? GROUP BY tool,provider,endpoint ORDER BY oldest_min DESC,tool,endpoint
    `).all(pendingMarker,lane,now,now,now-leaseAge,now,now,now) as Record<string, unknown>[];
  } catch (error) {
    if (!/^SQLITE_(?:BUSY|LOCKED|CANTOPEN)/.test(String((error as {code?:string}).code))) throw error;
    return [{status:'temporarily unavailable'}];
  } finally { db.close(); }
};
