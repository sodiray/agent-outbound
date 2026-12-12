import Database from 'better-sqlite3';
import { join } from 'node:path';
import { getGlobalRoot } from '../orchestrator/runtime/paths.js';

const alive = (pid: number) => {
  try { process.kill(pid,0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
};

export const readDirectKeyPool = () => {
  const db = (() => {
    try { return new Database(join(getGlobalRoot(),'provider-key-pool.sqlite'),{readonly:true,fileMustExist:true,timeout:100}); }
    catch { return null; }
  })();
  if (!db) return [];
  try {
    const tickets = (db.prepare('SELECT alias,route,lane,pid,granted_ms FROM tickets ORDER BY id')
      .all() as {alias:string;route:string;lane:string;pid:number;granted_ms:number|null}[]).filter(({pid})=>alive(pid));
    const pacing = db.prepare("SELECT bucket,next_ms,interval_ms FROM pace WHERE bucket LIKE 'route:%'").all() as {bucket:string;next_ms:number;interval_ms:number}[];
    const names = new Set([...tickets.map(({alias,route})=>`${alias}:${route}`),...pacing.map(({bucket})=>bucket.slice(6))]);
    return [...names].sort().map((name)=>{
      const [key_id,route] = name.split(':');
      const group = tickets.filter((ticket)=>ticket.alias===key_id && ticket.route===route);
      const rate = pacing.find(({bucket})=>bucket===`route:${name}`);
      return {key_id,route,holders:group.filter(({granted_ms})=>granted_ms).map(({lane})=>lane).join(', '),
        waiting:group.filter(({granted_ms})=>!granted_ms).length,
        grants_per_minute:rate ? Number((60_000/rate.interval_ms).toFixed(2)) : null,
        paced_until:rate ? new Date(rate.next_ms).toISOString() : null};
    });
  } catch (error) {
    if (!/^SQLITE_(?:BUSY|LOCKED)/.test(String((error as NodeJS.ErrnoException).code))) throw error;
    return [];
  } finally { db.close(); }
};
