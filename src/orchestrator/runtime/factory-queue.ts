import Database from 'better-sqlite3';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ensureGlobalDirs, getGlobalRoot } from './paths.js';

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
};

export const withFactoryQueue = async <T>(key: string, task: () => Promise<T>, minGapMs = 0, timeoutMs = 120_000): Promise<T> => {
  ensureGlobalDirs();
  const db = new Database(join(getGlobalRoot(), 'factory-queue.sqlite'), { timeout: 5_000 });
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS tickets (id INTEGER PRIMARY KEY AUTOINCREMENT, queue TEXT NOT NULL, pid INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS tickets_queue ON tickets(queue,id);
      CREATE TABLE IF NOT EXISTS pacing (queue TEXT PRIMARY KEY, grant_ms INTEGER NOT NULL, next_ms INTEGER NOT NULL);
    `);
    const ticket = db.prepare('INSERT INTO tickets(queue,pid) VALUES (?,?)').run(key, process.pid).lastInsertRowid;
    const remove = db.prepare('DELETE FROM tickets WHERE id=?');
    const acquire = db.transaction(() => {
      const queued = db.prepare('SELECT id,pid FROM tickets WHERE queue=? ORDER BY id').all(key) as { id: number; pid: number }[];
      for (const entry of queued) if (!alive(entry.pid)) remove.run(entry.id);
      const head = queued.find((entry) => alive(entry.pid));
      const prior = db.prepare('SELECT grant_ms,next_ms FROM pacing WHERE queue=?').get(key) as { grant_ms: number; next_ms: number } | undefined;
      const now = Date.now();
      if (head?.id !== Number(ticket) || (prior && now < Math.max(prior.next_ms, prior.grant_ms + minGapMs))) return false;
      db.prepare(`
        INSERT INTO pacing(queue,grant_ms,next_ms) VALUES (?,?,?) ON CONFLICT(queue)
        DO UPDATE SET grant_ms=excluded.grant_ms,next_ms=excluded.next_ms
      `).run(key, now, now + minGapMs);
      return true;
    });
    try {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (acquire.immediate()) return await task();
        await sleep(Math.min(100, Math.max(0, deadline - Date.now())));
      }
      throw new Error(`lock_wait: timed out waiting for factory queue "${key}".`);
    } finally {
      remove.run(ticket);
    }
  } finally {
    db.close();
  }
};
