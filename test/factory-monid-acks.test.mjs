import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openListDb } from '../dist/orchestrator/runtime/db.js';

test('factory full status shows current and archived Monid acknowledgements by lane', (t) => {
  const root=mkdtempSync(join(tmpdir(),'ao-acks-'));
  t.after(()=>rmSync(root,{force:true,recursive:true}));
  const lane=join(root,'lanes','makers');
  const state=join(root,'shared','state');
  mkdirSync(lane,{recursive:true});
  mkdirSync(state,{recursive:true});
  writeFileSync(join(lane,'outbound.yaml'),'list:\n  name: makers\npipeline: []\n');
  openListDb({listDir:lane,readonly:false}).close();
  const runs=new DatabaseSync(join(state,'monid-runs.sqlite'));
  const spend=new DatabaseSync(join(state,'spend.db'));
  runs.exec(`CREATE TABLE runs (input_key TEXT PRIMARY KEY,lease_until INTEGER,reservation_id INTEGER,run_id TEXT);
    CREATE TABLE monid_lease_expiries(input_key TEXT PRIMARY KEY,submitted_ms INTEGER,expired_ms INTEGER,reservation_id INTEGER)`);
  spend.exec('CREATE TABLE reservations (id INTEGER PRIMARY KEY,lane TEXT,provider TEXT,endpoint TEXT,label TEXT)');
  const at=Date.parse('2026-12-12T01:00:00Z');
  const marker=Number.MAX_SAFE_INTEGER;
  const seed=(id,owner,age,{expired=false,acknowledged=false}={})=>{
    const submitted=at-age*60_000;
    runs.prepare('INSERT INTO runs VALUES(?,?,?,?)').run(String(id),expired?0:marker-submitted,id,acknowledged?'known':null);
    spend.prepare("INSERT INTO reservations VALUES(?,?,'monid:litescrape','/google/maps','mfg-maps:example:0')").run(id,owner);
    if (expired) runs.prepare('INSERT INTO monid_lease_expiries VALUES(?,?,?,?)').run(String(id),submitted,submitted+30*60_000,id);
  };
  seed(1,'makers',50,{expired:true});
  seed(2,'makers',35);
  seed(3,'makers',5);
  seed(4,'other',90);
  seed(5,'makers',80,{acknowledged:true});
  seed(6,'makers',-5);
  runs.close();
  spend.close();
  const cli=new URL('../dist/cli.js',import.meta.url).pathname;
  const check=(flag)=>spawnSync(process.execPath,[cli,'status',lane,flag,'--as-of',new Date(at).toISOString(),'--json'],
    {env:{...process.env,AO_GLOBAL_ROOT:join(root,'global')},encoding:'utf8'});
  for (const flag of ['--full','--acks']) {
    const result=check(flag);
    assert.equal(result.status,0,result.stderr+result.stdout);
    assert.deepEqual(JSON.parse(result.stdout).acks.rows,[{
      tool:'maps-sweep',provider:'monid:litescrape',endpoint:'/google/maps',pending:3,expired_held:1,
      eligible_for_expiry:1,oldest_min:50,newest_min:5,
    }]);
  }
});
