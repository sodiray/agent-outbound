import { getInternalDir } from '../orchestrator/runtime/paths.js';
import { join } from 'node:path';
import { atomicJson, readLocal, alive } from './factory-observations.js';

export type SupervisorState = {
  pid: number; started_at: string; ended_at?: string; phase: 'running' | 'waiting_wallet' | 'stopped' | 'complete';
  slices: number; runs: number; ready: number; total: number; waiting_since?: string; reason?: string; detail?: string;
};
const path = (listDir: string) => join(getInternalDir(listDir),'factory-supervisor.json');
export const writeSupervisor = (listDir: string, state: SupervisorState) =>
  atomicJson(path(listDir), { ...state, lane_lock_owner: process.env.AO_CUTOVER_LOCK_OWNER ?? '' });
export const readSupervisor = (listDir: string, asOf: number) => {
  const raw = readLocal(path(listDir)) as (SupervisorState & {lane_lock_owner?: string}) | null;
  if (!raw || Date.parse(raw.started_at) > asOf || !Number.isSafeInteger(raw.pid) || raw.pid <= 0) return null;
  const { lane_lock_owner: _private, ...state } = raw;
  if (!state.ended_at && !alive(state.pid)) return { ...state, phase:'stopped' as const, reason:'interrupted', detail:'Supervisor process exited without a final receipt.' };
  return state;
};
export const supervisorLine = (state: SupervisorState) => {
  if (state.ended_at || state.phase === 'stopped') return `supervisor ${state.phase}: ${state.reason} · slices ${state.slices}${state.detail ? ` · ${state.detail}` : ''}`;
  return `supervisor alive since ${state.started_at} · slices ${state.slices}${state.waiting_since ? ` · waiting on wallet since ${state.waiting_since}` : ''}`;
};
