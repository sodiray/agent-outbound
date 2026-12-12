import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { assertListAccessForMutation } from '../orchestrator/policy/canary-isolation.js';
import { readConfig } from '../orchestrator/lib/config.js';
import { configDigest } from '../orchestrator/pipeline/factory-line.js';
import { getGlobalRoot, resolveListDir } from '../orchestrator/runtime/paths.js';
import { atomicJson, readLocal } from './factory-observations.js';
import type { factoryRunCommand } from './factory-run.js';

const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const sha = z.string().regex(/^[a-f0-9]{7,40}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const environmentKeys = new Set(['AO_FACTORY_VERIFICATION_BINDING','AO_FACTORY_DISCOVERY_BINDING',
  'AO_FACTORY_MAILBOX_EVIDENCE','AO_MONID_ACK_LEASE_EXPIRY']);
const configFiles = ['outbound.yaml','lane.json','mcp.json'] as const;
const fileChange = z.object({before:hash.nullable(),after:hash.nullable()}).strict();
const laneConfigChanges = z.object({
  'outbound.yaml':fileChange.optional(),
  'lane.json':fileChange.optional(),
  'mcp.json':fileChange.optional(),
}).strict();
const manifest = z.object({
  protocol: z.literal(1), release: sha, lane: z.string(),
  before: hash, after: hash,
  candidate: z.string(), runner_sha256: hash,
  installer: z.string(), installer_sha256: hash, files: z.record(hash),
  environment: z.record(z.string()).default({}),
  lane_config: laneConfigChanges.optional(),
}).strict();
const request = z.object({manifest, queued_at:z.string().datetime(), max_chain_ms:z.number().int().positive()});
type Request = z.infer<typeof request>;
type Runner = typeof factoryRunCommand;
export class UnsafeReleaseState extends Error {}

const directory = () => join(getGlobalRoot(),'factory-release');
const pending = (listDir: string) => join(directory(),`${digest(listDir)}.pending.json`);
const wrapper = (listDir: string) => join(listDir,'bin','ao');
const runnerPath = (entry: z.infer<typeof manifest>) => join(dirname(entry.candidate),'commands','factory-run.js');
const configFileHash = (listDir: string, name: string) => {
  const file = join(listDir,name);
  const stat = lstatSync(file,{throwIfNoEntry:false});
  if (!stat) return null;
  if (!stat.isFile()) throw new Error(`Lane release config is not a regular file: ${file}`);
  return digest(readFileSync(file));
};
const assertConfig = (listDir: string, expected: readonly (readonly [string,string|null])[]) => {
  for (const [name,sha256] of expected) {
    if (configFileHash(listDir,name)!==sha256) throw new Error(`Lane release config digest differs: ${join(listDir,name)}`);
  }
};
export const pendingFactoryRelease = (listDir: string) => {
  const saved = readLocal(pending(listDir));
  return saved ? request.parse(saved) : null;
};
const assertIdentity = (entry: z.infer<typeof manifest>, listDir: string) => {
  if (entry.before === entry.after || entry.lane !== listDir || !isAbsolute(entry.candidate)
    || !entry.candidate.endsWith(`/.releases/${entry.release}/dist/cli.js`) || !isAbsolute(entry.installer)
    || Object.keys(entry.environment).some((key) => !environmentKeys.has(key))) {
    throw new Error('Release manifest does not bind this lane, entrypoint and supported wrapper environment.');
  }
  const dist = dirname(entry.candidate);
  if (entry.files['cli.js'] === undefined || entry.files['commands/factory-run.js'] !== entry.runner_sha256
    || digest(readFileSync(entry.installer)) !== entry.installer_sha256) {
    throw new Error('Release installer or runner manifest changed.');
  }
  for (const [name,sha256] of Object.entries(entry.files)) {
    if (isAbsolute(name) || name.split('/').some((part) => part === '..')
      || digest(readFileSync(join(dist,name))) !== sha256) throw new Error(`Release artifact changed: ${name}`);
  }
};

export const stageFactoryRelease = (release: string, lanes: string[], stageDir: string, minutes: number) => {
  sha.parse(release);
  if (!stageDir || !lanes.length || !Number.isFinite(minutes) || minutes <= 0 || minutes > 120) {
    throw new Error('Use release stage SHA --lanes LANE[,LANE] --stage-dir DIR [--max-chain-minutes 10].');
  }
  const directories = [...new Set(lanes.map(resolveListDir))];
  const entries = directories.map((listDir) => {
    assertListAccessForMutation(listDir);
    const name = listDir.split('/').at(-1);
    const entry = manifest.parse(readLocal(join(stageDir,`${name}.supervisor-release.json`)));
    assertIdentity(entry,listDir);
    const changes = entry.lane_config ?? {};
    assertConfig(listDir,configFiles.flatMap((name)=>changes[name] ? [[name,changes[name].before] as const] : []));
    if (entry.release !== release || digest(readFileSync(wrapper(listDir))) !== entry.before) {
      throw new Error(`${name}: approved release or live wrapper preimage differs.`);
    }
    if (existsSync(pending(listDir))) throw new Error(`${name}: a release is already pending.`);
    const {lane_config,...legacy} = entry;
    const wire = lane_config && Object.keys(lane_config).length ? entry : legacy;
    return {manifest:wire,queued_at:new Date().toISOString(),max_chain_ms:Math.max(1,Math.floor(minutes*60_000))};
  });
  mkdirSync(directory(),{recursive:true});
  for (const entry of entries) {
    const target = pending(entry.manifest.lane);
    const temp = `${target}.${process.pid}.stage`;
    try {
      atomicJson(temp,entry);
      linkSync(temp,target);
    } finally { rmSync(temp,{force:true}); }
  }
  return entries.map(({manifest:entry,queued_at}) => ({lane:entry.lane,release:entry.release,queued_at}));
};

export const applyFactoryRelease = async (listDir: string, queued: Request, leaseOwner?: string) => {
  const {manifest:entry} = queued;
  const changes = entry.lane_config ?? {};
  const before = () => digest(readFileSync(wrapper(listDir))) === entry.before;
  const original = configFiles.map((name)=>[name,configFileHash(listDir,name)] as const);
  const unchanged = () => {
    try { return before() && original.every(([name,sha256])=>configFileHash(listDir,name)===sha256); }
    catch { return false; }
  };
  const outcome = {lane:listDir,release:entry.release,at:new Date().toISOString()};
  const finish = (status: object) => {
    atomicJson(join(directory(),`${digest(listDir)}.${entry.release}.outcome.json`),{...outcome,...status});
    rmSync(pending(listDir),{force:true});
  };
  const invoke = (mode: 'install' | 'rollback') => promisify(execFile)(entry.installer,[listDir,entry.release,mode],{
    timeout:110_000,env:{...process.env,AO_FACTORY_RELEASE_OWNER:leaseOwner ?? '',AO_FACTORY_RELEASE_PID:String(process.pid)},
  });
  const transaction = {started:false};
  try {
    assertIdentity(entry,listDir);
    if (!before()) throw new Error('Live wrapper preimage differs.');
    assertConfig(listDir,original.map(([name,sha256])=>[name,changes[name] ? changes[name].before : sha256]));
    const candidate = await import(pathToFileURL(runnerPath(entry)).href) as {factoryRunCommand?: Runner};
    if (typeof candidate.factoryRunCommand !== 'function') throw new Error('Candidate factory-run ABI is unavailable.');
    transaction.started=true;
    const {stdout} = await invoke('install');
    if (digest(readFileSync(wrapper(listDir))) !== entry.after) throw new Error('Installed wrapper hash differs.');
    const receipt = z.object({release:sha,wrapper_after:hash,at:z.string().datetime({offset:true})}).parse(JSON.parse(stdout));
    if (receipt.release !== entry.release || receipt.wrapper_after !== entry.after) throw new Error('Install receipt mismatches the stage.');
    assertConfig(listDir,original.map(([name,sha256])=>[name,changes[name] ? changes[name].after : sha256]));
    const {config,errors} = readConfig(listDir);
    if (errors.length || !config.canary || !config.factory_run) {
      throw new Error(`Installed lane configuration cannot be resumed: ${errors.join('; ') || 'missing canary or factory policy'}`);
    }
    const configSha = configDigest(listDir);
    finish({status:'installed',receipt});
    return {runner:candidate.factoryRunCommand,receipt,environment:entry.environment,configSha,policy:config.canary};
  } catch (error) {
    const detail = (error instanceof Error ? error.message : String(error)).replace(/\s+/g,' ').trim().slice(0,500);
    if (transaction.started && !unchanged()) {
      await invoke('rollback').catch(() => undefined);
    }
    finish({status:'failed',detail});
    if (!unchanged()) throw new UnsafeReleaseState(`Cannot confirm original wrapper and lane config after failed release ${entry.release}: ${detail}`);
    return {detail};
  }
};
