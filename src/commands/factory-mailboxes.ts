import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openListDb, quoteIdentifier } from '../orchestrator/runtime/db.js';
import { getDbPath } from '../orchestrator/runtime/paths.js';

const hour = 3_600_000;
export const factoryMailboxRate = (listDir: string, now: number) => {
  const contract = /^([a-zA-Z_][a-zA-Z0-9_]*):([a-zA-Z_][a-zA-Z0-9_]*)$/
    .exec(process.env.AO_FACTORY_MAILBOX_EVIDENCE ?? '');
  if (!contract) return [];
  const [,step,field] = contract;
  const root = dirname(listDir);
  const asOf = new Date(now).toISOString();
  const since = new Date(now - hour).toISOString();
  const paths = readdirSync(root,{withFileTypes:true})
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.')).map((entry) => join(root,entry.name))
    .filter((path) => existsSync(getDbPath(path)));
  const mailboxes = new Set<string>();
  const byRoute = new Map<string, Set<string>>();
  const byKey = new Map<string, Set<string>>();
  const coverage = { covered:0, unavailable:0 };
  for (const path of paths) {
    try {
      const db = openListDb({listDir:path,readonly:true});
      try {
        if (!db.prepare("SELECT 1 FROM pragma_table_info('records') WHERE name=?").get(field)
          || !db.prepare("SELECT 1 FROM sqlite_master WHERE name='pipeline_events' AND type='table'").get()) continue;
        const source = db.prepare("SELECT 1 FROM pragma_table_info('records') WHERE name='contact_source'").get();
        const reason = db.prepare("SELECT 1 FROM pragma_table_info('records') WHERE name='contact_reason'").get();
        const rows = db.prepare(`
          SELECT DISTINCT lower(trim(r.${quoteIdentifier(field)})) AS mailbox, ${source ? 'r.contact_source' : 'NULL'} AS source, ${reason ? 'r.contact_reason' : 'NULL'} AS contact_reason
          FROM pipeline_events e JOIN records r ON r._row_id=e.record_id
          WHERE e.step_id=? AND e.passed=1 AND COALESCE(e.reason,'')='' AND e.occurred_at>? AND e.occurred_at<=?
            AND r.${quoteIdentifier(field)} LIKE '%_@_%._%'
        `).iterate(step,since,asOf) as Iterable<{mailbox:string; source:string|null; contact_reason:string|null}>;
        for (const {mailbox, source, contact_reason} of rows) {
          mailboxes.add(mailbox);
          const route = source?.split('+')[0]?.trim() || 'unattributed';
          const routeMailboxes = byRoute.get(route) ?? new Set<string>();
          routeMailboxes.add(mailbox);
          byRoute.set(route,routeMailboxes);
          const direct = /\[route=direct key=([a-z][a-z0-9_]{0,31})\]$/.exec(contact_reason ?? '')?.[1];
          const key = direct ?? (/^(?:hunter_(?:domain_search|email_finder)|quickenrich_(?:email_finder|company))$/.test(route)
            ? 'monid_default' : '');
          if (key) {
            const keyMailboxes = byKey.get(key) ?? new Set<string>();
            keyMailboxes.add(mailbox);
            byKey.set(key,keyMailboxes);
          }
        }
        coverage.covered += 1;
      } finally { db.close(); }
    } catch (error) {
      if (!/^SQLITE_(?:BUSY|LOCKED|CANTOPEN)/.test(String((error as {code?:string}).code))) throw error;
      coverage.unavailable += 1;
    }
  }
  return [{ mailboxes_per_hour:mailboxes.size, since, lanes:coverage.covered,
    unavailable_lanes:coverage.unavailable,
    routes: [...byRoute].sort(([a],[b]) => a.localeCompare(b))
      .map(([route,values]) => `${route}: ${values.size}`).join(' · '),
    mailboxes_per_hour_by_route: Object.fromEntries([...byRoute].map(([route,values]) => [route,values.size])),
    mailboxes_per_hour_by_key: Object.fromEntries([...byKey].sort(([a],[b])=>a.localeCompare(b))
      .map(([key,mailboxes])=>[key,mailboxes.size])),
    basis:'Distinct current mailbox and contact source on fresh contact completions' }];
};
