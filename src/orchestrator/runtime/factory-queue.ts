import Database from 'better-sqlite3';
import { basename, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ensureGlobalDirs, getGlobalRoot } from './paths.js';

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
};

export const contactQueue = 'provider:contacts';
export const verificationQueue = 'provider:verification';
const contactQueues = new Set([contactQueue, verificationQueue]);
export const contactQueueForWait = (detail: string) => [...contactQueues].find((queue) => detail.includes(`timed out waiting for factory queue "${queue}"`));
export const contactQueueWait = (detail: string) => Boolean(contactQueueForWait(detail));
const queuePath = () => join(getGlobalRoot(), 'factory-queue.sqlite');
type Ticket = { id: number; pid: number; lane?: string; granted_ms?: number; bucket?: string };
const holdersOf = (rows: Ticket[]) => rows.filter((row, i) => row.granted_ms || (i === 0 && !row.lane));
export const readContactQueue = (queue = contactQueue) => {
  const empty = { depth: 0, waiting: 0, holder: null, holders: [], buckets: [] };
  const db = (() => {
    try { return new Database(queuePath(), { readonly: true, fileMustExist: true, timeout: 50 }); }
    catch { return null; }
  })();
  if (!db) return empty;
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='tickets'").get()) return empty;
    const hasOwners = db.prepare("SELECT 1 FROM sqlite_master WHERE name='ticket_owners'").get();
    const hasBuckets = db.prepare("SELECT 1 FROM sqlite_master WHERE name='ticket_buckets'").get();
    const tickets = (db.prepare(hasOwners
      ? `SELECT t.id,t.pid,o.lane,o.granted_ms${hasBuckets ? ',b.bucket' : ''} FROM tickets t
         LEFT JOIN ticket_owners o ON t.id=o.ticket_id
         ${hasBuckets ? 'LEFT JOIN ticket_buckets b ON t.id=b.ticket_id' : ''} WHERE t.queue=? ORDER BY t.id`
      : 'SELECT id,pid FROM tickets WHERE queue=? ORDER BY id').all(queue) as Ticket[]).filter(({ pid }) => alive(pid));
    const granted = holdersOf(tickets);
    const holders = granted.map((row) => ({
      lane: row.lane || null, pid: row.pid, since: row.granted_ms ? new Date(row.granted_ms).toISOString() : null,
      bucket: row.bucket ?? null,
    }));
    const bucketFor = (row: Ticket) => row.bucket ?? (queue === contactQueue ? 'legacy-serial' : 'verification');
    const buckets = [...new Set(tickets.map(bucketFor))].sort().map((bucket) => ({
      bucket, holders: granted.filter((row) => bucketFor(row) === bucket).length,
      waiting: tickets.filter((row) => !granted.includes(row) && bucketFor(row) === bucket).length,
    }));
    return { depth: tickets.length, waiting: tickets.length - holders.length, holder: holders[0] || null, holders, buckets };
  } catch (error) {
    if (!/^SQLITE_(?:BUSY|LOCKED)/.test(String((error as { code?: string }).code))) throw error;
    return { ...empty, depth: null, waiting: null };
  } finally { db.close(); }
};

export const withFactoryQueue = async <T>(key: string, task: () => Promise<T>, minGapMs = 0, timeoutMs = 120_000, lane = '', scope?: { bucket: string; deadline: number; alternateFor?: string }): Promise<T> => {
  ensureGlobalDirs();
  const db = new Database(queuePath(), { timeout: 5_000 });
  try {
    if (scope && (key !== contactQueue || !lane || !scope.bucket)) throw new Error('Route-scoped admission requires a contact lane and bucket.');
    db.exec(`
      CREATE TABLE IF NOT EXISTS tickets (id INTEGER PRIMARY KEY AUTOINCREMENT, queue TEXT NOT NULL, pid INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS tickets_queue ON tickets(queue,id);
      CREATE TABLE IF NOT EXISTS ticket_owners (ticket_id INTEGER PRIMARY KEY, lane TEXT NOT NULL, granted_ms INTEGER);
      CREATE TABLE IF NOT EXISTS ticket_buckets (ticket_id INTEGER PRIMARY KEY, bucket TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pacing (queue TEXT PRIMARY KEY, grant_ms INTEGER NOT NULL, next_ms INTEGER NOT NULL);
    `);
    const ticket = db.transaction(() => {
      const id = db.prepare('INSERT INTO tickets(queue,pid) VALUES (?,?)').run(key, process.pid).lastInsertRowid;
      if (lane) db.prepare('INSERT INTO ticket_owners(ticket_id,lane) VALUES (?,?)').run(id, basename(lane));
      if (scope?.bucket) db.prepare('INSERT INTO ticket_buckets VALUES (?,?)').run(id, scope.bucket);
      db.exec('DELETE FROM ticket_buckets WHERE ticket_id NOT IN (SELECT id FROM tickets)');
      db.exec('DELETE FROM ticket_owners WHERE ticket_id NOT IN (SELECT id FROM tickets)');
      return id;
    }).immediate();
    const remove = db.prepare('DELETE FROM tickets WHERE id=?');
    const waiters = { lanes: 1 };
    const acquire = db.transaction(() => {
      const queued = db.prepare(`SELECT t.id,t.pid,o.lane,o.granted_ms,b.bucket FROM tickets t
        LEFT JOIN ticket_owners o ON t.id=o.ticket_id LEFT JOIN ticket_buckets b ON t.id=b.ticket_id
        WHERE t.queue=? ORDER BY t.id`).all(key) as Ticket[];
      for (const entry of queued) if (!alive(entry.pid)) remove.run(entry.id);
      const live = queued.filter((entry) => alive(entry.pid));
      const holders = key === contactQueue ? holdersOf(live) : [];
      const mine = live.find(({id}) => id === Number(ticket));
      const compatible = (entry: Ticket) => entry.bucket && holders.length === 1
        && holders[0].bucket && holders[0].bucket !== entry.bucket && holders[0].lane !== entry.lane;
      if (!mine) return false;
      if (scope?.alternateFor && !holders.some((holder) =>
        holder.bucket === scope.alternateFor && holder.lane !== mine.lane)) return false;
      const earlier = live.slice(0, live.indexOf(mine)).filter((entry) => !holders.includes(entry));
      const canEnter = scope?.bucket && holders.length
        ? Boolean(compatible(mine) && earlier.every((entry) => entry.bucket && !compatible(entry)))
        : live[0] === mine;
      if (contactQueues.has(key)) {
        waiters.lanes = Math.max(waiters.lanes, Math.min(6, new Set(live.map(({ pid }) => pid)).size));
      }
      if (!canEnter || (scope && Date.now() >= scope.deadline)) return false;
      const prior = db.prepare('SELECT grant_ms,next_ms FROM pacing WHERE queue=?').get(key) as { grant_ms: number; next_ms: number } | undefined;
      const now = Date.now();
      if (prior && now < Math.max(prior.next_ms, prior.grant_ms + minGapMs)) return false;
      db.prepare(`
        INSERT INTO pacing(queue,grant_ms,next_ms) VALUES (?,?,?) ON CONFLICT(queue)
        DO UPDATE SET grant_ms=excluded.grant_ms,next_ms=excluded.next_ms
      `).run(key, now, now + minGapMs);
      db.prepare('UPDATE ticket_owners SET granted_ms=? WHERE ticket_id=?').run(now, ticket);
      return true;
    });
    try {
      const started = Date.now();
      const until = () => Math.min(started + timeoutMs * waiters.lanes, scope?.deadline ?? Infinity);
      while (Date.now() < until()) {
        if (acquire.immediate()) return await task();
        if (scope?.alternateFor) {
          throw Object.assign(new Error('Optional route bucket is unavailable.'), { code: 'factory_bucket_unavailable' });
        }
        await sleep(Math.min(100, Math.max(0, until() - Date.now())));
      }
      throw new Error(`lock_wait: timed out waiting for factory queue "${key}".`);
    } finally {
      db.transaction(() => {
        remove.run(ticket);
        db.prepare('DELETE FROM ticket_owners WHERE ticket_id=?').run(ticket);
        db.prepare('DELETE FROM ticket_buckets WHERE ticket_id=?').run(ticket);
      }).immediate();
    }
  } finally {
    db.close();
  }
};
