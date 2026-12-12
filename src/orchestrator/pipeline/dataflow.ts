import { factoryPreparation } from './factory-preparation.js';
import { classifyToolFailure, contactRetryMs, custodyWake, readPendingToolOriginals, readNoMailboxHolds, noMailboxEvent, readRetryWindows, transportWake, toolErrorWake, type SliceToolFailure } from './factory-tool-errors.js';
import { countYieldDecision } from './yield-contracts.js';
import { baselineFactoryClears, canaryState, configDigest, ensureFactorySchema, enterStation, isLaneRefusal, leaveStation, persistRefusal, refusalCode, refusalSummary, terminalArrival } from './factory-line.js';
import { randomUUID } from 'node:crypto';
import { readConfig } from '../lib/config.js';
import { validatePipelineGraph } from '../lib/pipeline-graph.js';
import { avgStepCostUsd } from '../lib/costs.js';
import { hasAllDeclaredOutputs } from '../lib/declared-outputs.js';
import { getRecordRowId, nowIso } from '../lib/record.js';
import { assertPhaseModelReferences } from '../lib/model-validation.js';
import { prepareFieldCheckValueFiles } from '../lib/field-check-values.js';
import {
  enrichmentStepConfig,
  enrichmentStepNeedsMcp,
  executionConfigForEnrichmentStep,
  readStaleness,
  writeStaleness,
} from '../enrichment/runner.js';
import { isGenerateFresh } from '../generate/runner.js';
import { closeMcpClient, getMcpClient } from '../runtime/mcp.js';
import { readToolCatalog } from '../lib/tool-catalog.js';
import { formatErrorMessage } from '../lib/error-format.js';
import { emitActivity } from '../runtime/activity.js';
import {
  beginRun,
  endRun,
  heartbeat,
  pipelineRunTerminalMessage,
  pipelineRunTerminalStatus,
  tickProgress,
} from '../runtime/progress.js';
import { findAsset, hasPassedStep, inPlayWhere, insertPipelineEvent, logPipelineEvent, openListDb, OVERRIDE_GATE, overridesByRecordMap, reconcileFieldOverrides, reconcileOverrides, revokeInapplicableDraftsForRecord, syncPrimaryContactProjection } from '../runtime/db.js';
import { closeInapplicableManualParksForRecord } from './manual.js';
import { resolveWorkingDayConfig } from '../lib/working-days.js';
import {
  flattenPipelineSteps,
  holdingSubpipelineNames,
  stepSubpipelineName,
} from '../lib/subpipelines.js';
import {
  pipelineNameForRecord,
  resolveConfiguredSequence,
} from '../lib/sequence-resolution.js';
import { createBatchLoader } from './batch-loader.js';
import { executeStepBatch, type StepExecutionOutcome } from './step-executor.js';
import { isSkippedWhenOutcome, shouldRunForRecord, whenPredicateForStep } from '../lib/step-when.js';
import { computeWaitWakeAt } from './sequence-step-runtime.js';
import { countAwaitingReviewRecords } from './review.js';
import { ensureStageReviewOnManualTaskPark } from '../policy/manual-task-stage-review.js';
import {
  pipelineStepId,
  filterDepHash,
  filterStalenessStepId,
  isFilterDefFresh,
  readInPlayRows,
  simulatePipeline,
  writeFilterFailure,
} from './shared.js';
import {
  assignmentDepHash,
  assignmentStalenessStepId,
  isAssignmentFresh,
} from './assignment-staleness.js';
import { ENGINE_OWNED_TRANSMITTER_KINDS } from './step-executor.js';
import {
  assertListAccessForMutation,
  filterRecordsForCanary,
  loadCanaryConfig,
} from '../policy/canary-isolation.js';
import { reconcileSequenceReachability } from '../policy/sequence-reachability-reconcile.js';
import { runEventTurns } from './on-event-turns.js';
import { withCommandProcessLimit } from '../runtime/providers/command-process.js';

/** Reason recorded when a prior pass is re-executed because declared inputs moved. */
export const REEXAMINED_INPUTS_CHANGED_REASON = 'reexamined:inputs_changed';

/**
 * Steps that must stay resolved forever after a pass.
 * Fail closed: engine-owned transmitters always; author-declared side_effecting;
 * manual_task defaults to side-effecting unless explicitly side_effecting: false.
 */
const mustRemainResolvedForever = (step: DataflowStep): boolean => {
  if (ENGINE_OWNED_TRANSMITTER_KINDS.has(step.kind)) return true;
  const declared = step.step && typeof step.step === 'object'
    ? (step.step as { side_effecting?: unknown }).side_effecting
    : undefined;
  if (declared === true) return true;
  if (step.kind === 'manual_task' && declared !== false) return true;
  return false;
};

type DataflowRecord = Record<string, any>;

type DataflowStep = {
  id: string;
  index: number;
  step: any;
  kind: string;
  tier: number;
  cost: number;
  dropGate: boolean;
  deps: string[];
  executable: boolean;
};

type RecordState = {
  record: DataflowRecord;
  resolved: Set<string>;
  pending: Set<string>;
  attempted: Set<string>;
  errored: Set<string>;
  skipped: Set<string>;
  status: { dropped: boolean };
};

type SchedulerState = {
  activeAdvancers: number;
  maxActiveAdvancers: number;
  completedOrder: string[];
  waiters: Array<(release: () => void) => void>;
};

export type DataflowCoreSummary = {
  completed_order: string[];
  max_active_advancers: number;
};

type DataflowCoreOptions = {
  records: DataflowRecord[];
  steps: DataflowStep[];
  concurrency: number;
  initialResolvedByRecord?: Map<string, Set<string>>;
  initialSkippedByRecord?: Map<string, Set<string>>;
  isApplicable?: (recordState: RecordState, step: DataflowStep) => boolean;
  isDependencyResolved?: (recordState: RecordState, step: DataflowStep, dependencyId: string) => boolean;
  isTimeReady: (recordState: RecordState, step: DataflowStep) => boolean;
  onRecordIdle?: (recordState: RecordState, reasons: { step: DataflowStep; reason: string }[]) => void;
  onStepOutcome: (recordState: RecordState, step: DataflowStep, outcome: StepExecutionOutcome) => Promise<{ record?: DataflowRecord; dropped?: boolean; resolved?: boolean; errored?: boolean; pending?: boolean }>;
  onStepNotAttempted?: (recordState: RecordState, step: DataflowStep, reason: string) => Promise<void>;
  loadStep: (step: DataflowStep, record: DataflowRecord, inFlight: () => number) => Promise<StepExecutionOutcome>;
};

const stringArray = (value: unknown) => Array.isArray(value)
  ? value.map((entry) => String(entry || '').trim()).filter(Boolean)
  : [];

const stepTier = (step: any) => {
  const kind = String(step?.kind || '').trim().toLowerCase();
  if (kind === 'assign') {
    const rules = Array.isArray(step?.rules) ? step.rules : [];
    return rules.some((rule: any) => String(rule?.type || 'field_check').trim().toLowerCase() === 'semantic') ? 1 : 0;
  }
  if ((kind === 'filter' || kind === 'exit') && String(step?.type || 'semantic').trim().toLowerCase() === 'field_check') return 0;
  if (kind === 'review') return 1;
  if (kind === 'filter' || kind === 'exit') return 1;
  if (kind === 'enrich' || kind === 'decide') return 2;
  return 3;
};

const stepBatchSize = (step: any) => Math.max(1, Math.floor(Number(step?.batch_size || 10)));

const PIPELINE_ACTION_KINDS = new Set(['send_email', 'send_sms', 'linkedin_connect', 'manual_task']);

const canRepairReachability = (steps: DataflowStep[]): boolean => steps.some((step) => {
  if (step.kind === 'contact_source') return true;
  if (step.kind !== 'enrich') return false;
  const config = step.step && typeof step.step === 'object'
    ? step.step as Record<string, unknown>
    : {};
  return String(config.action || '').trim().toLowerCase() === 'decision_makers';
});

const stepBatchWindowMs = (step: any) => {
  const configured = Number(step?.batch_window_ms ?? step?.window_ms);
  if (Number.isFinite(configured) && configured >= 0) return Math.floor(configured);
  return stepTier(step) === 0 ? 0 : 150;
};

const largestBatchSize = (steps: DataflowStep[]) => Math.max(1, ...steps.map((entry) => stepBatchSize(entry.step)));

const priorScoreStageId = ({ steps, index, key }: { steps: any[]; index: number; key: string }): string => (
  steps
    .slice(0, index)
    .reverse()
    .find((candidate) => (
      String(candidate?.kind || '').trim().toLowerCase() === 'score'
      && String(candidate?.key || '').trim() === key
    ))?.id || ''
);

const buildSteps = ({ db, steps }: { db?: any; steps: any[] }): DataflowStep[] => steps.map((step, index) => {
  const id = pipelineStepId(step, index);
  const kind = String(step?.kind || '').trim().toLowerCase();
  const earlierScore = kind === 'score'
    ? priorScoreStageId({ steps, index, key: String(step?.key || '').trim() })
    : '';
  const reviewDeps = steps
    .flatMap((candidate, candidateIndex) => (
      candidateIndex < index
      && String(candidate?.kind || '').trim().toLowerCase() === 'review'
      && (
        !stepSubpipelineName(candidate)
        || stepSubpipelineName(candidate) === stepSubpipelineName(step)
      )
        ? [pipelineStepId(candidate, candidateIndex)]
        : []
    ));
  return {
    id,
    index,
    step,
    kind,
    tier: stepTier(step),
    cost: kind === 'review' ? 0 : (db ? avgStepCostUsd({ db, stepId: id }) : Number(step?.cost || 0)),
    dropGate: kind === 'review'
      || kind === 'exit'
      || (kind === 'filter' && String(step?.on_fail || 'drop').trim().toLowerCase() !== 'flag'),
    deps: [...new Set([
      ...stringArray(step?.depends_on),
      ...stringArray(step?.runs_after),
      ...reviewDeps,
      ...(earlierScore ? [earlierScore] : []),
    ])],
    executable: (() => {
      // generate is executable on the normal path when selected by selectDataflowSteps
      // (critical-path / AO_RUN_GENERATE / run_in_pipeline / fixture).
      const base = ['action', 'await_event', 'filter', 'enrich', 'extract', 'contact_source', 'compose', 'assign', 'review', 'wait', 'send_email', 'send_sms', 'linkedin_connect', 'manual_task', 'exit', 'generate', 'score', 'decide'];
      // Deterministic pipeline fixture mode also executes sourcing-like kinds via fixtures.
      if (String(process.env.AO_PIPELINE_FIXTURE || '').trim() === '1') {
        return [...base, 'geo_tiles', 'linkedin_profile_search', 'pipeline'].includes(kind);
      }
      return base.includes(kind);
    })(),
  };
});

const envFlag = (name: string) => String(process.env[name] || '').trim() === '1';

/**
 * Generate steps that non-generate pipeline steps (transitively) depend on.
 * e.g. a policy application step → a required generated dependency.
 */
export const criticalPathGenerateIds = (
  steps: Array<{ id: string; kind: string; deps: string[] }>,
): Set<string> => {
  const byId = new Map(steps.map((entry) => [entry.id, entry]));
  const critical = new Set<string>();
  for (const entry of steps) {
    if (entry.kind === 'generate') continue;
    for (const dep of entry.deps) {
      if (byId.get(dep)?.kind === 'generate') critical.add(dep);
    }
  }
  // Pull in generate→generate prerequisites of critical generates.
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of [...critical]) {
      const step = byId.get(id);
      if (!step) continue;
      for (const dep of step.deps) {
        if (byId.get(dep)?.kind === 'generate' && !critical.has(dep)) {
          critical.add(dep);
          changed = true;
        }
      }
    }
  }
  return critical;
};

/**
 * Whether a step stays in the dataflow step list.
 *
 * Non-generate always kept.
 *
 * Generate policy (production-first; fixtures only for $0 tests):
 * - **Critical path** (depended on transitively by any non-generate step, e.g.
 *   a generated dependency feeding a policy application): always on the normal path.
 *   Never requires AO_PIPELINE_FIXTURE.
 * - **Honest opt-in** (`run_in_pipeline: true` on the step or step.config):
 *   e.g. a configured generated asset — runs on production dataflow without
 *   AO_RUN_GENERATE, still subject to its `when:` gate (A/B/C only).
 * - **AO_RUN_GENERATE=1**: include every generate (expensive asset packs too).
 * - **AO_PIPELINE_FIXTURE=1**: full generate graph with deterministic fixtures.
 * - Otherwise deferred (not hidden from config — simply not selected for this run).
 */
export const includeStepInDataflow = ({
  step,
  criticalGenerateIds,
  pipelineFixture = envFlag('AO_PIPELINE_FIXTURE'),
  runGenerate = envFlag('AO_RUN_GENERATE'),
}: {
  step: { kind: string; id: string; step?: any };
  criticalGenerateIds: Set<string>;
  pipelineFixture?: boolean;
  runGenerate?: boolean;
}): boolean => {
  if (step.kind !== 'generate') return true;
  if (pipelineFixture || runGenerate) return true;
  if (criticalGenerateIds.has(step.id)) return true;
  const raw = step.step || {};
  if (raw.run_in_pipeline === true) return true;
  if (raw.config && typeof raw.config === 'object' && raw.config.run_in_pipeline === true) return true;
  return false;
};

export const selectDataflowSteps = (steps: DataflowStep[]): DataflowStep[] => {
  const criticalGenerateIds = criticalPathGenerateIds(steps);
  return steps.filter((step) => includeStepInDataflow({ step, criticalGenerateIds }));
};

const compareCost = (a: DataflowStep, b: DataflowStep) => (
  a.tier - b.tier
  || a.cost - b.cost
  || a.index - b.index
);

const defaultApplicable = (recordState: RecordState, step: DataflowStep) => (
  !recordState.status.dropped
  && step.executable
  && !recordState.resolved.has(step.id)
  && !recordState.pending.has(step.id)
  && !recordState.errored.has(step.id)
);

const dataReady = ({
  recordState,
  step,
  applicable,
  isDependencyResolved,
}: {
  recordState: RecordState;
  step: DataflowStep;
  applicable: (recordState: RecordState, step: DataflowStep) => boolean;
  isDependencyResolved: (recordState: RecordState, step: DataflowStep, dependencyId: string) => boolean;
}) => (
  applicable(recordState, step)
  && step.deps.every((dep) => isDependencyResolved(recordState, step, dep))
);

export const timeReady = ({
  recordState,
  step,
  applicable,
  isDependencyResolved,
  isTimeReady,
}: {
  recordState: RecordState;
  step: DataflowStep;
  applicable: (recordState: RecordState, step: DataflowStep) => boolean;
  isDependencyResolved: (recordState: RecordState, step: DataflowStep, dependencyId: string) => boolean;
  isTimeReady: (recordState: RecordState, step: DataflowStep) => boolean;
}) => dataReady({ recordState, step, applicable, isDependencyResolved }) && isTimeReady(recordState, step);

const economicallyReady = ({
  recordState,
  step,
  steps,
  applicable,
  isDependencyResolved,
  isTimeReady,
}: {
  recordState: RecordState;
  step: DataflowStep;
  steps: DataflowStep[];
  applicable: (recordState: RecordState, step: DataflowStep) => boolean;
  isDependencyResolved: (recordState: RecordState, step: DataflowStep, dependencyId: string) => boolean;
  isTimeReady: (recordState: RecordState, step: DataflowStep) => boolean;
}) => {
  if (!timeReady({ recordState, step, applicable, isDependencyResolved, isTimeReady })) return false;
  return !steps.some((candidate) => (
    candidate.dropGate
    && !recordState.resolved.has(candidate.id)
    && (
      recordState.pending.has(candidate.id)
      || timeReady({ recordState, step: candidate, applicable, isDependencyResolved, isTimeReady })
    )
    && compareCost(candidate, step) < 0
  ));
};

const nextStep = ({
  recordState,
  steps,
  applicable,
  isDependencyResolved,
  isTimeReady,
}: {
  recordState: RecordState;
  steps: DataflowStep[];
  applicable: (recordState: RecordState, step: DataflowStep) => boolean;
  isDependencyResolved: (recordState: RecordState, step: DataflowStep, dependencyId: string) => boolean;
  isTimeReady: (recordState: RecordState, step: DataflowStep) => boolean;
}) => steps
  .filter((step) => economicallyReady({
    recordState,
    step,
    steps,
    applicable, isDependencyResolved,
    isTimeReady,
  }))
  .sort(compareCost)[0] || null;

const notAttemptedReason = ({
  recordState,
  step,
  steps,
  applicable,
  isDependencyResolved,
  isTimeReady,
}: {
  recordState: RecordState;
  step: DataflowStep;
  steps: DataflowStep[];
  applicable: (recordState: RecordState, step: DataflowStep) => boolean;
  isDependencyResolved: (recordState: RecordState, step: DataflowStep, dependencyId: string) => boolean;
  isTimeReady: (recordState: RecordState, step: DataflowStep) => boolean;
}) => {
  if (recordState.status.dropped) return 'skipped:record_dropped';
  const byId = new Map(steps.map((candidate) => [candidate.id, candidate]));
  const upstreamErrors = new Set<string>();
  const visited = new Set<string>();
  const visitDependency = (dependencyId: string) => {
    if (visited.has(dependencyId)) return;
    visited.add(dependencyId);
    if (recordState.errored.has(dependencyId)) {
      upstreamErrors.add(dependencyId);
      return;
    }
    byId.get(dependencyId)?.deps.forEach(visitDependency);
  };
  step.deps.forEach(visitDependency);
  if (upstreamErrors.size > 0) return `skipped:upstream_errored:${[...upstreamErrors].join(',')}`;
  if (!step.executable) return `skipped:unsupported_step_kind:${step.kind || 'unknown'}`;
  if (recordState.resolved.has(step.id)) return 'skipped:already_resolved';
  if (recordState.pending.has(step.id)) return 'skipped:pending';
  const unmet = step.deps.filter((dep) => !isDependencyResolved(recordState, step, dep));
  if (unmet.length > 0) return `skipped:unresolved_dependencies:${unmet.join(',')}`;
  if (!applicable(recordState, step)) return 'skipped:not_applicable';
  if (!isTimeReady(recordState, step)) return 'skipped:not_time_ready';
  return 'skipped:not_scheduled';
};

const withAdvancePermit = async <T>(state: SchedulerState, limit: number, task: () => Promise<T>): Promise<T> => {
  const release = await acquireAdvancePermit(state, limit);
  try {
    return await task();
  } finally {
    release();
  }
};

const acquireAdvancePermit = async (state: SchedulerState, limit: number) => {
  const reserve = () => {
    state.activeAdvancers += 1;
    state.maxActiveAdvancers = Math.max(state.maxActiveAdvancers, state.activeAdvancers);
    const release = () => {
      const next = state.waiters.shift();
      if (next) {
        next(release);
        return;
      }
      state.activeAdvancers -= 1;
    };
    return release;
  };
  if (state.activeAdvancers < limit && state.waiters.length === 0) return reserve();
  return new Promise<() => void>((resolve) => {
    state.waiters = [...state.waiters, resolve];
  });
};

const withAdvancePermitImmediate = async <T>(state: SchedulerState, limit: number, task: () => T): Promise<T> => {
  const release = await acquireAdvancePermit(state, limit);
  try {
    return task();
  } finally {
    release();
  }
};

export const runDataflowCore = async ({
  records,
  steps,
  concurrency,
  initialResolvedByRecord = new Map<string, Set<string>>(),
  initialSkippedByRecord = new Map<string, Set<string>>(),
  isApplicable = defaultApplicable,
  isDependencyResolved = (recordState, _step, dependencyId) => recordState.resolved.has(dependencyId),
  isTimeReady,
  onStepOutcome,
  onStepNotAttempted,
  onRecordIdle,
  loadStep,
}: DataflowCoreOptions): Promise<DataflowCoreSummary> => {
  const state: SchedulerState = {
    activeAdvancers: 0,
    maxActiveAdvancers: 0,
    completedOrder: [],
    waiters: [],
  };
  const resolvedByRecord = new Map<string, Set<string>>();
  const pendingByRecord = new Map<string, Set<string>>();
  const attemptedByRecord = new Map<string, Set<string>>();
  const erroredByRecord = new Map<string, Set<string>>();
  const skippedByRecord = new Map<string, Set<string>>();
  const statusByRecord = new Map<string, { dropped: boolean }>();
  const sharedSet = (sets: Map<string, Set<string>>, id: string, initial?: Set<string>) => {
    const existing = sets.get(id);
    if (existing) return existing;
    const created = new Set<string>(initial || []);
    sets.set(id, created);
    return created;
  };
  const sharedStatus = (id: string) => {
    const existing = statusByRecord.get(id);
    if (existing) return existing;
    const created = { dropped: false };
    statusByRecord.set(id, created);
    return created;
  };
  const recordStates = records.map((record) => ({
    record,
    resolved: sharedSet(resolvedByRecord, getRecordRowId(record), initialResolvedByRecord.get(getRecordRowId(record))),
    pending: sharedSet(pendingByRecord, getRecordRowId(record)),
    attempted: sharedSet(attemptedByRecord, getRecordRowId(record)),
    errored: sharedSet(erroredByRecord, getRecordRowId(record)),
    skipped: sharedSet(skippedByRecord, getRecordRowId(record), initialSkippedByRecord.get(getRecordRowId(record))),
    status: sharedStatus(getRecordRowId(record)),
  }));
  // One advance coroutine per input row. For a given record it is fully serial:
  // select → await loadStep → await onStepOutcome → recurse. Cross-record
  // concurrency does not overlap steps of the same _row_id (unless the same id
  // appears twice in `records`). That serialisation is why per-record enrichment
  // ceilings can stay check-then-act without cost_reservations.
  const advance = async (recordState: RecordState): Promise<void> => {
    const selected = await withAdvancePermit(state, concurrency, async () => {
      const candidate = nextStep({
        recordState,
        steps,
        applicable: isApplicable,
        isDependencyResolved,
        isTimeReady,
      });
      if (candidate) recordState.pending.add(candidate.id);
      return candidate;
    });
    if (!selected) {
      if (onStepNotAttempted || onRecordIdle) {
        const reasons = steps
          .filter((step) => !recordState.attempted.has(step.id))
          .map((step) => ({ step, reason: notAttemptedReason({
            recordState, step, steps, applicable: isApplicable, isDependencyResolved, isTimeReady,
          }) }));
        if (onStepNotAttempted) {
          await Promise.all(reasons.map(({ step, reason }) => onStepNotAttempted(recordState, step, reason)));
        }
        onRecordIdle?.(recordState, reasons);
      }
      if (process.env.AO_DATAFLOW_DEBUG === '1') {
        const rid = getRecordRowId(recordState.record);
        const why = steps.map((candidate) => {
          const reasons: string[] = [];
          if (recordState.status.dropped) reasons.push('record_dropped');
          if (recordState.errored.size > 0) reasons.push(`record_errored:${[...recordState.errored].join('|')}`);
          if (!candidate.executable) reasons.push('not_executable');
          if (recordState.resolved.has(candidate.id)) reasons.push('already_resolved');
          if (recordState.pending.has(candidate.id)) reasons.push('pending');
          const unmet = candidate.deps.filter((dep) => !recordState.resolved.has(dep));
          if (unmet.length) reasons.push(`deps_unresolved:${unmet.join('|')}`);
          return `${candidate.id}=${reasons.length ? reasons.join(',') : 'ELIGIBLE?'}`;
        });
        process.stderr.write(`[dataflow-debug] ${rid}\n  ${why.join('\n  ')}\n`);
      }
      state.completedOrder = [...state.completedOrder, getRecordRowId(recordState.record)];
      return;
    }
    recordState.attempted.add(selected.id);
    const outcomePromise = await withAdvancePermitImmediate(state, concurrency, () => loadStep(selected, recordState.record, () => state.activeAdvancers));
    const persisted = await withAdvancePermit(state, concurrency, async () => onStepOutcome(recordState, selected, outcomePromise));
    recordState.pending.delete(selected.id);
    if (persisted.pending) recordState.pending.add(selected.id);
    if (persisted.errored) recordState.errored.add(selected.id);
    if (outcomePromise.executed === false) recordState.skipped.add(selected.id);
    recordState.record = persisted.record || recordState.record;
    if (persisted.resolved !== false) recordState.resolved.add(selected.id);
    recordState.status.dropped = Boolean(recordState.status.dropped || persisted.dropped);
    return advance(recordState);
  };
  await Promise.all(recordStates.map((recordState) => advance(recordState)));
  return {
    completed_order: state.completedOrder,
    max_active_advancers: state.maxActiveAdvancers,
  };
};

const readPassedPipelineEvents = ({ db, recordIds }: { db: any; recordIds: string[] }) => {
  if (recordIds.length === 0) return new Map<string, Set<string>>();
  const placeholders = recordIds.map(() => '?').join(', ');
  const rows = db.prepare(`
    SELECT record_id, step_id
    FROM pipeline_events
    WHERE passed = 1 AND record_id IN (${placeholders})
  `).all(...recordIds);
  const state = new Map<string, Set<string>>();
  rows.forEach((row: any) => {
    const recordId = String(row?.record_id || '').trim();
    const stepId = String(row?.step_id || '').trim();
    if (!recordId || !stepId) return;
    state.set(recordId, new Set([...(state.get(recordId) || new Set<string>()), stepId]));
  });
  return state;
};

const readSkippedPipelineEvents = ({ db, recordIds }: { db: any; recordIds: string[] }) => {
  if (recordIds.length === 0) return new Map<string, Set<string>>();
  const placeholders = recordIds.map(() => '?').join(', ');
  const rows = db.prepare(`
    SELECT record_id, step_id
    FROM pipeline_events
    WHERE passed = 1 AND reason LIKE 'skipped:%' AND record_id IN (${placeholders})
  `).all(...recordIds);
  return rows.reduce((state: Map<string, Set<string>>, row: any) => {
    const recordId = String(row?.record_id || '').trim();
    const stepId = String(row?.step_id || '').trim();
    if (!recordId || !stepId) return state;
    state.set(recordId, new Set([...(state.get(recordId) || new Set<string>()), stepId]));
    return state;
  }, new Map<string, Set<string>>());
};

const refreshRecord = ({ db, record }: { db: any; record: DataflowRecord }) => (
  db.prepare('SELECT * FROM records WHERE _row_id = ? OR id = ? LIMIT 1').get(getRecordRowId(record), getRecordRowId(record)) || record
);

const unchangedGenerateOutcome = ({
  db,
  listDir,
  config,
  step,
  record,
  force,
}: {
  db: any;
  listDir: string;
  config: Record<string, unknown>;
  step: DataflowStep;
  record: DataflowRecord;
  force: boolean;
}): StepExecutionOutcome | null => {
  if (force || step.kind !== 'generate') return null;
  const current = refreshRecord({ db, record });
  const stepConfig = enrichmentStepConfig(step.step);
  const cached = readStaleness({ db, recordId: getRecordRowId(current), stepId: step.id });
  const executionConfig = executionConfigForEnrichmentStep({ stepConfig, config, listDir });
  if (!isGenerateFresh({ cached, step: step.step, record: current, executionConfig, force })) return null;
  const outputs = stepConfig.outputs && typeof stepConfig.outputs === 'object'
    ? stepConfig.outputs as Record<string, unknown>
    : {};
  const outputKeys = Object.keys(outputs);
  // isGenerateFresh uses has-any empty detection; require every declared output
  // before claiming a successful unchanged skip with provided:true bookkeeping.
  if (!hasAllDeclaredOutputs({ record: current, outputKeys })) return null;
  return {
    passed: true,
    // Nothing ran; the provided:true claims below are still checked by the guard.
    executed: false,
    reason: 'skipped_unchanged_inputs',
    declaredOutputWrites: Object.fromEntries(outputKeys.map((name) => [name, {
      provided: true,
      value: current[name],
    }])),
  };
};

type PipelineClock = string | Date | (() => string | Date);

type TimeReadinessDb = {
  prepare: (sql: string) => {
    get: (...params: unknown[]) => Record<string, unknown> | undefined;
  };
};

// Falls back to nowIso() rather than `new Date()` so the AO_NOW test override
// is honoured here too — one clock for the whole run. An explicit
// caller-supplied clock still wins, so tests injecting their own are unaffected.
const clockIso = (clock?: PipelineClock) => {
  const value = typeof clock === 'function' ? clock() : (clock || nowIso());
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new Error(`Invalid pipeline clock value "${String(value)}".`);
  return parsed.toISOString();
};

const existingWakeAt = ({
  db,
  recordId,
  stepId,
}: {
  db: TimeReadinessDb;
  recordId: string;
  stepId: string;
}) => {
  const row = db.prepare(`
    SELECT wake_at
    FROM pipeline_events
    WHERE record_id = ? AND step_id = ?
      AND passed = 0 AND reason = 'wake_at' AND COALESCE(wake_at, '') != ''
    ORDER BY occurred_at DESC
    LIMIT 1
  `).get(recordId, stepId);
  return String(row?.wake_at || '');
};

const waitAnchorAt = ({
  db,
  recordState,
  step,
  now,
}: {
  db: TimeReadinessDb;
  recordState: RecordState;
  step: DataflowStep;
  now: string;
}) => {
  if (step.deps.length === 0) {
    return String(
      recordState.record.created_at
      || recordState.record._created_at
      || now,
    );
  }
  const placeholders = step.deps.map(() => '?').join(', ');
  const row = db.prepare(`
    SELECT MAX(occurred_at) AS occurred_at
    FROM pipeline_events
    WHERE record_id = ? AND passed = 1 AND step_id IN (${placeholders})
  `).get(getRecordRowId(recordState.record), ...step.deps);
  return String(row?.occurred_at || now);
};

const makeTimeReadiness = ({
  db,
  clock,
  config,
}: {
  db: TimeReadinessDb;
  clock?: PipelineClock;
  config: Record<string, unknown>;
}) => (recordState: RecordState, step: DataflowStep) => {
  const recordId = getRecordRowId(recordState.record);
  const now = clockIso(clock);
  if (step.kind === 'action') {
    const deferred = db.prepare(`
      SELECT wake_at
      FROM pipeline_events
      WHERE record_id = ? AND step_id = ? AND passed = 0
        AND reason GLOB 'deferred:*' AND COALESCE(wake_at, '') != ''
      ORDER BY occurred_at DESC, rowid DESC
      LIMIT 1
    `).get(recordId, step.id);
    const retryAfter = String(deferred?.wake_at || '');
    return !retryAfter || new Date(retryAfter).getTime() <= new Date(now).getTime();
  }
  if (step.kind !== 'wait') return true;
  const persistedWakeAt = existingWakeAt({ db, recordId, stepId: step.id });
  const wakeAt = persistedWakeAt || (() => {
    const stepConfig = step.step && typeof step.step === 'object'
      ? step.step as Record<string, unknown>
      : {};
    const operations = config.operations && typeof config.operations === 'object'
      ? config.operations as Record<string, unknown>
      : {};
    const timing = resolveWorkingDayConfig({
      ...stepConfig,
      timezone: stepConfig.timezone || operations.timezone,
    });
    const scheduled = computeWaitWakeAt({
      anchorAt: waitAnchorAt({ db, recordState, step, now }),
      after: String(step.step?.after || ''),
      workingDays: timing.workingDays,
      policy: timing.policy,
      timeZone: timing.timeZone,
    });
    insertPipelineEvent({
      db,
      event: {
        event_id: randomUUID(),
        record_id: recordId,
        step_id: step.id,
        kind: step.kind,
        passed: false,
        reason: 'wake_at',
        wake_at: scheduled.wakeAt,
        occurred_at: now,
      },
    });
    return scheduled.wakeAt;
  })();
  return new Date(wakeAt).getTime() <= new Date(now).getTime();
};

const hasAwaitingReviewEvent = ({ db, recordId, stepId }: { db: any; recordId: string; stepId: string }) => Boolean(db.prepare(`
  SELECT 1
  FROM pipeline_events
  WHERE record_id = ? AND step_id = ? AND kind = 'review'
    AND passed = 0 AND reason = 'awaiting_review'
  LIMIT 1
`).get(recordId, stepId));

const hasActiveReviewVerdict = ({ db, recordId, stepId }: { db: any; recordId: string; stepId: string }) => Boolean(db.prepare(`
  SELECT 1
  FROM overrides
  WHERE record_id = ? AND (cleared_at IS NULL OR cleared_at = '')
    AND (
      (kind = 'keep' AND (step_id = ? OR step_id = ''))
      OR (kind = 'drop' AND step_id = '' AND created_by = 'review:' || ?)
    )
  LIMIT 1
`).get(recordId, stepId, stepId));

export const hasUnapprovedPipelineReview = ({ db, recordId, reviewIds }: {
  db: any; recordId: string; reviewIds: string[];
}) => reviewIds.some((stepId) => hasAwaitingReviewEvent({ db, recordId, stepId })
  && !hasActiveReviewVerdict({ db, recordId, stepId }));

type KeepDirective = { keepAll: boolean; keepSteps: Set<string> };

export const withdrawalSteps = (config: unknown, from: string) => {
  const all = buildSteps({ steps: flattenPipelineSteps(config).filter((step) => step.kind !== 'on_event') });
  if (!all.some((step) => step.id === from)) throw new Error(`Unknown withdrawal step "${from}".`);
  const affected = new Set([from]);
  const expand = () => {
    const extra = all.filter((step) => !affected.has(step.id) && step.deps.some((dep) => affected.has(dep)));
    for (const step of extra) affected.add(step.id);
    if (extra.length) expand();
  };
  expand();
  const rerun = all.filter((step) => affected.has(step.id));
  if (rerun.some((step) => !step.executable || mustRemainResolvedForever(step) || step.kind === 'action')) {
    throw new Error('Withdrawal recheck includes an external action, permanent step or unsupported step.');
  }
  return rerun.map(({ id }) => id);
};

const initializeResolved = ({
  db,
  listDir,
  config,
  rows,
  steps,
  force,
  reapply,
  overridesByRecord = new Map<string, KeepDirective>(),
}: {
  db: any;
  listDir: string;
  config: Record<string, unknown>;
  rows: DataflowRecord[];
  steps: DataflowStep[];
  force: boolean;
  reapply: boolean;
  overridesByRecord?: Map<string, KeepDirective>;
}) => {
  const passed = readPassedPipelineEvents({ db, recordIds: rows.map((row) => getRecordRowId(row)) });
  return new Map(rows.map((row) => {
    const recordId = getRecordRowId(row);
    const initial = new Set(Array.from(passed.get(recordId) || []).filter((stepId) => {
      const step = steps.find((entry) => entry.id === stepId);
      if (!step) return true;
      // Score staleness is based on its declared capability values, not the
      // existence of a prior event. Let the stage compare that exact hash on
      // every pass so unchanged inputs are visibly skipped.
      if (step.kind === 'score') return false;
      // Transform stages own their staleness checks. Never pre-resolve them
      // from a historical pass event: that would hide declared-input changes.
      if (step.kind === 'extract' || step.kind === 'generate' || step.kind === 'compose') return false;
      if (step.kind === 'enrich' || step.kind === 'decide') return false;
      if (step.kind === 'contact_source') return false;
      if (step.kind === 'review') {
        if (!hasAwaitingReviewEvent({ db, recordId, stepId: step.id })) return true;
        return hasActiveReviewVerdict({ db, recordId, stepId: step.id });
      }
      if (step.kind === 'assign') {
        const cached = readStaleness({
          db,
          recordId,
          stepId: assignmentStalenessStepId(step.id),
        });
        return isAssignmentFresh({
          cached,
          step: step.step,
          record: row,
          listDir,
          force,
        });
      }
      // Transmitters / side-effecting steps: a prior pass is permanent. Re-running
      // a send because an input moved would contact a real business twice.
      if (mustRemainResolvedForever(step)) return true;
      // filter/exit gates: re-open only when the existing dep-hash (config + declared
      // inputs) is missing or stale. Never stamp-and-skip without verifying inputs.
      if (step.kind === 'filter' || step.kind === 'exit') {
        if (reapply) return false;
        const staleStepId = filterStalenessStepId(step.id);
        const cached = readStaleness({ db, recordId, stepId: staleStepId });
        if (!cached) return false;
        return isFilterDefFresh({
          cached,
          stepConfig: step.step,
          listDir,
          record: row,
        });
      }
      // No safe input-aware re-open path for other kinds → leave resolved.
      return true;
    }));
    // Force-resolve gates the human has chosen to keep this record past, even under
    // --reapply. Review gates execute once so their pass event is persisted.
    const keep = overridesByRecord.get(recordId);
    if (keep) {
      const kept = steps
        .filter((entry) => (
          entry.dropGate
          && entry.kind !== 'review'
          && (keep.keepAll || keep.keepSteps.has(entry.id))
        ))
        .map((entry) => entry.id);
      kept.forEach((id) => initial.add(id));
    }
    return [recordId, initial] as [string, Set<string>];
  }));
};

const makeApplicable = ({ db, listDir, config, force }: { db: any; listDir: string; config: unknown; force: boolean }) => {
  const holdingPipelines = holdingSubpipelineNames(config);
  return (recordState: RecordState, step: DataflowStep) => {
    if (!defaultApplicable(recordState, step)) return false;
    const subpipeline = stepSubpipelineName(step.step);
    if (
      subpipeline
      && (
        holdingPipelines.has(subpipeline)
        || pipelineNameForRecord({ config, record: recordState.record }) !== subpipeline
      )
    ) {
      return false;
    }
    if (step.kind === 'review') {
      const recordId = getRecordRowId(recordState.record);
      if (!hasAwaitingReviewEvent({ db, recordId, stepId: step.id })) return true;
      return hasActiveReviewVerdict({ db, recordId, stepId: step.id });
    }
    if (step.kind === 'manual_task') {
      const recordId = getRecordRowId(recordState.record);
      const awaiting = Boolean(db.prepare(`
        SELECT 1 AS ok
        FROM pipeline_events
        WHERE record_id = ? AND step_id = ? AND kind = 'manual_task'
          AND passed = 0 AND reason = 'awaiting_manual'
        LIMIT 1
      `).get(recordId, step.id)?.ok);
      if (!awaiting) return true;
      // Parked until completeManualTask writes a passed event.
      const completed = Boolean(db.prepare(`
        SELECT 1 AS ok
        FROM pipeline_events
        WHERE record_id = ? AND step_id = ? AND kind = 'manual_task' AND passed = 1
        LIMIT 1
      `).get(recordId, step.id)?.ok);
      return completed;
    }
    return true;
  };
};

const makeDependencyResolved = ({
  listDir,
  steps,
}: {
  listDir: string;
  steps: DataflowStep[];
}) => {
  const byId = new Map(steps.map((step) => [step.id, step]));
  return (recordState: RecordState, _step: DataflowStep, dependencyId: string) => {
    if (recordState.resolved.has(dependencyId)) return true;
    const dependency = byId.get(dependencyId);
    if (dependency?.kind !== 'review') return false;
    const predicate = whenPredicateForStep({ step: dependency.step, stepConfig: dependency.step });
    if (!predicate) return false;
    return !shouldRunForRecord({
      record: recordState.record,
      predicate,
      listDir,
    }).passed;
  };
};

const createLazyExecutionContext = ({
  db,
  listDir,
  config,
  force,
  rerunStepIds = new Set<string>(),
  explicitStepIds = new Set<string>(),
  clock,
}: {
  db: any;
  listDir: string;
  config: any;
  force: boolean;
  rerunStepIds?: Set<string>;
  explicitStepIds?: Set<string>;
  clock?: PipelineClock;
}) => {
  const state: { mcp: any; toolCatalog: any } = { mcp: null, toolCatalog: null };
  return async (step: DataflowStep) => {
    if (
      (step.kind === 'enrich' || step.kind === 'generate')
      && enrichmentStepNeedsMcp(step.step, { listDir })
      && !state.mcp
    ) {
      state.mcp = await getMcpClient();
    }
    if (PIPELINE_ACTION_KINDS.has(step.kind) && step.step?.config?.tool && !state.mcp) state.mcp = await getMcpClient();
    if ((step.kind === 'enrich' || step.kind === 'generate' || PIPELINE_ACTION_KINDS.has(step.kind)) && !state.toolCatalog) {
      state.toolCatalog = readToolCatalog(listDir);
    }
    return {
      db,
      listDir,
      config,
      aiConfig: config?.ai || {},
      mcp: state.mcp,
      toolCatalog: state.toolCatalog,
      force: force || rerunStepIds.has(step.id),
      forceWhen: explicitStepIds.has(step.id),
      now: clockIso(clock),
    };
  };
};

const unsupportedStepErrors = (steps: DataflowStep[]) => steps
  .filter((entry) => !entry.executable)
  .map((entry) => ({ step: entry.id, error: `unsupported_pipeline_step_kind:${entry.kind || 'unknown'}` }));

export const runPipelineDataflow = async ({
  listDir,
  where = '',
  limit = 0,
  pipelineName = '',
  dryRun = false,
  force = false,
  reapply = false,
  rerunSteps = [],
  withdrawal,
  factoryAdmission,
  factoryTransport,
  factoryRowOrder,
  concurrency,
  clock,
}: {
  listDir: string;
  where?: string;
  limit?: number;
  pipelineName?: string;
  dryRun?: boolean;
  force?: boolean;
  reapply?: boolean;
  rerunSteps?: string[];
  withdrawal?: { batch: number; from: string };
  factoryAdmission?: <T>(stepId: string, load: () => Promise<T>) => Promise<T>;
  factoryTransport?: {steps: Set<string>; rows?: Map<string, {step_id:string; attempt_count:number}>};
  factoryRowOrder?: string[];
  concurrency?: number;
  clock?: PipelineClock;
}) => {
  // Canary isolation: refuse unscoped mutations against dirty prod corpus.
  const canaryConfig = dryRun
    ? loadCanaryConfig({ listDir })
    : assertListAccessForMutation(listDir);

  const { config, errors } = readConfig(listDir);
  if (errors.length > 0) throw new Error(`Invalid config: ${errors.join('; ')}`);
  const selectedPipeline = String(pipelineName || '').trim();
  if (selectedPipeline) {
    const resolved = resolveConfiguredSequence({ config, name: selectedPipeline });
    if (resolved.kind !== 'pipeline') {
      throw new Error(`Sequence "${selectedPipeline}" is not a pipeline.`);
    }
  }
  prepareFieldCheckValueFiles({ config, listDir });
  assertPhaseModelReferences({
    config: {
      ...config,
      pipeline: flattenPipelineSteps(config)
        .filter((step) => !['wait', 'on_event'].includes(String(step?.kind || ''))),
    },
    phase: 'pipeline',
  });
  const graph = validatePipelineGraph(config, { listDir });
  graph.warnings.forEach((warning) => console.warn(warning));
  if (graph.errors.length > 0) throw new Error(`Invalid pipeline graph: ${graph.errors.join('; ')}`);

  const rawSteps: any[] = (factoryAdmission ? factoryPreparation(config).steps : flattenPipelineSteps(config))
    .filter((step) => String(step?.kind || '') !== 'on_event');
  const explicitStepIds = new Set(rerunSteps.map((id) => id.trim()).filter(Boolean));
  for (const id of explicitStepIds) {
    const step = rawSteps.find((candidate) => candidate.id === id);
    if (!step || step.kind !== 'enrich' || step.side_effecting === true ||
        /"(?:human_contact|external_mutation)"/.test(JSON.stringify([step.tool,step.waterfall,step.fallback_tools]))) {
      throw new Error(`--rerun-step requires a non-transmitting enrichment step: "${id}".`);
    }
  }
  const db = openListDb({ listDir, readonly: dryRun });
  const factory = config.canary;
  const yieldSample = factoryAdmission ? new Map<string, { passed: number; rejected: number }>() : null;
  const digest = factory && !dryRun ? configDigest(listDir) : '';
  let runId = '';
  try {
    if (factory && !dryRun) {
      ensureFactorySchema(db);
      if (!factoryAdmission) baselineFactoryClears({ db, listDir, config, now: clockIso(clock) });
      if (canaryState(db, factory, clockIso(clock)).stopped) {
        throw new Error('ANDON stopped: record a named decision with ao canary resume before starting new work.');
      }
    }
    // Keep generates required by a non-generate policy step.
    // Non-critical generate stays deferred unless AO_RUN_GENERATE=1 or run_in_pipeline.
    // Fixture mode still includes the full generate graph for deterministic dry runs.
    const declaredSteps = buildSteps({ db, steps: rawSteps });
    const repeat = withdrawal ? new Set(withdrawalSteps(config, withdrawal.from)) : null;
    const steps = repeat
      ? declaredSteps.filter(({ id }) => repeat.has(id))
      : selectDataflowSteps(declaredSteps);
    const deferredSteps = repeat ? [] : declaredSteps.filter((step) => !steps.some((selected) => selected.id === step.id));
    // Select canary-allowed in-play set FIRST. A declared contact writer must
    // run before reachability reconciliation: an unreachable record can carry
    // the field or provider result that repairs its delivery state.
    // Filter canary before limit so excluded production rows cannot starve allowlist.
    const gateIds = steps
      .filter((step) => step.kind === 'filter' || step.kind === 'exit')
      .map((step) => step.id);
    const reexamineDropped = gateIds.length === 0
      ? []
      : db.prepare(`
        SELECT record.*
        FROM records record
        WHERE COALESCE(record.disqualified_at, '') != ''
          AND record.disqualified_gate IN (${gateIds.map(() => '?').join(', ')})
          AND NOT EXISTS (
            SELECT 1 FROM overrides override
            WHERE override.record_id = record._row_id
              AND (override.cleared_at IS NULL OR override.cleared_at = '')
          )
          ${where ? `AND (${where})` : ''}
      `).all(...gateIds).filter((record: DataflowRecord) => {
        const step = steps.find((candidate) => candidate.id === String(record.disqualified_gate || ''));
        if (!step) return false;
        const cached = readStaleness({ db, recordId: getRecordRowId(record), stepId: filterStalenessStepId(step.id) });
        return !isFilterDefFresh({ cached, stepConfig: step.step, listDir, record });
      });
    const requestedRows = withdrawal ? db.prepare(`
      SELECT * FROM records WHERE factory_withdrawn_batch=? AND disqualified_gate='@withdrawn'
        AND lower(trim(CAST(COALESCE(suppressed,0) AS TEXT))) IN ('','0','false','no','off')
        AND (${where || '1'})
    `).all(withdrawal.batch) : [
      ...readInPlayRows({ db, where, limit: 0, includeOptedOut: true }),
      ...reexamineDropped,
    ].filter((record, index, all) => all.findIndex((candidate) => getRecordRowId(candidate) === getRecordRowId(record)) === index);
    const inPlayRows = requestedRows.filter((record) => String(record.sequence_status || '').trim().toLowerCase() !== 'opted_out');
    const canaryRows = filterRecordsForCanary(inPlayRows, canaryConfig);
    const reachesContacts = Boolean(withdrawal) || canRepairReachability(steps);
    const reconciledRows = reachesContacts
      ? canaryRows
      : canaryRows.flatMap((record) => {
        if (dryRun || !pipelineNameForRecord({ config, record })) return [record];
        const reconciled = reconcileSequenceReachability({ db, record });
        return reconciled.reachable ? [reconciled.record] : [];
      });
    const selectedRows = selectedPipeline
      ? reconciledRows.filter((record) => pipelineNameForRecord({ config, record }) === selectedPipeline)
      : reconciledRows;
    const suppliedOrder = new Map(factoryRowOrder?.map((id,index)=>[id,index]));
    const direction = (id:string) => suppliedOrder.get(id) ?? Number.MAX_SAFE_INTEGER;
    const orderedRows = suppliedOrder.size ? [...selectedRows].sort((a,b)=>direction(getRecordRowId(a))-direction(getRecordRowId(b))) : selectedRows;
    const selectedRowsWithLimit = Number(limit || 0) > 0 ? orderedRows.slice(0, Number(limit || 0)) : orderedRows;
    const selection = {
      requested: requestedRows.length,
      selected: selectedRowsWithLimit.length,
      excluded: [
        ...(requestedRows.length === inPlayRows.length ? [] : [{
          selector: 'opted_out',
          reason: 'sequence_status_opted_out',
          count: requestedRows.length - inPlayRows.length,
        }]),
        ...(inPlayRows.length === canaryRows.length ? [] : [{
          selector: 'canary_allowlist',
          reason: canaryConfig.mode === 'strict' && canaryConfig.allowlist_record_ids.length === 0
            ? 'strict_mode_empty_allowlist'
            : 'record_id_not_allowlisted',
          count: inPlayRows.length - canaryRows.length,
        }]),
        ...(canaryRows.length === reconciledRows.length ? [] : [{
          selector: 'reachability',
          reason: 'sequence_unreachable',
          count: canaryRows.length - reconciledRows.length,
        }]),
        ...(reconciledRows.length === selectedRows.length ? [] : [{
          selector: 'named_pipeline',
          reason: 'pipeline_name_mismatch',
          count: reconciledRows.length - selectedRows.length,
        }]),
        ...(selectedRows.length === selectedRowsWithLimit.length ? [] : [{
          selector: 'limit',
          reason: 'limit_reached',
          count: selectedRows.length - selectedRowsWithLimit.length,
        }]),
      ],
    };
    const selectedForRun = dryRun
      ? selectedRowsWithLimit
      : selectedRowsWithLimit.map((record) => {
        const recordId = getRecordRowId(record);
        if (!recordId) return record;
        syncPrimaryContactProjection({ db, recordId, contactPolicy: config.contact_policy });
        return db.prepare('SELECT * FROM records WHERE _row_id = ?').get(recordId) || record;
      });
    // Honor human decision overrides only for the canary-scoped set.
    if (!dryRun) {
      reconcileOverrides({
        db,
        recordIds: selectedForRun.map((r) => getRecordRowId(r)).filter(Boolean),
      });
      reconcileFieldOverrides({
        db,
        recordIds: selectedForRun.map((r) => getRecordRowId(r)).filter(Boolean),
      });
    }
    // Rows were selected before reconcile. A human drop that reconcile just
    // applied takes the record out of this run, the same as if it had been
    // applied before selection.
    const rows = dryRun
      ? selectedForRun
      : selectedForRun.filter((record) => {
        const current = refreshRecord({ db, record });
        return !(
          String(current.disqualified_at || '').trim() !== ''
          && String(current.disqualified_gate || '') === OVERRIDE_GATE
        );
      });
    if (rows.length < selectedForRun.length) {
      selection.excluded.push({
        selector: 'override_drop',
        reason: 'dropped_by_human_override',
        count: selectedForRun.length - rows.length,
      });
      selection.selected = rows.length;
    }
    if (dryRun) {
      return {
        ...simulatePipeline({
          db,
          listDir,
          config,
          steps: steps.map((entry) => ({ ...entry.step, id: entry.id })),
          baseRows: rows,
          force,
          reapply,
          rerunSteps,
        }),
        selection,
        ...(factory && rows.length === 0 ? { factory_exit: 1 } : {}),
      };
    }
    const overridesByRecord = overridesByRecordMap({ db });
    const reviewIds = declaredSteps.filter(({ kind }) => kind === 'review').map(({ id }) => id);

    const largestBatch = largestBatchSize(steps);
    const globalConcurrency = Math.max(1, Math.floor(Number(concurrency || Math.max(10, largestBatch))));
    if (globalConcurrency < largestBatch) {
      throw new Error(`Pipeline dataflow concurrency (${globalConcurrency}) must be >= largest batch_size (${largestBatch}).`);
    }

    const byStep: Record<string, number> = {};
    const toolFailures: SliceToolFailure[] = [];
    const configuredStepIds = new Set(steps.map(({ id }) => id));
    const asOf = clockIso(clock);
    const recovering = new Map(factoryTransport?.rows);
    const coolingSteps = factory ? new Set([...readRetryWindows(db, asOf, configuredStepIds),
      ...readPendingToolOriginals(db, asOf, configuredStepIds),
      ...readNoMailboxHolds(db,asOf).filter(({step_id})=>!explicitStepIds.has(step_id))]
      .filter(({record_id,step_id}) => recovering.get(record_id)?.step_id !== step_id)
      .map(({ record_id, step_id }) => JSON.stringify([record_id, step_id]))) : new Set<string>();
    const timeReady = makeTimeReadiness({ db, clock, config });
    const summary = {
      records_in: rows.length,
      selection,
      by_step: byStep,
      survivors: rows.length,
      declared_steps: declaredSteps.length,
      steps: steps.length,
      processed: 0,
      failed: 0,
      errored: 0,
      review_flagged: 0,
      awaiting_review: 0,
      newly_parked: 0,
      skipped_passed: 0,
      deferred: 0,
      not_attempted: 0,
      errors: unsupportedStepErrors(steps) as any[],
    };
    const resolvedByRecord = initializeResolved({ db, listDir, config, rows, steps, force, reapply, overridesByRecord });
    if (repeat) for (const resolved of resolvedByRecord.values()) {
      for (const id of repeat) resolved.delete(id);
    }
    const skippedByRecord = readSkippedPipelineEvents({ db, recordIds: rows.map((row) => getRecordRowId(row)) });
    summary.skipped_passed = rows.reduce((total, row) => total + steps.filter((step) => (
      (step.kind === 'filter' || step.kind === 'exit')
      && resolvedByRecord.get(getRecordRowId(row))?.has(step.id)
      && hasPassedStep({
        db,
        recordId: getRecordRowId(row),
        stepId: step.id,
        contactId: String((row as any).active_contact_id || (row as any).contact_id || '') || null,
      })
    )).length, 0);

    emitActivity({ event: 'phase_start', phase: 'pipeline', rows: rows.length, steps: steps.length, engine: 'dataflow' });
    runId = beginRun(db, { phase: 'pipeline', target: rows.length, message: `Filtering ${rows.length} records` });
    const progressState = { done: 0 };
    const heartbeatTimer = setInterval(() => heartbeat(db, runId), 3000);
    // Revoke drafts / close parks that are no longer applicable before the
    // scheduler runs — operator queues must not keep offering dead work while
    // the engine correctly skips the underlying step.
    for (const row of rows) {
      try {
        revokeInapplicableDraftsForRecord({ db, record: row });
        closeInapplicableManualParksForRecord({
          db,
          config,
          record: row,
          listDir,
          now: clockIso(clock),
        });
      } catch {
        // Reconcile must not abort the pipeline run.
      }
    }
    for (const row of rows) {
      const recordId = getRecordRowId(row);
      for (const step of deferredSteps) {
        insertPipelineEvent({
          db,
          event: {
            event_id: randomUUID(),
            record_id: recordId,
            step_id: step.id,
            kind: step.kind,
            passed: false,
            reason: 'skipped:deferred_generate',
            occurred_at: clockIso(clock),
          },
        });
        summary.deferred += 1;
      }
    }
    const contextFor = createLazyExecutionContext({
      db,
      listDir,
      config,
      force,
      rerunStepIds: repeat ?? explicitStepIds,
      explicitStepIds,
      clock,
    });
    const loaders = new Map<string, ReturnType<typeof createBatchLoader<DataflowRecord, StepExecutionOutcome>>>();
    const loaderFor = (step: DataflowStep, inFlight: () => number) => {
      const existing = loaders.get(step.id);
      if (existing) return existing;
      const loader = createBatchLoader<DataflowRecord, StepExecutionOutcome>({
        maxBatch: stepBatchSize(step.step),
        windowMs: stepBatchWindowMs(step.step),
        inFlight,
        executor: async (batchRows) => {
          const execute = async () => executeStepBatch(await contextFor(step), step.step, step.id, batchRows);
          return factoryAdmission ? factoryAdmission(step.id, execute) : execute();
        },
        fallback: async (_record, cause) => ({ passed: false, errored: true, reason: formatErrorMessage(cause, 'batch_failed') }),
        onFlush: async (info) => {
          emitActivity({ event: 'batch_flush', phase: 'pipeline', step: step.id, size: info.size, reason: info.reason, wait_ms: info.wait_ms, exec_ms: info.exec_ms });
          db.prepare(`
            INSERT INTO batch_events (run_id, step_id, size, reason, wait_ms, exec_ms, occurred_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(runId, step.id, info.size, info.reason, info.wait_ms, info.exec_ms, info.occurred_at);
        },
      });
      loaders.set(step.id, loader);
      return loader;
    };

    const persistOutcome: DataflowCoreOptions['onStepOutcome'] = async (recordState, step, outcome) => {
        const recordId = getRecordRowId(recordState.record);
        const now = clockIso(clock);
        /** Open stage review on every pipeline path that records awaiting_manual. */
        const openManualParkReview = (parkRecord: Record<string, unknown>) => {
          if (String(outcome.reason || '') !== 'awaiting_manual' && step.kind !== 'manual_task') {
            return parkRecord;
          }
          const rawStep = (step.step && typeof step.step === 'object')
            ? step.step as Record<string, unknown>
            : { kind: step.kind, id: step.id };
          const usesAssetId = String((rawStep as any).uses_asset || '').trim();
          const assetForStep = usesAssetId
            ? findAsset({ db, rowId: recordId, stepId: usesAssetId })
            : null;
          const reviewOpen = ensureStageReviewOnManualTaskPark({
            db,
            record: parkRecord,
            step: rawStep,
            projectConfig: config,
            stageId: step.id,
            stepKind: String(rawStep.kind || step.kind || 'manual_task'),
            taskType: String(
              (rawStep.config as any)?.task_type
              || (rawStep.config as any)?.taskType
              || '',
            ),
            channel: String((rawStep.config as any)?.channel || ''),
            assetForStep,
            activeContactId: String(
              parkRecord.active_contact_id || parkRecord.contact_id || '',
            ) || null,
          });
          if (reviewOpen.error) {
            console.warn(
              `[manual_task park] stage review open failed for ${recordId}/${step.id}:`,
              reviewOpen.error,
            );
          }
          return reviewOpen.record;
        };
        if (outcome.parked) {
          const reason = String(outcome.reason || 'Awaiting author step approval.');
          const alreadyParked = Boolean(db.prepare(`
            SELECT 1 AS ok
            FROM pipeline_events
            WHERE record_id = ? AND step_id = ? AND kind = ?
              AND passed = 0 AND reason = ?
            LIMIT 1
          `).get(recordId, step.id, step.kind, reason)?.ok);
          if (!alreadyParked) {
            insertPipelineEvent({
              db,
              event: {
                event_id: randomUUID(),
                record_id: recordId,
                step_id: step.id,
                kind: step.kind,
                passed: false,
                reason,
                side_effecting: Boolean(step.step?.side_effecting),
                occurred_at: now,
              },
            });
          }
          // Channel-style parks (parked:true + awaiting_manual) must open reviews too.
          if (reason === 'awaiting_manual' || step.kind === 'manual_task') {
            openManualParkReview(recordState.record as Record<string, unknown>);
          }
          summary.newly_parked += alreadyParked ? 0 : 1;
          progressState.done += 1;
          tickProgress(db, runId, { done: progressState.done, target: rows.length });
          emitActivity({
            event: 'step_complete',
            phase: 'pipeline',
            step: step.id,
            kind: step.kind,
            parked: 1,
            rows: 1,
          });
          return {
            record: refreshRecord({ db, record: recordState.record }),
            resolved: false,
            pending: true,
          };
        }
        // enrich + generate both write fields then must refresh so dependents (policy_apply) see them.
        if (step.kind === 'enrich' || step.kind === 'decide' || step.kind === 'extract' || step.kind === 'contact_source' || step.kind === 'generate' || step.kind === 'compose' || step.kind === 'score') {
          if (outcome.errored) {
            const error = String(outcome.reason || 'failed');
            if (step.kind === 'score') {
              insertPipelineEvent({
                db,
                event: {
                  event_id: randomUUID(),
                  record_id: recordId,
                  step_id: step.id,
                  kind: step.kind,
                  passed: false,
                  reason: error,
                  occurred_at: now,
                },
              });
            }
            db.prepare(`
              INSERT INTO errored_events (run_id, record_id, step_id, kind, error, occurred_at)
              VALUES (?, ?, ?, ?, ?, ?)
            `).run(runId, recordId, step.id, step.kind, error, now);
            summary.failed += 1;
            summary.errored += 1;
            summary.errors.push({ step: step.id, record_id: recordId, error, errored: true });
            progressState.done += 1;
            tickProgress(db, runId, { done: progressState.done, target: rows.length });
            emitActivity({ event: 'error', phase: 'pipeline', step: step.id, row: recordId, detail: error, errored: true });
            return { record: refreshRecord({ db, record: recordState.record }), resolved: false, errored: true };
          }
          // Persist the step's own pass verdict. For generate, structural emptiness under
          // on_error: empty is passed:false + errored:false; we still resolve so dependents
          // unlock, while hasPassedStep remains false. Enrich soft-handled tool failures
          // already set passed:false here (was previously overwritten to true).
          insertPipelineEvent({
            db,
            event: {
              event_id: randomUUID(),
              record_id: recordId,
              step_id: step.id,
              kind: step.kind,
              passed: Boolean(outcome.passed),
              reason: String(outcome.reason || ''),
              side_effecting: Boolean(step.step?.side_effecting),
              occurred_at: now,
            },
          });
          if (outcome.executed !== false) byStep[step.id] = Number(byStep[step.id] || 0) + 1;
          summary.processed += outcome.passed ? 1 : 0;
          summary.failed += outcome.passed ? 0 : 1;
          if (!outcome.passed) summary.errors.push({ step: step.id, record_id: recordId, error: String(outcome.reason || 'failed') });
          progressState.done += 1;
          tickProgress(db, runId, { done: progressState.done, target: rows.length });
          emitActivity({ event: 'step_complete', phase: 'pipeline', step: step.id, kind: step.kind, processed: outcome.passed ? 1 : 0, failed: outcome.passed ? 0 : 1 });
          // Resolve even when !passed so the graph continues; not errored so no strand.
          return { record: refreshRecord({ db, record: recordState.record }) };
        }

        if (outcome.errored) {
          const error = String(outcome.reason || 'failed');
          db.prepare(`
            INSERT INTO errored_events (run_id, record_id, step_id, kind, error, occurred_at)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(runId, recordId, step.id, step.kind, error, now);
          summary.failed += 1;
          summary.errored += 1;
          summary.errors.push({ step: step.id, record_id: recordId, error, errored: true });
          progressState.done += 1;
          tickProgress(db, runId, { done: progressState.done, target: rows.length });
          emitActivity({ event: 'error', phase: 'pipeline', step: step.id, row: recordId, detail: error, errored: true });
          return { record: refreshRecord({ db, record: recordState.record }), resolved: false, errored: true };
        }

        if (step.kind === 'assign') {
          insertPipelineEvent({
            db,
            event: {
              event_id: randomUUID(),
              record_id: recordId,
              step_id: step.id,
              kind: step.kind,
              passed: true,
              reason: String(outcome.reason || ''),
              occurred_at: now,
            },
          });
          writeStaleness({
            db,
            recordId,
            stepId: assignmentStalenessStepId(step.id),
            depHash: assignmentDepHash({ step: step.step, record: refreshRecord({ db, record: recordState.record }), listDir }),
            cacheTtl: '',
            cacheTtlSeconds: 0,
          });
          summary.processed += 1;
          progressState.done += 1;
          tickProgress(db, runId, { done: progressState.done, target: rows.length });
          emitActivity({ event: 'step_complete', phase: 'pipeline', step: step.id, kind: step.kind, processed: 1, rows: 1 });
          return { record: refreshRecord({ db, record: recordState.record }) };
        }

        if (step.kind === 'review') {
          if (outcome.passed) {
            insertPipelineEvent({
              db,
              event: {
                event_id: randomUUID(),
                record_id: recordId,
                step_id: step.id,
                kind: step.kind,
                passed: true,
                reason: String(outcome.reason || ''),
                occurred_at: now,
              },
            });
            progressState.done += 1;
            tickProgress(db, runId, { done: progressState.done, target: rows.length });
            emitActivity({ event: 'step_complete', phase: 'pipeline', step: step.id, kind: step.kind, passed: 1, rows: 1 });
            return { record: refreshRecord({ db, record: recordState.record }) };
          }
          if (String(outcome.reason || '') === 'review: dropped') {
            insertPipelineEvent({
              db,
              event: {
                event_id: randomUUID(),
                record_id: recordId,
                step_id: step.id,
                kind: step.kind,
                passed: false,
                reason: 'review: dropped',
                occurred_at: now,
              },
            });
            byStep[step.id] = Number(byStep[step.id] || 0) + 1;
            progressState.done += 1;
            tickProgress(db, runId, { done: progressState.done, target: rows.length });
            emitActivity({ event: 'step_complete', phase: 'pipeline', step: step.id, kind: step.kind, dropped: 1, rows: 1 });
            return { record: refreshRecord({ db, record: recordState.record }), dropped: true };
          }
          const alreadyAwaiting = hasAwaitingReviewEvent({ db, recordId, stepId: step.id });
          if (!alreadyAwaiting) {
            insertPipelineEvent({
              db,
              event: {
                event_id: randomUUID(),
                record_id: recordId,
                step_id: step.id,
                kind: step.kind,
                passed: false,
                reason: 'awaiting_review',
                occurred_at: now,
              },
            });
          }
          summary.newly_parked += alreadyAwaiting ? 0 : 1;
          progressState.done += 1;
          tickProgress(db, runId, { done: progressState.done, target: rows.length });
          emitActivity({ event: 'step_complete', phase: 'pipeline', step: step.id, kind: step.kind, awaiting_review: 1, rows: 1 });
          return { record: refreshRecord({ db, record: recordState.record }), resolved: false };
        }

        if (
          (step.kind === 'manual_task' && !isSkippedWhenOutcome(outcome))
          || String(outcome.reason || '') === 'awaiting_manual'
        ) {
          const alreadyAwaiting = Boolean(db.prepare(`
            SELECT 1 AS ok
            FROM pipeline_events
            WHERE record_id = ? AND step_id = ? AND kind = 'manual_task'
              AND passed = 0 AND reason = 'awaiting_manual'
            LIMIT 1
          `).get(recordId, step.id)?.ok);
          if (!alreadyAwaiting) {
            insertPipelineEvent({
              db,
              event: {
                event_id: randomUUID(),
                record_id: recordId,
                step_id: step.id,
                kind: 'manual_task',
                passed: false,
                reason: 'awaiting_manual',
                side_effecting: Boolean(step.step?.side_effecting),
                occurred_at: now,
              },
            });
          }
          // Pipeline short-circuit parks here without executeChannelStep — open
          // the stage review on this path so stage-review list/complete work.
          openManualParkReview(recordState.record as Record<string, unknown>);
          summary.newly_parked += alreadyAwaiting ? 0 : 1;
          progressState.done += 1;
          tickProgress(db, runId, { done: progressState.done, target: rows.length });
          emitActivity({
            event: 'step_complete',
            phase: 'pipeline',
            step: step.id,
            kind: 'manual_task',
            awaiting_manual: 1,
            rows: 1,
          });
          return { record: refreshRecord({ db, record: recordState.record }), resolved: false };
        }

        if (step.kind === 'action' || step.kind === 'await_event' || step.kind === 'wait' || PIPELINE_ACTION_KINDS.has(step.kind)) {
          const reason = String(outcome.reason || '');
          const deferred = Boolean(outcome.deferred);
          const parked = Boolean(outcome.parked) || deferred;
          const alreadyParked = parked && Boolean(db.prepare(`
            SELECT 1 AS ok
            FROM pipeline_events
            WHERE record_id = ? AND step_id = ? AND kind = ?
              AND passed = 0 AND reason = ?
            LIMIT 1
          `).get(recordId, step.id, step.kind, reason)?.ok);
          if (!alreadyParked) {
            insertPipelineEvent({
              db,
              event: {
                event_id: randomUUID(),
                record_id: recordId,
                step_id: step.id,
                kind: step.kind,
                passed: outcome.passed,
                reason: deferred ? `deferred:${reason}` : reason,
                wake_at: deferred ? String(outcome.retryAfter || '') : '',
                side_effecting: Boolean(step.step?.side_effecting),
                occurred_at: now,
              },
            });
          }
          summary.processed += outcome.passed ? 1 : 0;
          summary.failed += outcome.passed || parked ? 0 : 1;
          if (deferred) summary.deferred += 1;
          if (parked) summary.newly_parked += alreadyParked ? 0 : 1;
          if (!outcome.passed && !parked) {
            summary.errors.push({
              step: step.id,
              record_id: recordId,
              error: reason || 'failed',
            });
          }
          progressState.done += 1;
          tickProgress(db, runId, { done: progressState.done, target: rows.length });
          emitActivity({
            event: 'step_complete',
            phase: 'pipeline',
            step: step.id,
            kind: step.kind,
            processed: outcome.passed ? 1 : 0,
            failed: outcome.passed || parked ? 0 : 1,
            parked: parked ? 1 : 0,
            rows: 1,
          });
          return {
            record: refreshRecord({ db, record: recordState.record }),
            resolved: outcome.passed,
            errored: !outcome.passed && !parked,
            pending: parked,
          };
        }

        // A human "keep" override on a failing drop gate converts the verdict to a
        // pass (audited), so the record is never dropped here.
        const keep = overridesByRecord.get(recordId);
        const keptHere = step.dropGate && !outcome.passed && Boolean(keep && (keep.keepAll || keep.keepSteps.has(step.id)));
        const effectivePassed = outcome.passed || keptHere;
        const skippedByWhen = isSkippedWhenOutcome(outcome);
        const currentRecord = refreshRecord({ db, record: recordState.record });
        const hadPriorPass = hasPassedStep({ db, recordId, stepId: step.id });
        const reason = effectivePassed
          ? (keptHere
            ? `override: kept (auto-verdict was: ${String(outcome.reason || '').trim() || 'failed'})`
            : (skippedByWhen
              ? String(outcome.reason || '')
              : (hadPriorPass
                // Distinct from skipped:already_resolved so operators can see a gate was re-examined.
                ? REEXAMINED_INPUTS_CHANGED_REASON
                : String(outcome.reason || ''))))
          : (String(outcome.reason || '').trim() || 'failed');
        insertPipelineEvent({
          db,
          event: {
            event_id: randomUUID(),
            record_id: recordId,
            step_id: step.id,
            kind: step.kind,
            passed: effectivePassed,
            reason,
            occurred_at: now,
          },
        });
        writeStaleness({
          db,
          recordId,
          stepId: filterStalenessStepId(step.id),
          depHash: filterDepHash({
            stepConfig: step.step,
            record: currentRecord,
            listDir,
          }),
          cacheTtl: '',
          cacheTtlSeconds: 0,
        });
        const action = effectivePassed
          ? ''
          : writeFilterFailure({
            db,
            record: recordState.record,
            stepId: step.id,
            reason,
            drop: step.dropGate,
          });
        if (effectivePassed && String(currentRecord.disqualified_gate || '') === step.id) {
          db.prepare(`
            UPDATE records
            SET disqualified_at = '', disqualified_gate = '', disqualify_reason = '', updated_at = ?
            WHERE _row_id = ?
          `).run(now, recordId);
        }
        if (action === 'dropped') byStep[step.id] = Number(byStep[step.id] || 0) + 1;
        if (action === 'review_flagged') summary.review_flagged += 1;
        progressState.done += 1;
        tickProgress(db, runId, { done: progressState.done, target: rows.length });
        emitActivity({ event: 'step_complete', phase: 'pipeline', step: step.id, kind: step.kind, dropped: action === 'dropped' ? 1 : 0, review_flagged: action === 'review_flagged' ? 1 : 0, skipped_passed: 0, rows: 1 });
        return {
          record: refreshRecord({ db, record: recordState.record }),
          dropped: action === 'dropped',
        };
    };

    // --concurrency bounds live tool processes, not only scheduler advancers:
    // batch flushes run concurrently, and each runs its own per-step pool, so
    // in-flight tool calls can exceed --concurrency without this bound.
    await withCommandProcessLimit(globalConcurrency, () => runDataflowCore({
      records: rows,
      steps,
      concurrency: globalConcurrency,
      initialResolvedByRecord: resolvedByRecord,
      initialSkippedByRecord: skippedByRecord,
      isApplicable: makeApplicable({ db, listDir, config, force }),
      isDependencyResolved: makeDependencyResolved({ listDir, steps }),
      isTimeReady: (state, step) => {
        const id = getRecordRowId(state.record);
        const recovery = recovering.get(id);
        return (!recovery || recovery.step_id === step.id) && !coolingSteps.has(JSON.stringify([id,step.id]))
          && timeReady(state, step);
      },
      loadStep: async (step, record, inFlight) => {
        if (factory) enterStation(db, getRecordRowId(record), step.id, clockIso(clock), digest);
        emitActivity({ event: 'step_start', phase: 'pipeline', step: step.id, kind: step.kind, rows: 1 });
        tickProgress(db, runId, { activeStep: step.id, stepIndex: step.index, stepTotal: steps.length, message: `${step.kind} · ${step.id}` });
        const unchanged = unchangedGenerateOutcome({ db, listDir, config, step, record, force: force || Boolean(repeat?.has(step.id)) });
        if (unchanged) return unchanged;
        return loaderFor(step, inFlight).load(record);
      },
      onStepOutcome: async (recordState, step, outcome) => {
        if (!factory) return persistOutcome(recordState, step, outcome);
        const recordId = getRecordRowId(recordState.record);
        const now = clockIso(clock);
        const reason = String(outcome.reason || '');
        const failedTool = outcome.errored ? classifyToolFailure(reason, now, step.kind === 'enrich' && Boolean(step.step.outputs?.site_verified)) : null;
        const mayRefuse = outcome.errored || (!step.dropGate && (!outcome.passed || outcome.executed === false));
        const denial = mayRefuse ? failedTool ? failedTool.refusal : refusalCode(reason) : undefined;
        if (denial && denial !== 'review_hold') {
          persistRefusal(db, recordId, step.id, denial, reason, now, runId);
          if (!isLaneRefusal(denial, reason)) {
            const transportAttempt = factoryTransport?.steps.has(step.id) &&
              (denial === 'monid_ack_pending' || denial === 'monid_lease_expired')
              ? 1 + (factoryTransport.rows?.get(recordId)?.attempt_count ?? 0) : undefined;
            const wake_at = transportAttempt ? transportWake(now,transportAttempt)
              : denial === 'lock_wait' ? new Date(Date.parse(now) + contactRetryMs).toISOString() : custodyWake(now);
            const deferred = transportAttempt ? `deferred:tool_error:provider_transport:retry:${transportAttempt}` : `deferred:${denial}`;
            insertPipelineEvent({ db, event: { event_id: randomUUID(), record_id: recordId, step_id: step.id,
              kind: step.kind, passed: false, reason: deferred, wake_at, occurred_at: now } });
            toolFailures.push({ step: step.id, record_id: recordId, category: denial, wake_at, retryable: true,
              site_unreachable: false, sample: failedTool?.sample ?? denial,
              ...(transportAttempt ? {transport_attempt:transportAttempt,originalPending:true} : {}) });
          }
          summary.errors.push({ step: step.id, record_id: recordId, error: reason, refusal: denial });
          return { record: refreshRecord({ db, record: recordState.record }), resolved: false, errored: true };
        }
        if (failedTool?.discoveryHold && factoryAdmission) {
          insertPipelineEvent({db,event:{event_id:randomUUID(),record_id:recordId,step_id:step.id,kind:step.kind,
            passed:false,reason:noMailboxEvent(recordState.record),occurred_at:now}});
          toolFailures.push({step:step.id,record_id:recordId,...failedTool});
          return {record:recordState.record,resolved:false,errored:true};
        }
        const persisted = await persistOutcome(recordState, step, outcome);
        if (failedTool) {
          if (failedTool.site_unreachable) {
            toolFailures.push({ step: step.id, record_id: recordId, ...failedTool });
            if (writeFilterFailure({ db, record: recordState.record, stepId: step.id,
              reason: 'site_unreachable', drop: true }) === 'dropped') {
              insertPipelineEvent({ db, event: { event_id: randomUUID(), record_id: recordId, step_id: step.id,
                kind: step.kind, passed: false, reason: 'site_unreachable', occurred_at: now } });
              leaveStation(db, recordId, step.id, now, 'rejected');
              return { ...persisted, dropped: true };
            }
          }
          const transportAttempt = factoryTransport?.steps.has(step.id)
            && (failedTool.category === 'provider_transport' || failedTool.originalPending && failedTool.rowTransport)
            ? 1 + (factoryTransport.rows?.get(recordId)?.attempt_count ?? 0) : undefined;
          const wake_at = transportAttempt ? transportWake(now,transportAttempt)
            : failedTool.originalPending ? custodyWake(now)
            : failedTool.wake_at ?? (factoryAdmission && !failedTool.site_unreachable ? toolErrorWake(now) : null);
          if (!failedTool.site_unreachable) toolFailures.push({ step: step.id, record_id: recordId, ...failedTool, wake_at,
            ...(transportAttempt ? {transport_attempt:transportAttempt} : {}) });
          if (wake_at) {
            const custody = failedTool.rowTransport && failedTool.originalPending ? 'provider_transport:' : '';
            const retryReason = transportAttempt ? `provider_transport:retry:${transportAttempt}` : `${custody}${failedTool.category}`;
            insertPipelineEvent({ db, event: { event_id: randomUUID(), record_id: recordId, step_id: step.id,
              kind: step.kind, passed: false, reason: `deferred:tool_error:${retryReason}`,
              wake_at, occurred_at: now } });
          }
        }
        if (recovering.get(recordId)?.step_id === step.id && outcome.passed && !outcome.errored
          && outcome.executed !== false && !reason.startsWith('skipped:')) recovering.delete(recordId);
        if (denial === 'review_hold' || outcome.parked ||
            ((step.kind === 'review' || step.kind === 'manual_task') && persisted.resolved === false && !persisted.errored)) {
          persistRefusal(db, recordId, step.id, 'review_hold', reason || 'awaiting_review', now, runId);
        }
        if (persisted.dropped || (persisted.resolved !== false && !persisted.errored && !persisted.pending)) {
          const stationOutcome = persisted.dropped ? 'rejected'
            : outcome.executed === false || isSkippedWhenOutcome(outcome) ? 'skipped'
              : outcome.passed ? 'passed' : 'rejected';
          leaveStation(db, recordId, step.id, clockIso(clock), stationOutcome);
          if (yieldSample && stationOutcome !== 'skipped' && !outcome.errored && countYieldDecision(reason)) {
            const tally = yieldSample.get(step.id) ?? { passed: 0, rejected: 0 };
            tally[stationOutcome] += 1;
            yieldSample.set(step.id, tally);
          }
        }
        return persisted;
      },
      onRecordIdle: factory ? (recordState, reasons) => {
        if (recordState.status.dropped) return;
        const recordId = getRecordRowId(recordState.record);
        if (recordState.pending.size || recordState.errored.size) return;
        if ((factoryAdmission || withdrawal) && hasUnapprovedPipelineReview({ db, recordId, reviewIds })) return;
        const waiting = reasons.find(({ reason }) => reason === 'skipped:not_time_ready' || reason === 'skipped:not_scheduled');
        const unresolved = reasons.some(({ reason }) => !['skipped:already_resolved', 'skipped:not_applicable'].includes(reason));
        if (waiting) enterStation(db, recordId, waiting.step.id, clockIso(clock), digest);
        if (steps.length && !unresolved && steps.every((step) => recordState.resolved.has(step.id)
          || reasons.some(({ step: other, reason }) => other.id === step.id && reason === 'skipped:not_applicable'))) {
          if (withdrawal) db.prepare(`
            UPDATE records SET disqualified_at='', disqualified_gate='', disqualify_reason=''
            WHERE _row_id=? AND factory_withdrawn_batch=? AND disqualified_gate='@withdrawn'
              AND COALESCE(review_flagged_at,'')=''
          `).run(recordId, withdrawal.batch);
          const inPlay = db.prepare(`
            SELECT 1 FROM records WHERE _row_id=? AND ${inPlayWhere()} AND sequence_status!='opted_out'
          `).get(recordId);
          if (inPlay && recordState.resolved.size) terminalArrival(db, listDir, recordId, factory, digest, clockIso(clock));
        }
      } : undefined,
      onStepNotAttempted: async (recordState, step, reason) => {
        const recordId = getRecordRowId(recordState.record);
        const deferred = step.kind === 'action' && reason === 'skipped:not_time_ready' && Boolean(db.prepare(`
          SELECT 1
          FROM pipeline_events
          WHERE record_id = ? AND step_id = ? AND passed = 0 AND reason GLOB 'deferred:*'
          LIMIT 1
        `).get(recordId, step.id));
        insertPipelineEvent({
          db,
          event: {
            event_id: randomUUID(),
            record_id: recordId,
            step_id: step.id,
            kind: step.kind,
            passed: false,
            reason,
            occurred_at: clockIso(clock),
          },
        });
        summary.not_attempted += 1;
        if (deferred) summary.deferred += 1;
        emitActivity({ event: 'row_skipped', phase: 'pipeline', step: step.id, kind: step.kind, row: recordId, reason });
      },
    }).finally(async () => {
      clearInterval(heartbeatTimer);
      await Promise.all(Array.from(loaders.values()).map((loader) => loader.flush()));
      await closeMcpClient();
    }));

    if (reachesContacts && !withdrawal) {
      // Reconcile only after all selected stages have had an opportunity to
      // change delivery facts. This preserves the existing park/re-entry model
      // without making an old unreachable snapshot a contact-writer veto.
      rows.forEach((selected) => {
        const recordId = getRecordRowId(selected);
        const current = db.prepare(`
          SELECT * FROM records
          WHERE _row_id = ?
            AND ${inPlayWhere()}
            AND sequence_status != 'opted_out'
        `).get(recordId);
        if (!current) return;
        reconcileSequenceReachability({ db, record: current });
      });
    }

    if (!withdrawal && !factoryAdmission) await runEventTurns({
      db,
      listDir,
      config,
      recordIds: rows.map((row) => getRecordRowId(row)),
    });

    summary.survivors = Number(db.prepare(`SELECT COUNT(*) AS n FROM records WHERE ${inPlayWhere()}`).get()?.n || 0);
    summary.awaiting_review = countAwaitingReviewRecords({ db, config });
    const funnel = {
      records_in: summary.records_in,
      by_step: summary.by_step,
      survivors: summary.survivors,
      awaiting_review: summary.awaiting_review,
      newly_parked: summary.newly_parked,
    };
    logPipelineEvent({ listDir, payload: funnel });
    emitActivity({ event: 'phase_complete', phase: 'pipeline', ...funnel, engine: 'dataflow' });
    if (summary.errored > 0) {
      console.warn(`Pipeline completed with ${summary.errored} evaluation/execution errors; errored records remain in play for retry.`);
    }
    // Terminal status rule (errored dominates awaiting review — see pipelineRunTerminalStatus):
    //   errored > 0              → error (needs attention; operator error surface still works)
    //   errored = 0, awaiting > 0 → incomplete (review gate; not a failure)
    //   both zero                → done
    const refusals = factory ? refusalSummary(db, runId) : [];
    const factoryExit = Boolean(factory && (refusals.length || rows.length === 0));
    endRun(db, runId, {
      status: factoryExit ? 'error' : pipelineRunTerminalStatus(summary),
      message: pipelineRunTerminalMessage(summary),
    });
    return factory ? {
      ...summary, refusals, factory_exit: factoryExit ? 1 : 0,
      ...(toolFailures.length ? { tool_failures: toolFailures } : {}),
      ...(yieldSample ? { yield_sample: Object.fromEntries(yieldSample) } : {}),
    } : summary;
  } catch (error) {
    // Process-level failure: mark the run terminal so it does not stick as running.
    if (runId) {
      endRun(db, runId, {
        status: 'error',
        error: String((error as any)?.message || error),
      });
    }
    throw error;
  } finally {
    db.close();
  }
};
