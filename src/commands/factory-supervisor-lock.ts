import { spawn } from 'node:child_process';
import { withFactoryQueue } from '../orchestrator/runtime/factory-queue.js';

type Lease = { owner?: string; valid: () => boolean; release: () => Promise<void> };

const nativeLease = (listDir: string): Promise<Lease | null> => new Promise((resolve,reject) => {
  const finished = withFactoryQueue(`lane:${listDir}`, () => new Promise<void>((release) => {
    resolve({ valid:() => true, release:async () => { release(); await finished; } });
  }), 0, 250);
  void finished.catch((error: Error) => {
    if (error.message.startsWith('lock_wait:')) resolve(null);
    else reject(error);
  });
});

const externalLease = (helper: string): Promise<Lease | null> =>
  new Promise((resolve,reject) => {
    const child = spawn('python3',[helper,'--lease'],{stdio:['pipe','pipe','pipe']});
    const result = { stdout:'', stderr:'', acquired:false };
    const closed = new Promise<void>((done) => child.once('close',() => done()));
    child.stdin.on('error',() => {});
    child.on('error',reject);
    child.stderr.setEncoding('utf8').on('data',(chunk) => { result.stderr+=chunk; });
    child.stdout.setEncoding('utf8').on('data',(chunk) => {
      result.stdout+=chunk;
      const owner = result.stdout.split('\n')[0];
      if (result.acquired || !result.stdout.includes('\n') || !owner.startsWith('ao-lock ')) return;
      result.acquired=true;
      resolve({owner,valid:() => child.exitCode===null && child.signalCode===null,release:async () => { child.stdin.end(); await closed; }});
    });
    child.once('close',(code) => {
      if (result.acquired) return;
      if (code===75) resolve(null);
      else reject(new Error(result.stderr.trim() || 'Lane lease closed before acquisition.'));
    });
  });

export const supervisorLaneLease = async (listDir: string): Promise<Lease | null> => {
  const helper = process.env.AO_FACTORY_LEASE_HELPER;
  if (!helper) return nativeLease(listDir);
  const external = await externalLease(helper);
  if (!external) return null;
  const native = await nativeLease(listDir).catch(async (error: unknown) => {
    await external.release();
    throw error;
  });
  if (!native) {
    await external.release();
    return null;
  }
  return {
    owner:external.owner, valid:external.valid,
    release:async () => {
      try { await native.release(); }
      finally { await external.release(); }
    },
  };
};
