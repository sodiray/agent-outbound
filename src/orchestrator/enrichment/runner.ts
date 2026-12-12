import { randomUUID } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { z } from 'zod';
import { ensureRecordColumns, inPlayWhere, openListDb, storeRawContent, upsertContact, upsertRecord, nowTimestamp } from '../runtime/db.js';
import { readConfig } from '../lib/config.js';
import { getRecordRowId, nowIso, stableHash } from '../lib/record.js';
import { executeStepAction } from '../actions/execute-step/index.js';
import { readPromptFileIfAny } from '../actions/shared.js';
import { emitActivity } from '../runtime/activity.js';
import { recordCostEvent } from '../lib/costs.js';
import { getMcpClient } from '../runtime/mcp.js';
import { mapWithConcurrency } from '../lib/concurrency.js';
import { readToolCatalog } from '../lib/tool-catalog.js';
import { getTargetColumnsForStepConfig } from '../lib/step-columns.js';
import { resolveStageInputs } from '../lib/stage-inputs.js';
import { stageInputRecord } from '../lib/stage-inputs.js';
import { flattenPipelineSteps, stepStatusColumn } from '../lib/subpipelines.js';
import { isBudgetExceededError } from '../runtime/contract.js';
import { assertPhaseModelReferences } from '../lib/model-validation.js';
import {
  skippedWhenOutcome,
  shouldRunForRecord,
  stepConfigForWhen,
  whenPredicateForStep,
} from '../lib/step-when.js';
import { nullableBoolean, nullableNumber, nullableString } from '../actions/schema-helpers.js';
import { formatErrorMessage } from '../lib/error-format.js';
import {
  isNonRetryableProviderError,
  isSingleToolAttempt,
  providerCallTimedOut,
  providerRetryAfter,
} from '../lib/provider-retry.js';
import { toolSpecNeedsMcp, type ToolCatalog, type ToolSpec } from '../runtime/tools.js';
import { providerToolUsageFromError } from '../runtime/providers/usage.js';
import { decisionMakerProviderNeedsMcp } from '../runtime/providers/decision-makers/index.js';
import { executeDecisionMakersAction } from './actions/decision-makers.js';
import {
  executeEmailVerificationAction,
  isEmailVerificationNoOpinion,
} from './actions/email-verification.js';
import {
  executeToolCallAction,
  isRecordScopedProviderToolError,
  PROVIDER_RETURNED_NO_CONTENT_REASON,
} from './actions/tool-call.js';

export { PROVIDER_RETURNED_NO_CONTENT_REASON };
import { executeLinkedinCompanyResolutionAction } from './actions/linkedin-company-resolution.js';
import type { EmailVerificationProvider } from '../runtime/providers/email-verification/index.js';
import {
  buildEnrichEvidencePatch,
  EVIDENCE_RECORD_COLUMNS,
  latestRetrievalSnapshot,
  preservePriorNonBlankFields,
} from '../policy/evidence.js';
import { evaluateEnrichmentCeilingGate } from '../policy/cost-ledger.js';
import { loadVerticalTaxonomy } from '../policy/taxonomy.js';
import { POLICY_APPLY_EXECUTION_VERSION } from '../policy/apply-record.js';
import type { FitModelConfigInput } from '../policy/scoring.js';
import { resolvePipelineFitModel } from '../scoring/fit-model.js';
import type { TreatmentBandLadders } from '../policy/treatment.js';
import type {
  ActionConfidenceConfigInput,
  BuyerConfidenceConfigInput,
  CandidateTierConfigInput,
  EnrichmentBudgetConfigInput,
  EnrichmentRepairConfigInput,
  IdentityConfidenceConfigInput,
  MailConfidenceConfigInput,
  PhoneConfidenceConfigInput,
  PriorityConfigInput,
  ReachabilityConfigInput,
  ContactPolicyConfigInput,
  TreatmentStrategyConfigInput,
} from '../../schemas/config.js';

const zeroUsage = () => ({
  input_tokens: 0,
  output_tokens: 0,
  cache_creation_tokens: 0,
  cache_read_tokens: 0,
  usd_cost: 0,
  tool_calls: [] as unknown[],
  tool_costs: [] as unknown[],
});

export type EnrichmentBudgetSkipReason =
  | 'enrichment_ceiling'
  | 'enrichment_budget_not_configured'
  | 'enrichment_budget_tier_not_configured';

/** Structured skip from executeEnrichmentAction when a configured spend gate blocks it. */
export type EnrichmentBudgetSkipResult = {
  outputs: Record<string, unknown>;
  artifacts: Record<string, unknown>;
  usage: ReturnType<typeof zeroUsage>;
  model: string;
  provider: string;
  skipped: true;
  skip_reason: EnrichmentBudgetSkipReason;
  skip_detail: string;
};

export const isEnrichmentBudgetSkip = (result: unknown): result is EnrichmentBudgetSkipResult => (
  Boolean(
    result
    && typeof result === 'object'
    && (result as EnrichmentBudgetSkipResult).skipped === true
    && ['enrichment_ceiling', 'enrichment_budget_not_configured', 'enrichment_budget_tier_not_configured']
      .includes(String((result as EnrichmentBudgetSkipResult).skip_reason || '')),
  )
);

export const isEnrichmentCeilingSkip = (result: unknown): result is EnrichmentBudgetSkipResult => (
  isEnrichmentBudgetSkip(result) && result.skip_reason === 'enrichment_ceiling'
);

/** Evidence + status patch when an enrich/generate step is blocked by the spend ceiling. */
export const enrichmentCeilingSkipPatch = ({
  record,
  stepId,
  stepConfig,
  detail,
  statusColumn,
}: {
  record: Record<string, unknown>;
  stepId: string;
  stepConfig?: Record<string, unknown>;
  detail: string;
  statusColumn?: string;
}): Record<string, unknown> => {
  const evidencePatch = buildEnrichEvidencePatch({
    record,
    step_id: stepId,
    step_config: stepConfig,
    error: detail || 'enrichment_ceiling',
    failed: true,
  });
  const patch: Record<string, unknown> = {
    ...evidencePatch,
  };
  if (statusColumn) patch[statusColumn] = 'skipped';
  return patch;
};

const recordErroredProviderToolCost = ({
  db,
  listDir,
  recordId,
  stepId,
  error,
}: {
  db: any;
  listDir: string;
  recordId: string;
  stepId: string;
  error: unknown;
}) => {
  const usage = providerToolUsageFromError(error);
  if (!usage) return;
  recordCostEvent({
    db,
    listDir,
    recordId,
    stepId,
    provider: usage.provider,
    usage,
  });
};

export const parseExtra = (value) => {
  try {
    if (!value) return {};
    if (typeof value === 'object') return value;
    return JSON.parse(String(value));
  } catch {
    return {};
  }
};

const isBlank = (value) => {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (typeof value === 'number') return Number.isNaN(value);
  if (typeof value === 'object') return Array.isArray(value) ? value.length === 0 : Object.keys(value).length === 0;
  return false;
};

export const mergedRecordForEnrichment = ({ db, record }) => {
  const rowId = getRecordRowId(record);
  if (String(record?.duplicate_of || '').trim()) return record;
  const linked = db.prepare(`
    SELECT * FROM records
    WHERE duplicate_of = ?
    ORDER BY updated_at DESC
  `).all(rowId);
  if (!linked.length) return record;
  const merged = { ...record };
  for (const duplicate of linked) {
    for (const [key, value] of Object.entries(duplicate || {})) {
      if (key === '_row_id' || key === 'id' || key === 'duplicate_of' || key === 'duplicate_status') continue;
      if (isBlank(merged[key]) && !isBlank(value)) merged[key] = value;
    }
  }
  return merged;
};

export const writeStaleness = ({ db, recordId, stepId, depHash, inputHash = '', policyHash = '', cacheTtlSeconds, cacheTtl }) => {
  db.prepare(`
    INSERT INTO staleness (id, record_id, step_id, dep_hash, input_hash, policy_hash, cache_ttl, cache_ttl_seconds, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(record_id, step_id) DO UPDATE SET
      dep_hash = excluded.dep_hash,
      input_hash = excluded.input_hash,
      policy_hash = excluded.policy_hash,
      cache_ttl = excluded.cache_ttl,
      cache_ttl_seconds = excluded.cache_ttl_seconds,
      updated_at = excluded.updated_at
  `).run(randomUUID(), recordId, stepId, depHash, inputHash, policyHash, String(cacheTtl || ''), cacheTtlSeconds, nowTimestamp());
};

export const readStaleness = ({ db, recordId, stepId }) =>
  db.prepare('SELECT * FROM staleness WHERE record_id = ? AND step_id = ?').get(recordId, stepId);

const clearStaleness = ({ db, recordId, stepId }) => {
  db.prepare('DELETE FROM staleness WHERE record_id = ? AND step_id = ?').run(recordId, stepId);
};

const lastErrorBelongsToStep = ({ lastError, stepId }: { lastError: unknown; stepId: string }) => {
  const detail = String(lastError || '');
  return detail.startsWith(`execute-step failed (${stepId}):`)
    || detail.startsWith(`enrichment step failed (${stepId}):`);
};

const ownedLastError = ({ error, stepId }: { error: unknown; stepId: string }) => {
  const detail = String(error || 'failed');
  if (lastErrorBelongsToStep({ lastError: detail, stepId })) return detail;
  return `enrichment step failed (${stepId}): ${detail}`;
};

const clearedLastErrorPatch = ({ record, stepId }: { record: Record<string, unknown>; stepId: string }) => (
  lastErrorBelongsToStep({ lastError: record.last_error, stepId }) ? { last_error: '' } : {}
);

export const ttlToSeconds = (ttl) => {
  const raw = String(ttl || '').trim().toLowerCase();
  if (!raw) return 0;
  const match = raw.match(/^(\d+)([smhd])$/);
  if (!match) return 0;
  const amount = Number(match[1]);
  const unit = match[2];
  if (unit === 's') return amount;
  if (unit === 'm') return amount * 60;
  if (unit === 'h') return amount * 3600;
  return amount * 86400;
};

// Only fields that materially affect the enrichment OUTPUT participate in the
// staleness hash. Cosmetic edits (description, concurrency, step_budget, id,
// columns, when, cache TTL) must NOT invalidate already-computed enrichment. An
// explicit `cache_key` overrides everything, giving authors deterministic control
// over when a step is forced to recompute.
const MATERIAL_ENRICH_FIELDS = [
  'action',
  'provider',
  'field',
  'unit_cost_usd',
  'tool',
  'waterfall',
  'fallback_tools',
  'args',
  'args_map',
  'output_map',
  'outputs',
  'model',
  'reasoning',
  'prompt_file',
  'prompt_args',
  'depends_on',
  'on_error',
] as const;

/** Legacy score-axis staleness keys written before score stages had configured ids. */
export const SCORE_STALENESS_STEP_IDS = ['score:score', 'score:fit', 'score:trigger'] as const;

export const configuredScoreStalenessStepIds = (config: Record<string, unknown>): string[] => (
  [...new Set(flattenPipelineSteps(config)
    .filter((step) => String(step?.kind || '').trim().toLowerCase() === 'score')
    .map((step) => String(step?.id || '').trim())
    .filter(Boolean))]
);

/**
 * Clear score cache after material evidence mutation so the next dataflow /
 * re-score run recomputes fit. Failures do not mark stale (no new usable evidence).
 * Returns number of staleness rows deleted.
 */
export const markScoringStale = ({
  db,
  recordId,
  scoreStageIds = [],
}: {
  db: any;
  recordId: string;
  scoreStageIds?: string[];
}): number => {
  const id = String(recordId || '').trim();
  if (!db || !id) return 0;
  const configuredIds = [...new Set(scoreStageIds.map((stepId) => String(stepId || '').trim()).filter(Boolean))];
  const configuredClause = configuredIds.length > 0
    ? ` OR step_id IN (${configuredIds.map(() => '?').join(', ')})`
    : '';
  try {
    const result = db.prepare(`
      DELETE FROM staleness
      WHERE record_id = ?
        AND (
          step_id = 'score:score'
          OR step_id = 'score:fit'
          OR step_id = 'score:trigger'
          OR step_id LIKE 'score:%'
          ${configuredClause}
        )
    `).run(id, ...configuredIds);
    return Number(result?.changes || 0);
  } catch {
    return 0;
  }
};

/**
 * True when an enrich evidence patch wrote a durable retrieval snapshot (not
 * tool_failure). Used to decide whether to mark scoring stale + score_status.
 */
export const evidencePatchIsMaterialRetrieval = (patch: Record<string, unknown> | null | undefined): boolean => {
  if (!patch || typeof patch !== 'object') return false;
  const snap = latestRetrievalSnapshot(patch);
  if (!snap) return false;
  const kind = String(snap.kind || '').trim().toLowerCase();
  if (kind === 'tool_failure' || kind === 'error') return false;
  return kind === 'retrieval' || Boolean(snap.content_hash || snap.excerpt || snap.source_id);
};

/** Patch fragment for records when scoring must re-run after evidence mutation. */
export const scoringStaleRecordPatch = (): Record<string, unknown> => ({
  score_status: 'stale',
});

export const materialEnrichConfig = (stepConfig: any): Record<string, any> => {
  const cfg = stepConfig && typeof stepConfig === 'object' ? stepConfig : {};
  const cacheKey = String(cfg.cache_key || '').trim();
  if (cacheKey) return { cache_key: cacheKey };
  // Build deterministically (sorted keys) so serialization order can't shift the hash.
  const material: Record<string, any> = {};
  for (const field of [...MATERIAL_ENRICH_FIELDS].sort()) {
    if (Object.prototype.hasOwnProperty.call(cfg, field) && cfg[field] !== undefined) {
      material[field] = cfg[field];
    }
  }
  return material;
};

// The material staleness hash actually written/compared, plus the legacy
// whole-config hash so caches written before material-hashing remain valid
// (no one-time re-enrichment storm on upgrade).
export const enrichmentPolicyInputs = (config: Record<string, any> = {}) => {
  const score = config.score || {};
  const { fitModel } = resolvePipelineFitModel(config);
  return {
    policy_apply_execution_version: POLICY_APPLY_EXECUTION_VERSION,
    fitModel,
    treatmentBands: score.treatment_bands,
    treatmentStrategy: score.treatment,
    priority: score.priority,
    identityConfidence: score.identity_confidence,
    phoneConfidence: score.phone_confidence,
    buyerConfidence: score.buyer_confidence,
    mailConfidence: score.mail_confidence,
    actionConfidence: score.action_confidence,
    reachability: score.reachability,
    candidateTier: score.candidate_tier,
    enrichmentRepair: score.enrichment_repair,
    enrichmentBudget: score.enrichment_budget,
    contactPolicy: config.contact_policy,
  };
};

export const executionConfigForEnrichmentStep = ({
  stepConfig,
  config,
  listDir = '',
}: {
  stepConfig: Record<string, unknown>;
  config: Record<string, any>;
  listDir?: string;
}): Record<string, unknown> | undefined => (
  (() => {
    const isPolicyApply = String(stepConfig.action || '').trim().toLowerCase() === 'policy_apply';
    const promptFile = String(stepConfig.prompt_file || '').trim();
    if (!isPolicyApply && !promptFile) return undefined;
    return {
      ...(isPolicyApply
        ? { policy: enrichmentPolicyInputs(config), taxonomy: loadVerticalTaxonomy(listDir) }
        : {}),
      ...(promptFile ? { prompt_file: { path: promptFile, body: readPromptFileIfAny({ listDir, promptFile }) } } : {}),
    };
  })()
);

export const enrichDependencyHashes = ({
  stepConfig,
  depValues = {},
  executionConfig,
}: {
  stepConfig: any;
  depValues?: Record<string, any>;
  executionConfig?: Record<string, unknown>;
}) => {
  const inputHash = stableHash({ depValues, config: materialEnrichConfig(stepConfig) });
  const policyHash = executionConfig === undefined ? '' : stableHash(executionConfig);
  return {
    inputHash,
    policyHash,
    depHash: stableHash({ inputHash, policyHash }),
  };
};

const PAID_TOOL_INPUT_FINGERPRINT = 'paid-tool-inputs-v1';

const paidToolEffect = (stepConfig: Record<string, unknown>): boolean => {
  const specs = [stepConfig.tool, ...(Array.isArray(stepConfig.waterfall) ? stepConfig.waterfall : []), ...(Array.isArray(stepConfig.fallback_tools) ? stepConfig.fallback_tools : [])]
    .filter((value): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value));
  return specs.some((spec) => {
    const effect = spec.effect && typeof spec.effect === 'object' ? spec.effect as Record<string, unknown> : {};
    const effectClass = String(effect.class || '').trim().toLowerCase();
    return effectClass === 'data_enrichment'
      || effectClass === 'external_mutation'
      || effectClass === 'human_contact'
      || (effectClass === 'data_lookup' && Number(stepConfig.unit_cost_usd || 0) > 0);
  });
};

const paidToolInputHashes = ({ stepConfig, record }: { stepConfig: Record<string, unknown>; record: Record<string, unknown> }) => {
  const args = { ...(stepConfig.args && typeof stepConfig.args === 'object' ? stepConfig.args as Record<string, unknown> : {}) };
  const mapped = stepConfig.args_map && typeof stepConfig.args_map === 'object' ? stepConfig.args_map as Record<string, unknown> : {};
  const inputs = stageInputRecord({ step: { kind: 'enrich', ...stepConfig }, record });
  for (const [name, field] of Object.entries(mapped)) {
    const value = inputs[String(field || '').trim()];
    if (value !== undefined && value !== null && String(value).trim() !== '') args[name] = value;
  }
  const inputHash = stableHash({ version: PAID_TOOL_INPUT_FINGERPRINT, args });
  return { inputHash, policyHash: PAID_TOOL_INPUT_FINGERPRINT, depHash: inputHash };
};

const paidToolFresh = ({ cached, stepConfig, record, force }: { cached: any; stepConfig: Record<string, unknown>; record: Record<string, unknown>; force: boolean }) => {
  if (force || stepConfig.rerun === true || !cached) return false;
  if (String(cached.policy_hash || '') !== PAID_TOOL_INPUT_FINGERPRINT) return true;
  return String(cached.input_hash || cached.dep_hash || '') === paidToolInputHashes({ stepConfig, record }).inputHash;
};

export const enrichDepHash = (stepConfig: any, depValues: Record<string, any> = {}, executionConfig?: Record<string, unknown>) =>
  executionConfig === undefined
    ? stableHash({ depValues, config: materialEnrichConfig(stepConfig) })
    : enrichDependencyHashes({ stepConfig, depValues, executionConfig }).depHash;
const legacyEnrichDepHash = (stepConfig: any, depValues: Record<string, any> = {}) =>
  stableHash({ depValues, config: stepConfig || {} });

// A record is FRESH for an enrich step when: not forced, a staleness row exists,
// its hash matches the material (or legacy) hash, AND it is within TTL. A step
// with NO configured TTL (cache_ttl_seconds <= 0) caches FOREVER — so an
// unchanged step is never redundantly re-run. TTL is opt-in periodic refresh.
export const isEnrichFresh = ({ cached, stepConfig, depValues = {}, executionConfig, force = false }: { cached: any; stepConfig: any; depValues?: Record<string, any>; executionConfig?: Record<string, unknown>; force?: boolean }): boolean => {
  if (force || !cached) return false;
  const material = enrichDepHash(stepConfig, depValues, executionConfig);
  const legacy = legacyEnrichDepHash(stepConfig, depValues);
  const matched = String(cached.dep_hash || '') === material
    || (executionConfig === undefined && String(cached.dep_hash || '') === legacy);
  if (!matched) return false;
  const ttl = Number(cached.cache_ttl_seconds || 0);
  if (ttl <= 0) return true; // no TTL configured = cache forever
  const updatedAt = new Date(String(cached.updated_at || 0)).getTime();
  return (Date.parse(nowIso()) - updatedAt) / 1000 <= ttl;
};

export const enrichRerunReason = ({
  cached,
  stepConfig,
  depValues = {},
  executionConfig,
}: {
  cached: any;
  stepConfig: any;
  depValues?: Record<string, any>;
  executionConfig?: Record<string, unknown>;
}): string => {
  if (!cached || executionConfig === undefined) return '';
  const hashes = enrichDependencyHashes({ stepConfig, depValues, executionConfig });
  const previousInputHash = String(cached.input_hash || '');
  const previousPolicyHash = String(cached.policy_hash || '');
  if (
    (previousInputHash === hashes.inputHash && previousPolicyHash !== hashes.policyHash)
    || String(cached.dep_hash || '') === hashes.inputHash
  ) return 'rerun_policy_changed';
  return '';
};

export type StepMemoizationConfig = {
  ttl_days: number;
};

export const DEFAULT_STEP_MEMOIZATION_TTL_DAYS = 90;
export const STEP_MEMOIZATION_FINGERPRINT_VERSION = 'step-memoization-v2';
const MEMOIZATION_EXCLUDED_KINDS = new Set([
  'send_email',
  'send_sms',
  'linkedin_connect',
  'manual_task',
]);

export const memoizationConfigForStep = (stepConfig: Record<string, unknown>): StepMemoizationConfig | undefined => {
  if (
    stepConfig?.side_effecting === true
    || MEMOIZATION_EXCLUDED_KINDS.has(String(stepConfig?.kind || '').trim().toLowerCase())
  ) return undefined;
  const value = stepConfig?.memoize;
  if (value === false) return undefined;
  if (value === undefined) {
    const kind = String(stepConfig?.kind || '').trim().toLowerCase();
    const action = String(stepConfig?.action || '').trim().toLowerCase();
    // These paths have their own durable freshness semantics: policy inputs
    // are external to the step definition, provider failures are retry guards,
    // and the model stages retain their declared-output freshness contracts.
    if (kind !== 'enrich' || action === 'policy_apply' || action === 'email_verification') return undefined;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ttl_days: DEFAULT_STEP_MEMOIZATION_TTL_DAYS };
  }
  const ttlDays = Number((value as Record<string, unknown>).ttl_days);
  return {
    ttl_days: Number.isFinite(ttlDays) && ttlDays > 0
      ? ttlDays
      : DEFAULT_STEP_MEMOIZATION_TTL_DAYS,
  };
};

const memoizationTtlSeconds = (memoization: StepMemoizationConfig): number => (
  memoization.ttl_days * 86400
);

const memoizationCacheTtl = (memoization: StepMemoizationConfig): string => (
  `${memoization.ttl_days}d`
);

/**
 * The resolver is the single source of truth for inputs delivered to the
 * action. Hashing its output means array and map declarations have identical
 * memoization semantics, including map aliases, literals, and max_chars.
 */
export const memoizationInputValuesForRecord = ({
  stepConfig,
  record,
}: {
  stepConfig: Record<string, unknown>;
  record: Record<string, unknown>;
}) => resolveStageInputs({ step: stepConfig, record }).values;

const canonicalizeMemoizationValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalizeMemoizationValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, canonicalizeMemoizationValue(item)]),
  );
};

/**
 * Memoization is deliberately tied to the entire resolved definition, not a
 * hand-maintained material-field list. Step fields are author instructions and
 * provider contracts; adding one therefore invalidates an older result by
 * default instead of silently leaving it outside the key.
 */
export const memoizationHashesForResolvedInputs = ({
  inputs,
  stepDefinition,
}: {
  inputs: Record<string, unknown>;
  stepDefinition: Record<string, unknown>;
}) => {
  const inputHash = stableHash({
    version: STEP_MEMOIZATION_FINGERPRINT_VERSION,
    inputs,
    step: canonicalizeMemoizationValue(stepDefinition),
  });
  return {
    depHash: inputHash,
    inputHash,
    policyHash: STEP_MEMOIZATION_FINGERPRINT_VERSION,
  };
};

/**
 * The one exception to "the entire definition": enrich step keys that only
 * schedule its work. None of them can change what a successful call derives,
 * so editing one must not void a memoized result.
 *
 * - `concurrency`: only the per-batch worker count handed to
 *   `mapWithConcurrency` (executeEnrichmentStepOnRecords, and the repair pass).
 *   Each worker reads and writes only its own record.
 * - `depends_on` / `runs_after`: DAG ordering (dataflow `deps`, the repair
 *   pass's level order and missing-dependency skip). `depends_on` also decides
 *   whether the runner re-reads the row before executing, but the hash is taken
 *   from that same row, so a different snapshot surfaces as an input change.
 *
 * Excluded on two kinds of enrich step:
 * - `tool_call`, which never renders its step into a prompt: its call is
 *   `tool` / `waterfall` / `fallback_tools`, `args`, `args_map` over the
 *   declared `inputs`, then `output_map` / `outputs`.
 * - Generic model steps (see isModelEnrichStep). They render the step
 *   definition into the system prompt (`step_json`, actions/execute-step), so
 *   the keys are dropped from that prompt too (modelPromptStepConfig). The
 *   fingerprint leaves out exactly what the prompt leaves out.
 * Other dedicated enrich actions keep the whole definition: their handlers
 * receive the step config and were not traced end to end.
 * `batch_size` / `batch_window_ms` / `window_ms` are not here: they are rejected
 * as unknown keys on an enrich step, so they never reach this definition.
 */
const ENRICH_SCHEDULING_ONLY_KEYS = ['concurrency', 'depends_on', 'runs_after'] as const;

const enrichAction = (stepConfig: Record<string, unknown>) => String(stepConfig?.action || '').trim().toLowerCase();

/** True when the step runs through the generic model path and its prompt. */
export const isModelEnrichStep = (stepConfig: Record<string, unknown>) => dedicatedEnrichActionHandler(enrichAction(stepConfig)) === null;

const withoutSchedulingKeys = (stepConfig: Record<string, unknown>): Record<string, unknown> => {
  const definition = { ...stepConfig };
  for (const key of ENRICH_SCHEDULING_ONLY_KEYS) delete definition[key];
  return definition;
};

/**
 * The step config an enrich step's action receives. A model step's config is
 * rendered whole into its system prompt as `step_json`, so it goes without the
 * scheduling-only keys: they say nothing about the work. Any other action gets
 * its config unchanged.
 */
export const modelPromptStepConfig = (stepConfig: Record<string, unknown>): Record<string, unknown> => (
  isModelEnrichStep(stepConfig) ? withoutSchedulingKeys(stepConfig) : stepConfig
);

export const memoizationStepDefinition = (stepConfig: Record<string, unknown>): Record<string, unknown> => (
  enrichAction(stepConfig) === 'tool_call' || isModelEnrichStep(stepConfig)
    ? withoutSchedulingKeys(stepConfig)
    : stepConfig
);

/**
 * Definitions a result memoized before the scheduling-key exclusion may have
 * been written under: the whole current definition minus each subset of the
 * scheduling-only keys it sets (the empty subset is the whole definition; the
 * full subset is what is written today, so it is left out). Before the
 * exclusion, adding one of these keys voided results written without it, so a
 * row written before `concurrency:` was added to a step that already had
 * `depends_on` hashes the definition minus `concurrency` alone. Each candidate
 * differs from the current definition only in scheduling-only keys. A changed
 * value (concurrency 3 -> 5) is not recoverable: the old value is not known.
 */
const legacyMemoizationStepDefinitions = (stepConfig: Record<string, unknown>): Record<string, unknown>[] => {
  if (memoizationStepDefinition(stepConfig) === stepConfig) return [];
  const present = ENRICH_SCHEDULING_ONLY_KEYS.filter((key) => stepConfig[key] !== undefined);
  const definitions: Record<string, unknown>[] = [];
  for (let mask = 0; mask < (1 << present.length) - 1; mask += 1) {
    const definition = { ...stepConfig };
    present.forEach((key, index) => { if (mask & (1 << index)) delete definition[key]; });
    definitions.push(definition);
  }
  return definitions;
};

/**
 * `current` is written on execution. `legacy` are fingerprints of the
 * definitions a pre-exclusion result may have been written under (see
 * legacyMemoizationStepDefinitions). They are accepted on read only, so the
 * exclusion does not itself void results memoized under an earlier config
 * that differed only in scheduling-only keys.
 */
const memoizationHashCandidates = ({
  stepConfig,
  record,
  executionConfig,
}: {
  stepConfig: Record<string, unknown>;
  record: Record<string, unknown>;
  executionConfig?: Record<string, unknown>;
}) => {
  const inputs = memoizationInputValuesForRecord({ stepConfig, record });
  const execution_config = executionConfig || {};
  const hashFor = (step: Record<string, unknown>) => memoizationHashesForResolvedInputs({
    inputs,
    stepDefinition: { step, execution_config },
  });
  return {
    current: hashFor(memoizationStepDefinition(stepConfig)),
    legacy: legacyMemoizationStepDefinitions(stepConfig).map(hashFor),
  };
};

const memoizationHashes = (args: {
  stepConfig: Record<string, unknown>;
  record: Record<string, unknown>;
  executionConfig?: Record<string, unknown>;
}) => memoizationHashCandidates(args).current;

export const isMemoizationFresh = ({
  cached,
  hashes,
  stepConfig,
  record,
  executionConfig,
  force = false,
}: {
  cached: any;
  hashes?: { depHash: string; policyHash: string };
  stepConfig?: Record<string, unknown>;
  record?: Record<string, unknown>;
  executionConfig?: Record<string, unknown>;
  force?: boolean;
}) => {
  if (force || !cached) return false;
  // Explicit hashes are the caller's whole contract. Otherwise accept the
  // current fingerprint or a pre-exclusion one; see memoizationHashCandidates.
  const accepted = hashes
    ? [hashes]
    : stepConfig && record
    ? (({ current, legacy }) => [current, ...legacy])(memoizationHashCandidates({ stepConfig, record, executionConfig }))
    : [];
  const depHash = String(cached.dep_hash || '');
  const policyHash = String(cached.policy_hash || '');
  if (!accepted.some((candidate) => depHash === candidate.depHash && policyHash === candidate.policyHash)) return false;
  const ttl = Number(cached.cache_ttl_seconds || 0);
  if (ttl <= 0) return true;
  const updatedAt = new Date(String(cached.updated_at || 0)).getTime();
  return (Date.parse(nowIso()) - updatedAt) / 1000 <= ttl;
};

const memoizationHasSettledOutcome = ({
  record,
  statusColumn,
}: {
  record: Record<string, unknown>;
  statusColumn: string;
}) => String(record[statusColumn] || '').trim().toLowerCase() === 'ok';

export const memoizationCacheDetails = ({
  memoization,
  stepConfig,
  record,
  executionConfig,
}: {
  memoization: StepMemoizationConfig;
  stepConfig: Record<string, unknown>;
  record: Record<string, unknown>;
  executionConfig?: Record<string, unknown>;
}) => ({
  ...memoizationHashes({ stepConfig, record, executionConfig }),
  cacheTtlSeconds: memoizationTtlSeconds(memoization),
  cacheTtl: memoizationCacheTtl(memoization),
});

export const memoizationCacheDetailsForResolvedInputs = ({
  memoization,
  inputs,
  stepDefinition,
}: {
  memoization: StepMemoizationConfig;
  inputs: Record<string, unknown>;
  stepDefinition: Record<string, unknown>;
}) => ({
  ...memoizationHashesForResolvedInputs({ inputs, stepDefinition }),
  cacheTtlSeconds: memoizationTtlSeconds(memoization),
  cacheTtl: memoizationCacheTtl(memoization),
});

const normalizeOutputType = (raw: any): 'string' | 'number' | 'integer' | 'boolean' => {
  const type = String(raw || 'string').trim().toLowerCase();
  if (type === 'number' || type === 'integer' || type === 'boolean') return type;
  return 'string';
};

type OutputDef = {
  type: 'string' | 'number' | 'integer' | 'boolean';
  description: string;
  enum?: string[];
};

export const getDeclaredOutputs = (stepConfig: any): Record<string, OutputDef> => {
  const declared = (stepConfig?.outputs && typeof stepConfig.outputs === 'object')
    ? stepConfig.outputs
    : {};
  const outputs: Record<string, OutputDef> = {};
  for (const [key, value] of Object.entries(declared)) {
    if (!key) continue;
    const def: any = value || {};
    outputs[String(key)] = {
      type: normalizeOutputType(def.type),
      description: String(def.description || key),
      ...(Array.isArray(def.enum) && def.enum.length ? { enum: def.enum.map((v) => String(v)) } : {}),
    };
  }
  return outputs;
};

export const getLegacyColumns = (stepConfig: any): Record<string, string> => {
  return (stepConfig?.columns && typeof stepConfig.columns === 'object')
    ? stepConfig.columns
    : {};
};

export const getOutputFields = (stepConfig: any): Record<string, string> => (
  stepConfig?.output_fields && typeof stepConfig.output_fields === 'object' && !Array.isArray(stepConfig.output_fields)
    ? stepConfig.output_fields as Record<string, string>
    : {}
);

export const outputTargetFor = ({
  name,
  legacyColumns,
  outputFields,
}: {
  name: string;
  legacyColumns: Record<string, string>;
  outputFields: Record<string, string>;
}): string => (
  String(legacyColumns[name] || outputFields[name] || '').trim() || name
);

const canonicalDeclaredOutputs = ({
  stepConfig,
  outputs,
}: {
  stepConfig: Record<string, unknown>;
  outputs: Record<string, unknown>;
}): Record<string, unknown> => {
  const declaredOutputs = getDeclaredOutputs(stepConfig);
  const legacyColumns = getLegacyColumns(stepConfig);
  const outputFields = getOutputFields(stepConfig);
  const canonical = { ...outputs };
  for (const name of Object.keys(declaredOutputs)) {
    if (Object.hasOwn(canonical, name)) continue;
    const target = outputTargetFor({ name, legacyColumns, outputFields });
    if (!Object.hasOwn(outputs, target)) continue;
    canonical[name] = outputs[target];
  }
  return canonical;
};

const nullableEnum = (values: [string, ...string[]]) => z.preprocess((value) => {
  if (value === null || value === undefined || value === '') return null;
  return value;
}, z.enum(values).nullable()).default(null);

export const buildOutputZodSchema = (outputs: Record<string, OutputDef>, legacyColumns: Record<string, string>) => {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [key, def] of Object.entries(outputs)) {
    if (def.enum?.length) {
      const enumValues = def.enum.map((v) => String(v));
      if (enumValues.length >= 1) {
        shape[key] = nullableEnum(enumValues as [string, ...string[]]).describe(def.description);
      }
      continue;
    }

    if (def.type === 'boolean') {
      shape[key] = nullableBoolean(false).describe(def.description);
    } else if (def.type === 'integer') {
      shape[key] = nullableNumber(null, z.number().int().nullable()).describe(def.description);
    } else if (def.type === 'number') {
      shape[key] = nullableNumber(null, z.number().nullable()).describe(def.description);
    } else {
      shape[key] = nullableString().describe(def.description);
    }
  }

  if (Object.keys(shape).length > 0) {
    return z.object(shape);
  }

  // Deprecated compatibility path for legacy config.columns without config.outputs.
  const legacyShape: Record<string, z.ZodTypeAny> = {};
  for (const key of Object.keys(legacyColumns)) {
    legacyShape[key] = z.any();
  }
  return z.object(legacyShape).passthrough();
};

const coerceForSqlite = (value: any, type: OutputDef['type']): string | number | null => {
  if (value === null || value === undefined) return type === 'string' ? '' : type === 'boolean' ? 0 : null;
  if (type === 'boolean') return value ? 1 : 0;
  if (type === 'integer') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.round(parsed) : 0;
  }
  if (type === 'number') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (Array.isArray(value)) return value.map((v) => String(v)).join(', ');
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
};

export const outputOutcomeFor = ({ outputs, expectedOutputs }: { outputs: any; expectedOutputs: Record<string, any> }) => {
  const expectedNames = Object.keys(expectedOutputs || {});
  if (expectedNames.length === 0) return 'ok';
  const hasAnyValue = expectedNames.some((name) => !isBlank(outputs?.[name]));
  return hasAnyValue ? 'ok' : 'empty';
};

const enrichOutputOutcomeFor = ({
  outputs,
  expectedOutputs,
  stepConfig,
}: {
  outputs: Record<string, unknown>;
  expectedOutputs: Record<string, unknown>;
  stepConfig: Record<string, unknown>;
}) => {
  if (outputOutcomeFor({ outputs, expectedOutputs }) === 'ok') return 'ok';
  const legacyColumns = getLegacyColumns(stepConfig);
  const outputFields = getOutputFields(stepConfig);
  const hasExplicitDeclaredOutput = Object.keys(expectedOutputs).some((name) => (
    Object.hasOwn(outputs, name)
    || Object.hasOwn(outputs, outputTargetFor({ name, legacyColumns, outputFields }))
  ));
  return hasExplicitDeclaredOutput ? 'ok' : 'empty';
};

const declaredOutputsHaveAnyValue = ({ record, expectedOutputs }: { record: Record<string, unknown>; expectedOutputs: Record<string, unknown> }) => {
  const expectedNames = Object.keys(expectedOutputs || {});
  if (expectedNames.length === 0) return true;
  return expectedNames.some((name) => !isBlank(record?.[name]));
};

export const emptyOutputsFor = (outputZod: z.ZodTypeAny) => outputZod.parse({});

export const enrichStepUsesEmptyOnError = (stepConfig: unknown) => {
  const config = stepConfig && typeof stepConfig === 'object' ? stepConfig as Record<string, unknown> : {};
  return String(config.on_error || 'fail').trim().toLowerCase() === 'empty';
};

/**
 * Durable outcome that should not re-burn a provider call on the same inputs:
 * successful declared outputs, OR a recorded step failure (including permanent
 * non-retryable client errors that wrote staleness with status=failed).
 */
export const enrichStepHasDurableOutcome = ({
  record,
  expectedOutputs,
  statusColumn,
}: {
  record: Record<string, unknown>;
  expectedOutputs: Record<string, unknown>;
  statusColumn: string;
}): boolean => {
  if (declaredOutputsHaveAnyValue({ record, expectedOutputs })) return true;
  return String(record?.[statusColumn] || '').trim().toLowerCase() === 'failed';
};

/**
 * dep_hash value that `isEnrichFresh` will accept for this execution config.
 * When executionConfig is absent, isEnrichFresh compares against the material
 * input hash (same as inputHash), not the nested {inputHash,policyHash} depHash.
 */
const freshnessDepHash = ({
  dependencyHashes,
  executionConfig,
}: {
  dependencyHashes: { depHash: string; inputHash: string; policyHash: string };
  executionConfig?: Record<string, unknown>;
}) => (
  executionConfig === undefined
    ? dependencyHashes.inputHash
    : dependencyHashes.depHash
);

const persistEnrichmentProviderFailure = ({
  db,
  recordId,
  stepId,
  statusColumn,
  stepConfig,
  currentRow,
  detail,
  dependencyHashes,
  executionConfig,
  permanent,
}: {
  db: any;
  recordId: string;
  stepId: string;
  statusColumn: string;
  stepConfig: Record<string, unknown>;
  currentRow: Record<string, unknown>;
  detail: string;
  dependencyHashes: { depHash: string; inputHash: string; policyHash: string };
  executionConfig?: Record<string, unknown>;
  permanent: boolean;
}) => {
  const evidencePatch = buildEnrichEvidencePatch({
    record: currentRow,
    step_id: stepId,
    step_config: stepConfig,
    error: detail,
    failed: true,
  });
  upsertRecord({
    db,
    row: {
      ...currentRow,
      ...evidencePatch,
      [statusColumn]: 'failed',
      retry_count: Number(currentRow.retry_count || 0) + 1,
      last_error: ownedLastError({ error: detail, stepId }),
    },
  });
  // Permanent (non-retryable) failures keep staleness so subsequent runs skip
  // the same bad request. Retryable failures clear it so later runs can try again.
  if (permanent) {
    writeStaleness({
      db,
      recordId,
      stepId,
      depHash: freshnessDepHash({ dependencyHashes, executionConfig }),
      inputHash: dependencyHashes.inputHash,
      policyHash: dependencyHashes.policyHash,
      cacheTtlSeconds: ttlToSeconds(stepConfig?.cache),
      cacheTtl: String(stepConfig?.cache || ''),
    });
  } else {
    clearStaleness({ db, recordId, stepId });
  }
};

export const enrichmentActionNeedsMcp = (stepConfig: unknown) => {
  const config = stepConfig && typeof stepConfig === 'object' ? stepConfig as Record<string, unknown> : {};
  if (String(config.action || '').trim().toLowerCase() !== 'decision_makers') return false;
  return decisionMakerProviderNeedsMcp({ provider: String(config.provider || '') });
};

export const enrichmentStepConfig = stepConfigForWhen;

export const enrichmentStepNeedsMcp = (step: unknown, options: { listDir?: string } = {}) => {
  const stepConfig = enrichmentStepConfig(step);
  return enrichmentActionNeedsMcp(stepConfig) || toolSpecNeedsMcp(stepConfig.tool as ToolSpec | undefined, options);
};

export { shouldRunForRecord, whenPredicateForStep } from '../lib/step-when.js';

const applyOutputs = ({ step, outputs }) => {
  const patch: Record<string, any> = {};
  const stepConfig = enrichmentStepConfig(step);
  const declaredOutputs = getDeclaredOutputs(stepConfig);
  const legacyColumns = getLegacyColumns(stepConfig);
  const outputFields = getOutputFields(stepConfig);
  const action = String(stepConfig.action || '').trim().toLowerCase();

  if (action === 'policy_apply') {
    return Object.fromEntries(
      Object.entries(outputs || {}).filter(([, value]) => (
        value === null
        || typeof value === 'string'
        || typeof value === 'number'
        || typeof value === 'boolean'
      )),
    );
  }

  for (const [name, def] of Object.entries(declaredOutputs)) {
    const target = outputTargetFor({ name, legacyColumns, outputFields });
    const legacyTarget = String(legacyColumns[name] || '').trim();
    const value = Object.hasOwn(outputs || {}, name)
      ? outputs[name]
      : outputs?.[target];
    if (value === undefined) continue;
    patch[target] = coerceForSqlite(value, legacyTarget ? 'string' : def.type);
  }

  // Deprecated compatibility path: map output key -> distinct column name.
  for (const [outputField, targetColumn] of Object.entries(legacyColumns)) {
    const target = String(targetColumn || '').trim();
    if (!target) continue;
    if (!(outputField in (outputs || {}))) continue;
    patch[target] = coerceForSqlite(outputs?.[outputField], 'string');
  }

  return patch;
};

export const declaredOutputWritesFor = ({
  stepConfig,
  outputs,
  persistedPatch,
}: {
  stepConfig: Record<string, unknown>;
  outputs: Record<string, unknown>;
  persistedPatch?: Record<string, unknown>;
}): Record<string, { provided: boolean; value: unknown }> => {
  const declaredOutputs = getDeclaredOutputs(stepConfig);
  const legacyColumns = getLegacyColumns(stepConfig);
  const outputFields = getOutputFields(stepConfig);
  return Object.fromEntries(Object.entries(declaredOutputs).map(([name, definition]) => {
    const target = outputTargetFor({ name, legacyColumns, outputFields });
    const legacyTarget = String(legacyColumns[name] || '').trim();
    const outputWasProvided = Object.hasOwn(outputs, name) || Object.hasOwn(outputs, target);
    const provided = persistedPatch
      ? outputWasProvided && Object.hasOwn(persistedPatch, target)
      : outputWasProvided;
    return [target, {
      provided,
      value: provided
        ? (persistedPatch ? persistedPatch[target] : coerceForSqlite(outputs[name], legacyTarget ? 'string' : definition.type))
        : undefined,
    }];
  }));
};

/**
 * Null out declared output columns so they are absent under presence checks.
 *
 * SQLite `ensureRecordColumns` adds INTEGER/REAL columns as `DEFAULT 0`, which
 * otherwise makes unwritten booleans look like confident false. Used only when
 * a provider returned no usable content — we must not leave schema defaults
 * masquerading as evidence of absence.
 */
export const absentDeclaredOutputsPatch = (stepConfig: Record<string, unknown>): Record<string, null> => {
  const declaredOutputs = getDeclaredOutputs(stepConfig);
  const legacyColumns = getLegacyColumns(stepConfig);
  const outputFields = getOutputFields(stepConfig);
  const patch: Record<string, null> = {};
  for (const name of Object.keys(declaredOutputs)) {
    patch[outputTargetFor({ name, legacyColumns, outputFields })] = null;
  }
  for (const target of Object.values(legacyColumns)) {
    const column = String(target || '').trim();
    if (column) patch[column] = null;
  }
  return patch;
};

/** Ensure evidence JSON columns + score_status exist on the list records table. */
const ensureEvidenceColumns = (db: any) => {
  ensureRecordColumns({
    db,
    columns: [
      ...EVIDENCE_RECORD_COLUMNS,
      // Set to 'stale' after material retrieval so next scoring pass re-runs.
      { name: 'score_status', type: 'TEXT' },
    ],
  });
};

/**
 * Apply tool/enrich outputs and attach immutable retrieval snapshot + observations
 * (or tool_failure). Successful declared empty values are writes; failure paths
 * preserve prior non-blank values.
 */
const applyOutputsWithEvidence = ({
  db,
  step,
  stepConfig,
  stepId,
  outputs,
  record,
  provider,
  usage,
  error,
  failed,
}: {
  db: any;
  step: any;
  stepConfig: Record<string, unknown>;
  stepId: string;
  outputs: Record<string, unknown>;
  record: Record<string, unknown>;
  provider?: string;
  usage?: Record<string, unknown> | null;
  error?: string | null;
  failed?: boolean;
}) => {
  const rawPatch = failed
    ? {}
    : applyOutputs({
        step: { ...step, config: stepConfig },
        outputs,
      });
  const action = String(stepConfig.action || '').trim().toLowerCase();
  const preservedPatch = preservePriorNonBlankFields({
    record,
    patch: rawPatch,
    allowBlankKeys: failed ? [] : Object.keys(rawPatch),
  });
  const patch: Record<string, unknown> = action === 'policy_apply' && Object.hasOwn(rawPatch, 'fit_score')
    ? { ...preservedPatch, fit_score: rawPatch.fit_score }
    : preservedPatch;
  const evidencePatch = buildEnrichEvidencePatch({
    record,
    step_id: stepId,
    step_config: stepConfig,
    outputs: failed ? {} : outputs,
    provider,
    usage,
    error,
    failed: Boolean(failed),
    storeRawContent: (content) => {
      storeRawContent({ db, content });
    },
  });
  return { ...patch, ...evidencePatch };
};

/**
 * Create a primary contact from record-level fields, for pipelines that have no
 * `decision_makers` step.
 *
 * It must never overwrite the email of a contact that already exists. Those rows
 * come from `decision_makers`, where every address is checked against the raw
 * provider payload before it is stored. The values reaching this function do not
 * carry that guarantee: they are whatever a general enrichment step put on the
 * record.
 *
 * Skipping that check bound a company inbox to a real named person. `site_profile`
 * returned a shared inbox — which genuinely appears on that site, in its
 * accessibility notice, so the model answered its prompt correctly.
 * `upsertRecord` refused the value, as designed. But this function read it from
 * the in-memory row, and `upsertContact` matches on name+title only, so it landed
 * on the provider-sourced contact row and replaced his address. The projection
 * then republished it to `records.contact_email`,
 * laundering it past the very lock that had rejected it — and the account was one
 * approval away from emailing a real person at an address that was never his.
 *
 * Nobody fabricated anything. A site-wide inbox was bound to a named human.
 */
const upsertPrimaryContactIfPresent = ({ db, record }: { db: any; record: any }) => {
  const contactEmail = String(record?.contact_email || record?.email_primary || '').trim().toLowerCase();
  if (!contactEmail) return;
  const recordId = getRecordRowId(record);
  const existing = db.prepare('SELECT COUNT(*) AS n FROM contacts WHERE row_id = ?').get(recordId);
  if (Number(existing?.n || 0) > 0) return;
  upsertContact({
    db,
    contact: {
      record_id: recordId,
      full_name: String(record?.contact_name || record?.contact_name_primary || ''),
      title: String(record?.contact_title || record?.contact_title_primary || ''),
      email: contactEmail,
      phone: String(record?.phone || ''),
      role: 'primary',
      is_primary: true,
    },
  });
};

export const dependencyValueForRecord = ({ dep, record, extra }) => {
  const key = String(dep || '').trim();
  if (!key) return undefined;
  if (key.includes('.')) {
    const parts = key.split('.');
    const outputField = String(parts.slice(1).join('.') || '').trim();
    if (!outputField) return undefined;
    if (outputField in (record || {})) return (record as any)[outputField];
    return (extra as any)?.[outputField];
  }
  if (key in (record || {})) return (record as any)[key];
  return (extra as any)?.[key];
};

export const dependencyFieldsForStep = (stepConfig: Record<string, unknown>) => {
  const dependsOn = Array.isArray(stepConfig.depends_on) ? stepConfig.depends_on : [];
  const inputs = Array.isArray(stepConfig.inputs) ? stepConfig.inputs : [];
  return [...new Set([...dependsOn, ...inputs].map((value) => String(value).trim()).filter(Boolean))];
};

export const dependencyValuesForRecord = ({ stepConfig, record }: {
  stepConfig: Record<string, unknown>;
  record: Record<string, unknown>;
}) => {
  const extra = parseExtra(record.extra_json);
  const depValues: Record<string, unknown> = {};
  for (const dep of dependencyFieldsForStep(stepConfig)) {
    depValues[dep] = dependencyValueForRecord({ dep, record, extra });
  }
  return {
    ...depValues,
    ...resolveStageInputs({ step: stepConfig, record }).values,
  };
};

const resolveStepId = (step: any, index: number) => {
  const id = String(step?.id || step?.config?.id || '').trim();
  if (id) return id;
  return `enrich_step_${index + 1}`;
};

// Non-writing count of what a pipeline enrich step WOULD do on the given rows:
// how many would actually re-run vs be skipped (fresh cache or `when` mismatch).
// Mirrors the per-record staleness logic in executeEnrichmentStepOnRecords so the
// dry-run impact preview is accurate.
export const countEnrichWorkForStep = ({ db, listDir = '', config = {}, step, stepId = '', rows = [], force = false, forceWhen = false }: { db: any; listDir?: string; config?: Record<string, any>; step: any; stepId?: string; rows?: any[]; force?: boolean; forceWhen?: boolean }) => {
  const id = String(stepId || step?.id || '').trim() || 'enrich';
  const stepConfig = enrichmentStepConfig(step);
  const executionConfig = executionConfigForEnrichmentStep({ stepConfig, config, listDir });
  const memoization = memoizationConfigForStep(stepConfig);
  const paidTool = paidToolEffect(stepConfig);
  const statusColumn = stepStatusColumn(id);
  const whenPredicate = forceWhen ? undefined : whenPredicateForStep({ step, stepConfig });
  const result = { would_enrich: 0, skip_fresh: 0, skip_when: 0 };
  for (const record of rows || []) {
    const whenOutcome = shouldRunForRecord({ record, predicate: whenPredicate, listDir });
    if (!whenOutcome.passed) { result.skip_when += 1; continue; }
    const cached = readStaleness({ db, recordId: getRecordRowId(record), stepId: id });
    const fresh = paidTool
      ? paidToolFresh({ cached, stepConfig, record, force })
      : memoization
      ? isMemoizationFresh({ cached, stepConfig, record, executionConfig, force })
        && memoizationHasSettledOutcome({ record, statusColumn })
      : isEnrichFresh({
        cached,
        stepConfig,
        depValues: dependencyValuesForRecord({ stepConfig, record }),
        executionConfig,
        force,
      }) && enrichStepHasDurableOutcome({
        record,
        expectedOutputs: Object.keys(getDeclaredOutputs(stepConfig)).length > 0
          ? getDeclaredOutputs(stepConfig)
          : getLegacyColumns(stepConfig),
        statusColumn,
      });
    if (fresh) { result.skip_fresh += 1; continue; }
    result.would_enrich += 1;
  }
  return result;
};

export type EnrichmentActionArgs = {
  db?: Parameters<typeof upsertContact>[0]['db'];
  mcp: Client | null;
  listDir: string;
  stepId: string;
  description: string;
  stepConfig: Record<string, unknown>;
  record: Record<string, unknown>;
  aiConfig: Record<string, unknown>;
  context: Record<string, unknown>;
  fitModel?: FitModelConfigInput;
  treatmentBands?: TreatmentBandLadders;
  treatmentStrategy?: TreatmentStrategyConfigInput;
  priority?: PriorityConfigInput;
  identityConfidence?: IdentityConfidenceConfigInput;
  phoneConfidence?: PhoneConfidenceConfigInput;
  buyerConfidence?: BuyerConfidenceConfigInput;
  mailConfidence?: MailConfidenceConfigInput;
  actionConfidence?: ActionConfidenceConfigInput;
  reachability?: ReachabilityConfigInput;
  candidateTier?: CandidateTierConfigInput;
  enrichmentRepair?: EnrichmentRepairConfigInput;
  enrichmentBudget?: EnrichmentBudgetConfigInput;
  contactPolicy?: ContactPolicyConfigInput;
  outputSchema: z.ZodTypeAny;
  toolCatalog?: ToolCatalog;
  emailVerificationProvider?: EmailVerificationProvider;
};

type DedicatedEnrichActionArgs = EnrichmentActionArgs & { action: string; fixtureMode: boolean };

/**
 * Enrich actions with their own handler, keyed by `action`. executeEnrichmentAction
 * dispatches through this table, and isModelEnrichStep classifies from it, so a
 * dedicated action added here is both dispatched and excluded from the generic
 * model path (its prompt and memo fingerprint rules) — they cannot drift apart.
 * Every other action falls through to the generic model path (executeStepAction).
 */
const ENRICH_ACTION_HANDLERS = {
  decision_makers: async ({ action, fixtureMode, db, mcp, listDir, stepId, stepConfig, record, aiConfig, contactPolicy }: DedicatedEnrichActionArgs) => {
    if (fixtureMode) {
      const outputs: Record<string, unknown> = {
        decision_makers_json: record.decision_makers_json
          || '',
        decision_maker_exists: false,
        contact_name: record.contact_name || '',
        contact_email: record.contact_email || record.email_primary || '',
      };
      return {
        outputs,
        artifacts: { fixture: true, action },
        usage: {
          input_tokens: 0, output_tokens: 0, cache_creation_tokens: 0, cache_read_tokens: 0,
          usd_cost: 0, tool_calls: [], tool_costs: [],
        },
        model: 'fixture',
        provider: 'fixture',
      };
    }
    return executeDecisionMakersAction({
      db,
      mcp,
      listDir,
      stepId,
      stepConfig,
      record,
      contactPolicy,
      aiConfig,
    });
  },
  email_verification: async ({ db, stepId, stepConfig, record, contactPolicy, emailVerificationProvider }: DedicatedEnrichActionArgs) => {
    return executeEmailVerificationAction({
      db,
      stepId,
      stepConfig,
      record,
      contactPolicy,
      emailVerificationProvider,
    });
  },
  tool_call: async ({ mcp, listDir, stepId, stepConfig, record, toolCatalog }: DedicatedEnrichActionArgs) => {
    return executeToolCallAction({
      mcp,
      listDir,
      stepId,
      stepConfig,
      record,
      toolCatalog,
    });
  },
  linkedin_company_resolution: async ({ action, fixtureMode, db, listDir, stepConfig, record, aiConfig, context }: DedicatedEnrichActionArgs) => {
    if (fixtureMode) {
      const outputs: Record<string, unknown> = {
        company_resolution: record.company_resolution || 'resolved',
        linkedin_company_url: record.linkedin_company_url || 'https://www.linkedin.com/company/fixture',
      };
      return {
        outputs,
        artifacts: { fixture: true, action },
        usage: {
          input_tokens: 0, output_tokens: 0, cache_creation_tokens: 0, cache_read_tokens: 0,
          usd_cost: 0, tool_calls: [], tool_costs: [],
        },
        model: 'fixture',
        provider: 'fixture',
      };
    }
    return executeLinkedinCompanyResolutionAction({
      db,
      listDir,
      stepConfig,
      record,
      aiConfig,
      identityFields: Array.isArray(context?.source_identity)
        ? context.source_identity.map((field) => String(field || '').trim()).filter(Boolean)
        : [],
    });
  },
  policy_apply: async ({ db, listDir, record, context, fitModel, treatmentBands, treatmentStrategy, priority, identityConfidence, phoneConfidence, buyerConfidence, mailConfidence, actionConfidence, reachability, candidateTier, enrichmentRepair, enrichmentBudget, contactPolicy }: DedicatedEnrichActionArgs) => {
    const { applyOutboundPolicy, loadCampaignContactsFromDb, hydrateRecordCostLedger } = await import('../policy/index.js');
    const rowId = String(record._row_id || record.id || '');
    const contacts = db ? loadCampaignContactsFromDb(db, rowId) : [];
    // Production spend lives in cost_events — hydrate ledger before ceilings/GT.
    const costHydrate = db && rowId
      ? hydrateRecordCostLedger({ db, recordId: rowId, record })
      : null;
    const recordForPolicy = {
      ...record,
      ...(costHydrate?.patch || {}),
      _list_dir: record._list_dir || listDir,
    };
    const result = applyOutboundPolicy({
      record: recordForPolicy,
      recomputeFitFromBreakdown: false,
      contacts: contacts.length ? contacts : undefined,
      campaignId: rowId ? `camp_${rowId}` : undefined,
      listDir,
      costLedger: costHydrate?.ledger,
      enrichmentSpendUsd: costHydrate?.enrichment_usd,
      minFitCoverage: Number(context?.min_fit_coverage),
      fitModel,
      treatmentBands,
      treatmentStrategy,
      priority,
      identityConfidence,
      phoneConfidence,
      buyerConfidence,
      mailConfidence,
      actionConfidence,
      reachability,
      candidateTier,
      enrichmentRepair,
      enrichmentBudget,
      contactPolicy,
    });
    // Map declared outputs from patch when present
    const outputs: Record<string, unknown> = { ...result.patch };
    return {
      outputs,
      artifacts: {
        treatment_tier: result.treatment_tier,
        mail_treatment: result.mail_treatment,
        priority_lane: result.priority_lane,
        priority_rank: result.priority_rank,
        integrity_errors: result.integrity_errors,
      },
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_tokens: 0,
        cache_read_tokens: 0,
        usd_cost: 0,
        tool_calls: [],
        tool_costs: [],
      },
      model: '',
      provider: 'policy',
    };
  },
} satisfies Record<string, (args: DedicatedEnrichActionArgs) => Promise<unknown>>;

export type DedicatedEnrichAction = keyof typeof ENRICH_ACTION_HANDLERS;

export const DEDICATED_ENRICH_ACTIONS = Object.freeze(Object.keys(ENRICH_ACTION_HANDLERS) as DedicatedEnrichAction[]);

const dedicatedEnrichActionHandler = (action: string) => (
  Object.prototype.hasOwnProperty.call(ENRICH_ACTION_HANDLERS, action)
    ? ENRICH_ACTION_HANDLERS[action as DedicatedEnrichAction]
    : null
);

export const executeEnrichmentAction = async (args: EnrichmentActionArgs) => {
  const {
    db,
    mcp,
    listDir,
    stepId,
    description,
    stepConfig,
    record,
    aiConfig,
    context,
    enrichmentBudget,
    outputSchema,
    toolCatalog,
  } = args;
  const action = String(stepConfig?.action || '').trim().toLowerCase();
  const fixtureMode = String(process.env.AO_PIPELINE_FIXTURE || process.env.AO_STEP_FIXTURE || '').trim() === '1';

  // Pre-provider spend gate: when a tiered record is already over its enrichment
  // ceiling, skip tool_call / model generate / decision_makers without calling the provider.
  // Check-then-act only — safe because dataflow serialises steps per record (see
  // evaluateEnrichmentCeilingGate / runDataflowCore). Not the mailbox-cap pattern.
  if (!fixtureMode) {
    const gate = evaluateEnrichmentCeilingGate({ db, record, stepConfig, enrichmentBudget });
    if (gate.apply && !gate.within_budget) {
      const reason = (gate.reason || 'enrichment_ceiling') as EnrichmentBudgetSkipReason;
      const detail = String(gate.detail || reason);
      return {
        outputs: {},
        artifacts: {
          skipped: true,
          reason,
          enrichment_usd: gate.enrichment_usd,
          ceiling: gate.ceiling,
          step_id: stepId,
        },
        usage: zeroUsage(),
        model: '',
        provider: 'cost_blocked',
        skipped: true as const,
        skip_reason: reason,
        skip_detail: detail,
      };
    }
  }

  const dedicatedHandler = dedicatedEnrichActionHandler(action);
  if (dedicatedHandler) return dedicatedHandler({ ...args, action, fixtureMode });
  // Generic model/research enrich under fixture: no model spend; typed declared outputs.
  if (fixtureMode) {
    const declared = (stepConfig?.outputs && typeof stepConfig.outputs === 'object' ? stepConfig.outputs : {}) as Record<string, unknown>;
    const outputs: Record<string, unknown> = {};
    for (const key of Object.keys(declared)) {
      const spec = declared[key];
      const typ = (spec && typeof spec === 'object' && !Array.isArray(spec))
        ? String((spec as any).type || 'string').toLowerCase()
        : 'string';
      const existing = record?.[key];
      if (typ === 'boolean') {
        if (typeof existing === 'boolean') outputs[key] = existing;
        else if (key === 'is_franchise') outputs[key] = false;
        else if (key === 'locally_accessible') outputs[key] = true;
        else outputs[key] = Boolean(existing);
        continue;
      }
      if (typ === 'number' || typ === 'integer') {
        const n = Number(existing);
        outputs[key] = Number.isFinite(n) ? n : 0;
        continue;
      }
      if (existing !== undefined && existing !== null && String(existing).trim() !== '') {
        outputs[key] = existing;
      } else if (key === 'franchise_brand') {
        outputs[key] = '';
      } else if (key === 'accessibility_reasoning') {
        outputs[key] = 'Fixture: independent local business with on-site buyer access.';
      } else {
        outputs[key] = `fixture_${key}`;
      }
    }
    return {
      outputs,
      artifacts: { fixture: true, action: action || 'model' },
      usage: {
        input_tokens: 0, output_tokens: 0, cache_creation_tokens: 0, cache_read_tokens: 0,
        usd_cost: 0, tool_calls: [], tool_costs: [],
      },
      model: 'fixture',
      provider: 'fixture',
    };
  }

  return executeStepAction({
    mcp,
    listDir,
    stepId,
    description,
    stepConfig,
    record,
    aiConfig,
    role: 'research',
    context,
    outputSchema,
    toolCatalog,
  });
};

export const executeEnrichmentStepOnRecords = async ({
  db,
  listDir,
  config,
  mcp,
  toolCatalog,
  step,
  rows,
  stepId = '',
  force = false,
  forceWhen = false,
  executeAction = executeEnrichmentAction,
  emailVerificationProvider,
}: {
  db: any;
  listDir: string;
  config: any;
  mcp: any;
  toolCatalog: any;
  step: any;
  rows: any[];
  stepId?: string;
  force?: boolean;
  forceWhen?: boolean;
  executeAction?: typeof executeEnrichmentAction;
  emailVerificationProvider?: EmailVerificationProvider;
}) => {
  const id = String(stepId || step?.id || '').trim() || 'enrich';
  const stepConfig = enrichmentStepConfig(step);
  const executionConfig = executionConfigForEnrichmentStep({ stepConfig, config, listDir });
  const memoization = memoizationConfigForStep(stepConfig);
  const paidTool = paidToolEffect(stepConfig);
  const declaredOutputs = getDeclaredOutputs(stepConfig || {});
  const legacyColumns = getLegacyColumns(stepConfig || {});
  const outputZod = buildOutputZodSchema(declaredOutputs, legacyColumns);
  const concurrency = Number(stepConfig?.concurrency || 3);
  const targetColumns = getTargetColumnsForStepConfig(stepConfig || {});
  const statusColumn = stepStatusColumn(id);
  const whenPredicate = forceWhen ? undefined : whenPredicateForStep({ step, stepConfig });
  if (targetColumns.length > 0 || statusColumn) {
    ensureRecordColumns({
      db,
      columns: [
        ...targetColumns,
        { name: statusColumn, type: 'TEXT' },
      ],
    });
  }
  ensureEvidenceColumns(db);

  const summary = {
    processed: 0,
    skipped_fresh: 0,
    memoization_hits: 0,
    skipped_when: 0,
    skipped_ceiling: 0,
    failed: 0,
    errors: [] as Array<{ record_id: string; error: string }>,
    handled_errors: [] as string[],
    record_ids: [] as string[],
    declared_output_writes: {} as Record<string, Record<string, { provided: boolean; value: unknown }>>,
    non_execution_reasons: {} as Record<string, string>,
    /**
     * Records for which this step did no work at all — `when` did not match, a
     * cache/memoization hit, a budget ceiling. Distinct from
     * `non_execution_reasons`, which also carries reasons for rows that DID
     * run (rerun notes, empty-payload outcomes). Callers turn this into
     * `StepExecutionOutcome.executed`.
     */
    non_executed: {} as Record<string, true>,
    /** Recorded non-pass reasons (not hard errors): empty provider payload, etc. */
    recorded_non_success: {} as Record<string, string>,
  };

  await mapWithConcurrency<any, void>((rows || []) as any[], async (record) => {
    const recordId = getRecordRowId(record);
    const currentRecord = dependencyFieldsForStep(stepConfig).length > 0
      ? db.prepare('SELECT * FROM records WHERE _row_id = ? OR id = ? LIMIT 1').get(recordId, recordId) || record
      : record;
    const rowLabel = String(currentRecord?.business_name || recordId);
    const whenOutcome = shouldRunForRecord({ record: currentRecord, predicate: whenPredicate, listDir });
    if (!whenOutcome.passed) {
      upsertRecord({
        db,
        row: {
          ...currentRecord,
          [statusColumn]: 'skipped',
        },
      });
      summary.skipped_when += 1;
      summary.record_ids.push(recordId);
      summary.non_execution_reasons[recordId] = skippedWhenOutcome(whenOutcome).reason;
      summary.non_executed[recordId] = true;
      emitActivity({ event: 'row_skipped', phase: 'pipeline', step: id, row: rowLabel, reason: String(whenOutcome.reason || 'when_not_matched') });
      return;
    }

    const depValues = dependencyValuesForRecord({ stepConfig, record: currentRecord });
    const dependencyHashes = paidTool
      ? paidToolInputHashes({ stepConfig, record: currentRecord })
      : memoization
      ? memoizationCacheDetails({ memoization, stepConfig, record: currentRecord, executionConfig })
      : enrichDependencyHashes({ stepConfig, depValues, executionConfig });
    const cached = readStaleness({ db, recordId, stepId: id });

    const expectedOutputs = Object.keys(declaredOutputs).length > 0
      ? declaredOutputs
      : legacyColumns;
    const permanentFailureFresh = isEnrichFresh({ cached, stepConfig, depValues, executionConfig, force })
      && String(currentRecord[statusColumn] || '').trim().toLowerCase() === 'failed';
    const fresh = paidTool
      ? paidToolFresh({ cached, stepConfig, record: currentRecord, force })
      : memoization
      ? permanentFailureFresh || (
        isMemoizationFresh({ cached, stepConfig, record: currentRecord, executionConfig, force })
        && memoizationHasSettledOutcome({ record: currentRecord, statusColumn })
      )
      : isEnrichFresh({ cached, stepConfig, depValues, executionConfig, force })
        && enrichStepHasDurableOutcome({ record: currentRecord, expectedOutputs, statusColumn });
    if (fresh) {
      if (paidTool && String(cached?.policy_hash || '') !== PAID_TOOL_INPUT_FINGERPRINT) {
        writeStaleness({
          db,
          recordId,
          stepId: id,
          ...paidToolInputHashes({ stepConfig, record: currentRecord }),
          cacheTtlSeconds: ttlToSeconds(stepConfig?.cache),
          cacheTtl: String(stepConfig?.cache || ''),
        });
      }
      summary.skipped_fresh += 1;
      if (memoization) summary.memoization_hits += 1;
      // A cached skip executed nothing, so it claims nothing. Without this the
      // outcome reaches guardDeclaredOutputWrites with no write map, and the
      // guard falls back to requiring every declared output on the record —
      // the MUST semantic this file's own comments reject. That is how a
      // memoized step whose optional outputs are legitimately blank (no Google
      // reviews, no website) was hard-errored and stranded every dependent
      // step. The `non_executed` mark below says the same thing a second way,
      // so the exemption no longer depends on how the reason is spelled.
      summary.declared_output_writes[recordId] = declaredOutputWritesFor({ stepConfig, outputs: {} });
      summary.non_execution_reasons[recordId] = memoization ? 'memoization_hit' : 'skipped:fresh';
      summary.non_executed[recordId] = true;
      emitActivity({ event: 'row_skipped', phase: 'pipeline', step: id, row: rowLabel, reason: memoization ? 'memoization_hit' : 'fresh' });
      return;
    }

    const runAttempt = async (attempt: number) => {
      const inputRecord = mergedRecordForEnrichment({ db, record: currentRecord });
      const result = await executeAction({
        db,
        mcp,
        listDir,
        stepId: id,
        description: step?.description || id,
        stepConfig: modelPromptStepConfig(stepConfig),
        record: inputRecord,
        aiConfig: config?.ai || {},
        context: {
          phase: 'pipeline',
          step: id,
          source_identity: Array.isArray(config?.source?.identity) ? config.source.identity : [],
          min_fit_coverage: config?.score?.min_coverage,
          linked_duplicates: db.prepare('SELECT _row_id, business_name FROM records WHERE duplicate_of = ?').all(recordId),
        },
        ...enrichmentPolicyInputs(config || {}),
        outputSchema: outputZod,
        toolCatalog,
        emailVerificationProvider,
      });

      if (isEnrichmentBudgetSkip(result)) {
        const reason = result.skip_reason;
        const detail = String(result.skip_detail || reason);
        const currentRow = db.prepare('SELECT * FROM records WHERE _row_id = ? OR id = ? LIMIT 1').get(recordId, recordId) || currentRecord;
        const patch = enrichmentCeilingSkipPatch({
          record: currentRow,
          stepId: id,
          stepConfig,
          detail,
          statusColumn,
        });
        upsertRecord({ db, row: { ...currentRow, ...patch } });
        summary.skipped_ceiling += 1;
        summary.record_ids.push(recordId);
        summary.non_execution_reasons[recordId] = `skipped:${reason}`;
        // Budget ceiling: the step's work never happened for this record.
        summary.non_executed[recordId] = true;
        emitActivity({
          event: 'row_skipped',
          phase: 'pipeline',
          step: id,
          row: rowLabel,
          reason,
          detail,
        });
        return { outcome: 'skipped', attempt, ceiling: true };
      }

      if (isEmailVerificationNoOpinion(result)) {
        const reason = `skipped:provider_no_opinion:${result.no_opinion_reason}`;
        summary.processed += 1;
        summary.record_ids.push(recordId);
        // The provider DID run — it just returned no verdict — so this is not a
        // non-execution. It produced no declared output either, so it says so
        // explicitly (every claim provided:false) rather than leaving the write
        // map absent, which the guard reads as "every declared output required".
        summary.declared_output_writes[recordId] = declaredOutputWritesFor({ stepConfig, outputs: {} });
        summary.non_execution_reasons[recordId] = reason;
        emitActivity({ event: 'row_complete', phase: 'pipeline', step: id, row: rowLabel, outcome: reason });
        return { outcome: 'no_opinion', attempt };
      }

      const noContentReason = String((result as any)?.reason || '').trim() === PROVIDER_RETURNED_NO_CONTENT_REASON
        ? PROVIDER_RETURNED_NO_CONTENT_REASON
        : '';
      const outputs = noContentReason
        ? {}
        : canonicalDeclaredOutputs({ stepConfig, outputs: result.outputs || {} });
      const outcome = noContentReason ? 'empty' : enrichOutputOutcomeFor({ outputs, expectedOutputs, stepConfig });

      recordCostEvent({
        db,
        listDir,
        recordId,
        stepId: `pipeline_enrich:${id}`,
        model: String((result as any)?.model || ''),
        provider: String((result as any)?.provider || ''),
        usage: result.usage,
      });
      if (outcome === 'ok') outputZod.parse(outputs);
      if (
        outcome === 'ok'
        && String(stepConfig.action || '').trim().toLowerCase() === 'policy_apply'
      ) {
        ensureRecordColumns({ db, columns: Object.keys(outputs) });
      }

      const currentRow = db.prepare('SELECT * FROM records WHERE _row_id = ? OR id = ? LIMIT 1').get(recordId, recordId) || currentRecord;
      // Empty success: still do not clobber prior good site_text; record evidence only when material.
      // Provider-no-content: withhold declared outputs (and null schema-default 0s so they
      // stay absent under d3cbc3e presence checks — see absentDeclaredOutputsPatch).
      const isEmptyOutcome = outcome === 'empty' || Boolean(noContentReason);
      const failedEmpty = isEmptyOutcome && Object.keys(outputs || {}).every((k) => isBlank(outputs?.[k]));
      const patch = applyOutputsWithEvidence({
        db,
        step: { ...step, config: stepConfig, __list_dir: listDir },
        stepConfig,
        stepId: id,
        outputs: isEmptyOutcome ? {} : outputs,
        record: currentRow,
        provider: String((result as any)?.provider || ''),
        usage: result.usage as Record<string, unknown> | null,
        failed: failedEmpty || Boolean(noContentReason),
        error: noContentReason
          ? noContentReason
          : (isEmptyOutcome ? `enrichment step empty (${id})` : null),
      });
      if (noContentReason) Object.assign(patch, absentDeclaredOutputsPatch(stepConfig));
      patch[statusColumn] = outcome;
      // Material retrieval → force next scoring pass (clear score:* staleness).
      if (
        !failedEmpty
        && !noContentReason
        && String(stepConfig.action || '').trim().toLowerCase() !== 'policy_apply'
        && evidencePatchIsMaterialRetrieval(patch)
      ) {
        markScoringStale({
          db,
          recordId,
          scoreStageIds: configuredScoreStalenessStepIds(config),
        });
        Object.assign(patch, scoringStaleRecordPatch());
      }
      const merged = {
        ...currentRow,
        ...patch,
        ...clearedLastErrorPatch({ record: currentRow, stepId: id }),
      };
      summary.declared_output_writes[recordId] = declaredOutputWritesFor({
        stepConfig,
        outputs,
        persistedPatch: patch,
      });
      upsertRecord({ db, row: merged });
      if (String(stepConfig.action || '').trim().toLowerCase() !== 'decision_makers') {
        upsertPrimaryContactIfPresent({ db, record: merged });
      }
      if (!noContentReason) {
        writeStaleness({
          db,
          recordId,
          stepId: id,
          ...dependencyHashes,
          cacheTtlSeconds: memoization && !paidTool ? memoizationTtlSeconds(memoization) : ttlToSeconds(stepConfig?.cache),
          cacheTtl: memoization && !paidTool ? memoizationCacheTtl(memoization) : String(stepConfig?.cache || ''),
        });
      } else {
        clearStaleness({ db, recordId, stepId: id });
      }
      summary.processed += 1;
      summary.record_ids.push(recordId);
      if (noContentReason) {
        summary.non_execution_reasons[recordId] = noContentReason;
        summary.recorded_non_success[recordId] = noContentReason;
      } else {
        const rerunReason = enrichRerunReason({ cached, stepConfig, depValues, executionConfig });
        if (rerunReason) summary.non_execution_reasons[recordId] = rerunReason;
      }
      emitActivity({
        event: 'row_complete',
        phase: 'pipeline',
        step: id,
        row: rowLabel,
        outcome: noContentReason || outcome,
      });
      return { outcome: noContentReason || outcome, attempt };
    };

    const recordFailure = ({
      error,
      detail,
      retryDeferred = false,
      retried = false,
    }: {
      error: unknown;
      detail: string;
      retryDeferred?: boolean;
      retried?: boolean;
    }) => {
      const permanent = isNonRetryableProviderError(error);
      const currentRow = db.prepare('SELECT * FROM records WHERE _row_id = ? OR id = ? LIMIT 1').get(recordId, recordId) || currentRecord;
      persistEnrichmentProviderFailure({
        db,
        recordId,
        stepId: id,
        statusColumn,
        stepConfig,
        currentRow,
        detail,
        dependencyHashes,
        executionConfig,
        permanent,
      });
      summary.failed += 1;
      summary.errors.push({ record_id: recordId, error: detail });
      summary.record_ids.push(recordId);
      emitActivity({
        event: 'error',
        phase: 'pipeline',
        step: id,
        row: rowLabel,
        detail,
        retry_deferred: retryDeferred,
        retried,
        non_retryable: permanent,
      });
    };

    try {
      await runAttempt(1);
    } catch (error) {
      recordErroredProviderToolCost({
        db,
        listDir,
        recordId,
        stepId: `pipeline_enrich:${id}`,
        error,
      });
      if (isBudgetExceededError(error)) throw error;
      const detail = formatErrorMessage(error);
      if (
        enrichStepUsesEmptyOnError(stepConfig)
        && isRecordScopedProviderToolError(error)
      ) {
        const outputs = emptyOutputsFor(outputZod);
        const currentRow = db.prepare('SELECT * FROM records WHERE _row_id = ? OR id = ? LIMIT 1').get(recordId, recordId) || currentRecord;
        const patch = applyOutputsWithEvidence({
          db,
          step: { ...step, config: stepConfig, __list_dir: listDir },
          stepConfig,
          stepId: id,
          outputs,
          record: currentRow,
          error: detail,
          failed: true,
        });
        patch[statusColumn] = 'failed';
        const permanent = isNonRetryableProviderError(error);
        const merged = {
          ...currentRow,
          ...patch,
          retry_count: Number(currentRow.retry_count || 0) + 1,
          last_error: ownedLastError({ error: detail, stepId: id }),
        };
        upsertRecord({ db, row: merged });
        if (permanent) {
          writeStaleness({
            db,
            recordId,
            stepId: id,
            depHash: freshnessDepHash({ dependencyHashes, executionConfig }),
            inputHash: dependencyHashes.inputHash,
            policyHash: dependencyHashes.policyHash,
            cacheTtlSeconds: ttlToSeconds(stepConfig?.cache),
            cacheTtl: String(stepConfig?.cache || ''),
          });
        } else {
          clearStaleness({ db, recordId, stepId: id });
        }
        summary.failed += 1;
        summary.errors.push({ record_id: recordId, error: detail });
        summary.handled_errors.push(recordId);
        summary.record_ids.push(recordId);
        emitActivity({ event: 'error', phase: 'pipeline', step: id, row: rowLabel, detail, non_retryable: permanent });
        return;
      }
      // Non-retryable client errors (4xx except 429): record failed once, write
      // staleness, never re-attempt the identical request. Retry-After / side-
      // effecting steps / timed-out tool calls also skip the in-process second
      // attempt: the failure clears staleness, so a later run retries the record.
      // A timed-out call may have done and billed its work before it was killed,
      // so retrying it at once pays twice. Unknown errors keep the historical
      // second attempt.
      const authorDeclaredSideEffect = (step as { side_effecting?: unknown })?.side_effecting === true;
      const nonRetryable = isNonRetryableProviderError(error);
      const deferred = Boolean(providerRetryAfter(error)) || authorDeclaredSideEffect || providerCallTimedOut(error)
        || (String(stepConfig.action ?? '').trim().toLowerCase() === 'tool_call' && isSingleToolAttempt());
      if (nonRetryable || deferred) {
        recordFailure({
          error,
          detail,
          retryDeferred: deferred && !nonRetryable,
        });
        return;
      }
      emitActivity({ event: 'row_retry', phase: 'pipeline', step: id, row: rowLabel, detail });
      try {
        await runAttempt(2);
        return;
      } catch (retryError) {
        recordErroredProviderToolCost({
          db,
          listDir,
          recordId,
          stepId: `pipeline_enrich:${id}`,
          error: retryError,
        });
        if (isBudgetExceededError(retryError)) throw retryError;
        recordFailure({
          error: retryError,
          detail: formatErrorMessage(retryError),
          retried: true,
        });
      }
    }
  }, concurrency);

  return summary;
};

type EnrichmentStepNode = {
  id: string;
  index: number;
  step: any;
  dependsOn: string[];
};

const buildEnrichmentDag = (steps: any[]): {
  levels: EnrichmentStepNode[][];
  ancestors: Map<string, Set<string>>;
} => {
  const nodes: EnrichmentStepNode[] = (steps || []).map((step, index) => {
    const stepConfig = enrichmentStepConfig(step);
    return {
      id: resolveStepId(step, index),
      index,
      step,
      dependsOn: Array.isArray(stepConfig.depends_on) ? stepConfig.depends_on as string[] : [],
    };
  });
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const parents = new Map<string, Set<string>>();
  const children = new Map<string, Set<string>>();
  const indegree = new Map<string, number>();

  for (const node of nodes) {
    parents.set(node.id, new Set<string>());
    children.set(node.id, new Set<string>());
    indegree.set(node.id, 0);
  }

  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      const text = String(dep || '').trim();
      if (!text) continue;
      let upstream = '';
      if (nodeById.has(text)) {
        upstream = text;
      } else if (text.includes('.')) {
        const prefix = text.split('.')[0];
        if (nodeById.has(prefix)) upstream = prefix;
      }
      if (!upstream || upstream === node.id) continue;
      if (!children.get(upstream)?.has(node.id)) {
        children.get(upstream)?.add(node.id);
        parents.get(node.id)?.add(upstream);
        indegree.set(node.id, Number(indegree.get(node.id) || 0) + 1);
      }
    }
  }

  const ready: EnrichmentStepNode[] = nodes
    .filter((node) => Number(indegree.get(node.id) || 0) === 0)
    .sort((a, b) => a.index - b.index);
  const levels: EnrichmentStepNode[][] = [];
  const topo: string[] = [];

  while (ready.length > 0) {
    const currentLevel = [...ready].sort((a, b) => a.index - b.index);
    ready.length = 0;
    levels.push(currentLevel);

    for (const node of currentLevel) {
      topo.push(node.id);
      const outgoing = [...(children.get(node.id) || new Set<string>())]
        .map((id) => nodeById.get(id))
        .filter(Boolean) as EnrichmentStepNode[];
      for (const nextNode of outgoing) {
        const nextDegree = Number(indegree.get(nextNode.id) || 0) - 1;
        indegree.set(nextNode.id, nextDegree);
        if (nextDegree === 0) ready.push(nextNode);
      }
    }
  }

  if (topo.length !== nodes.length) {
    const unresolved = nodes
      .filter((node) => !topo.includes(node.id))
      .map((node) => node.id);
    throw new Error(`Enrichment dependency cycle detected: ${unresolved.join(', ')}`);
  }

  const ancestors = new Map<string, Set<string>>();
  for (const id of topo) {
    const set = new Set<string>();
    for (const parent of parents.get(id) || new Set<string>()) {
      set.add(parent);
      for (const ancestor of ancestors.get(parent) || new Set<string>()) {
        set.add(ancestor);
      }
    }
    ancestors.set(id, set);
  }

  return { levels, ancestors };
};

export const runEnrichment = async ({ listDir, stepId = '', where = '', limit = 0, force = false }) => {
  const { config, errors } = readConfig(listDir);
  if (errors.length > 0) {
    throw new Error(`Invalid config: ${errors.join('; ')}`);
  }
  assertPhaseModelReferences({ config, phase: 'pipeline' });

  const enrichSteps = flattenPipelineSteps(config).filter((step: any) => step?.kind === 'enrich');
  const stepIdMatch = (step: any) => {
    const topId = String(step?.id || '').trim();
    const configId = String(step?.config?.id || '').trim();
    return topId === String(stepId).trim() || configId === String(stepId).trim();
  };
  const selectedSteps = stepId
    ? enrichSteps.filter(stepIdMatch)
    : enrichSteps;
  const { levels, ancestors } = buildEnrichmentDag(selectedSteps);
  const knownStepIds = new Set(selectedSteps.map((step: any, index: number) => resolveStepId(step, index)));

  const db = openListDb({ listDir, readonly: false });
  const whereSql = String(where || '').trim();
  const limitN = Number(limit || 0);
  const {
    assertListAccessForMutation,
    filterRecordsForCanary,
    loadCanaryConfig,
  } = await import('../policy/canary-isolation.js');
  assertListAccessForMutation(listDir);
  const baseRowsSql = `SELECT * FROM records WHERE sequence_status != 'opted_out' AND ${inPlayWhere()}`;
  const filteredRowsSql = whereSql ? `${baseRowsSql} AND (${whereSql})` : baseRowsSql;
  const rawRows = db.prepare(`${filteredRowsSql} ORDER BY updated_at DESC`).all();
  const canaryRows = filterRecordsForCanary(rawRows, loadCanaryConfig({ listDir }));
  const rows = limitN > 0 ? canaryRows.slice(0, limitN) : canaryRows;
  const recordState = new Map<string, any>();
  for (const row of rows) {
    recordState.set(getRecordRowId(row), row);
  }
  const mcpState: { client: any } = { client: null };
  const mcpForStep = async (stepConfig: any) => {
    if (!enrichmentStepNeedsMcp(stepConfig, { listDir })) return null;
    if (!mcpState.client) mcpState.client = await getMcpClient();
    return mcpState.client;
  };
  const toolCatalog = readToolCatalog(listDir);

  const summary = {
    steps: selectedSteps.length,
    rows_total: rows.length,
    processed: 0,
    skipped_fresh: 0,
    skipped_upstream: 0,
    skipped_when: 0,
    skipped_ceiling: 0,
    failed: 0,
    errors: [],
  };

  emitActivity({ event: 'phase_start', phase: 'enrichment', steps: selectedSteps.length, rows: rows.length });

  try {
    const failedByRecord = new Map<string, Set<string>>();
    const markStepFailure = (recordId: string, stepKey: string) => {
      const next = failedByRecord.get(recordId) || new Set<string>();
      next.add(stepKey);
      failedByRecord.set(recordId, next);
    };

    const hasFailedAncestor = (recordId: string, stepKey: string) => {
      const failed = failedByRecord.get(recordId);
      if (!failed || failed.size === 0) return false;
      const deps = ancestors.get(stepKey) || new Set<string>();
      for (const dep of deps) {
        if (failed.has(dep)) return true;
      }
      return false;
    };

    for (const level of levels) {
      const levelResults = await Promise.all(level.map(async (node) => {
        const step = node.step;
        const id = node.id;
        const stepConfig = enrichmentStepConfig(step);
        const managesContacts = String(stepConfig.action || '').trim().toLowerCase() === 'decision_makers';
        const rawDependsOn = Array.isArray(stepConfig.depends_on) ? stepConfig.depends_on : [];
        const missingDeps = rawDependsOn
          .map((dep: any) => String(dep || '').trim())
          .filter(Boolean)
          .filter((dep: string) => {
            const ref = dep.includes('.') ? dep.split('.')[0] : dep;
            return !knownStepIds.has(ref);
          });
        if (missingDeps.length > 0) {
          const detail = `Skipping "${id}": missing dependency ${missingDeps.map((dep) => `"${dep}"`).join(', ')}`;
          emitActivity({ event: 'warning', phase: 'enrichment', step: id, detail });
          summary.errors.push({ step: id, warning: detail });
          return {
            id,
            patches: [],
            failures: [],
            managesContacts,
            isPolicyApply: String(stepConfig.action || '').trim().toLowerCase() === 'policy_apply',
          };
        }
        const declaredOutputs = getDeclaredOutputs(stepConfig);
        const legacyColumns = getLegacyColumns(stepConfig);
        const outputZod = buildOutputZodSchema(declaredOutputs, legacyColumns);
        const concurrency = Number(stepConfig.concurrency || 3);
        const targetColumns = getTargetColumnsForStepConfig(stepConfig);
        const statusColumn = stepStatusColumn(id);
        const whenPredicate = whenPredicateForStep({ step, stepConfig });
        ensureRecordColumns({ db, columns: [...targetColumns, { name: statusColumn, type: 'TEXT' }] });
        ensureEvidenceColumns(db);

        emitActivity({ event: 'step_start', phase: 'enrichment', step: id, rows: recordState.size });

        const patches: Array<{
          recordId: string;
          rowLabel: string;
          patch: Record<string, any>;
          depHash: string;
          inputHash: string;
          policyHash: string;
          cacheTtlSeconds: number;
          cacheTtl: string;
          skippedWhen?: boolean;
          skippedCeiling?: boolean;
          skipStaleness?: boolean;
          failedError?: string;
          permanentFailure?: boolean;
        }> = [];
        const failures: Array<{
          recordId: string;
          rowLabel: string;
          error: string;
          permanentFailure?: boolean;
          dependencyHashes?: { depHash: string; inputHash: string; policyHash: string };
          cacheTtlSeconds?: number;
          cacheTtl?: string;
        }> = [];
        const snapshot = [...recordState.values()];
        const executionConfig = executionConfigForEnrichmentStep({ stepConfig, config, listDir });
        const memoization = memoizationConfigForStep(stepConfig);

        await mapWithConcurrency(snapshot, async (record) => {
          const recordId = getRecordRowId(record);
          const rowLabel = String(record?.business_name || recordId);

          if (hasFailedAncestor(recordId, id)) {
            summary.skipped_upstream += 1;
            emitActivity({ event: 'row_skipped', phase: 'enrichment', step: id, row: rowLabel, reason: 'upstream_failed' });
            return;
          }

          const whenOutcome = shouldRunForRecord({ record, predicate: whenPredicate, listDir });
          if (!whenOutcome.passed) {
            patches.push({
              recordId,
              rowLabel,
              patch: { [statusColumn]: 'skipped' },
              depHash: '',
              inputHash: '',
              policyHash: '',
              cacheTtlSeconds: 0,
              cacheTtl: '',
              skippedWhen: true,
            });
            emitActivity({ event: 'row_skipped', phase: 'enrichment', step: id, row: rowLabel, reason: String(whenOutcome.reason || 'when_not_matched') });
            return;
          }

          const depValues = dependencyValuesForRecord({ stepConfig, record });
          const dependencyHashes = memoization
            ? memoizationCacheDetails({ memoization, stepConfig, record, executionConfig })
            : enrichDependencyHashes({ stepConfig, depValues, executionConfig });
          const cached = readStaleness({ db, recordId, stepId: id });

          const expectedOutputs = Object.keys(declaredOutputs).length > 0
            ? declaredOutputs
            : legacyColumns;
          const fresh = memoization
            ? isMemoizationFresh({ cached, stepConfig, record, executionConfig, force })
              && memoizationHasSettledOutcome({ record, statusColumn })
            : isEnrichFresh({ cached, stepConfig, depValues, executionConfig, force })
              && enrichStepHasDurableOutcome({ record, expectedOutputs, statusColumn });
          if (fresh) {
            summary.skipped_fresh += 1;
            emitActivity({ event: 'row_skipped', phase: 'enrichment', step: id, row: rowLabel, reason: memoization ? 'memoization_hit' : 'fresh' });
            return;
          }

          try {
            const inputRecord = mergedRecordForEnrichment({ db, record });
            const result = await executeEnrichmentAction({
              db,
              mcp: await mcpForStep(stepConfig),
              listDir,
              stepId: id,
              description: step?.description || id,
              stepConfig: modelPromptStepConfig(stepConfig),
              record: inputRecord,
              aiConfig: config?.ai || {},
              context: {
                phase: 'enrichment',
                step: id,
                source_identity: Array.isArray(config?.source?.identity) ? config.source.identity : [],
                min_fit_coverage: config?.score?.min_coverage,
                linked_duplicates: db.prepare('SELECT _row_id, business_name FROM records WHERE duplicate_of = ?').all(recordId),
              },
              ...enrichmentPolicyInputs(config || {}),
              outputSchema: outputZod,
              toolCatalog,
            });

            if (isEnrichmentBudgetSkip(result)) {
              const reason = result.skip_reason;
              const detail = String(result.skip_detail || reason);
              const patch = enrichmentCeilingSkipPatch({
                record,
                stepId: id,
                stepConfig,
                detail,
                statusColumn,
              });
              patches.push({
                recordId,
                rowLabel,
                patch,
                depHash: '',
                inputHash: '',
                policyHash: '',
                cacheTtlSeconds: 0,
                cacheTtl: '',
                skippedCeiling: true,
              });
              emitActivity({
                event: 'row_skipped',
                phase: 'enrichment',
                step: id,
                row: rowLabel,
                reason,
                detail,
              });
              return;
            }

            const noContentReason = String((result as any)?.reason || '').trim() === PROVIDER_RETURNED_NO_CONTENT_REASON
              ? PROVIDER_RETURNED_NO_CONTENT_REASON
              : '';
            const outputs = noContentReason ? {} : (result.outputs || {});
            const outcome = noContentReason ? 'empty' : enrichOutputOutcomeFor({ outputs, expectedOutputs, stepConfig });
            if (
              !noContentReason
              && outcome === 'empty'
              && !enrichStepUsesEmptyOnError(stepConfig)
              && Object.keys(expectedOutputs).length > 0
              && Object.keys(outputs).length === 0
            ) {
              throw new Error(`Step "${id}" returned no outputs for declared outputs.`);
            }

            recordCostEvent({
              db,
              listDir,
              recordId,
              stepId: `enrich:${id}`,
              model: String((result as any)?.model || ''),
              provider: String((result as any)?.provider || ''),
              usage: result.usage,
            });
            if (outcome === 'ok') outputZod.parse(outputs);
            if (
              outcome === 'ok'
              && String(stepConfig.action || '').trim().toLowerCase() === 'policy_apply'
            ) {
              ensureRecordColumns({ db, columns: Object.keys(outputs) });
            }

            const isEmptyOutcome = outcome === 'empty' || Boolean(noContentReason);
            const patch = applyOutputsWithEvidence({
              db,
              step: { ...step, __list_dir: listDir },
              stepConfig,
              stepId: id,
              outputs: isEmptyOutcome ? {} : outputs,
              record,
              provider: String((result as any)?.provider || ''),
              usage: result.usage as Record<string, unknown> | null,
              failed: Boolean(noContentReason)
                || (isEmptyOutcome && Object.keys(outputs || {}).every((k) => isBlank(outputs?.[k]))),
              error: noContentReason
                ? noContentReason
                : (isEmptyOutcome ? `enrichment step empty (${id})` : null),
            });
            if (noContentReason) Object.assign(patch, absentDeclaredOutputsPatch(stepConfig));
            patch[statusColumn] = outcome;
            patches.push({
              recordId,
              rowLabel,
              patch,
              ...dependencyHashes,
              cacheTtlSeconds: memoization ? memoizationTtlSeconds(memoization) : ttlToSeconds(stepConfig.cache),
              cacheTtl: memoization ? memoizationCacheTtl(memoization) : String(stepConfig.cache || ''),
              skippedWhen: false,
              skipStaleness: Boolean(noContentReason),
            });
          } catch (error) {
            recordErroredProviderToolCost({
              db,
              listDir,
              recordId,
              stepId: `enrich:${id}`,
              error,
            });
            if (isBudgetExceededError(error)) throw error;
            const detail = formatErrorMessage(error);
            if (
              enrichStepUsesEmptyOnError(stepConfig)
              && isRecordScopedProviderToolError(error)
            ) {
              const outputs = emptyOutputsFor(outputZod);
              const patch = applyOutputsWithEvidence({
                db,
                step: { ...step, __list_dir: listDir },
                stepConfig,
                stepId: id,
                outputs,
                record,
                error: detail,
                failed: true,
              });
              patch[statusColumn] = 'failed';
              patch.retry_count = Number(record.retry_count || 0) + 1;
              patch.last_error = ownedLastError({ error: detail, stepId: id });
              markStepFailure(recordId, id);
              const permanent = isNonRetryableProviderError(error);
              patches.push({
                recordId,
                rowLabel,
                patch,
                depHash: !memoization && permanent
                  ? freshnessDepHash({ dependencyHashes, executionConfig })
                  : dependencyHashes.depHash,
                inputHash: dependencyHashes.inputHash,
                policyHash: dependencyHashes.policyHash,
                cacheTtlSeconds: memoization ? memoizationTtlSeconds(memoization) : ttlToSeconds(stepConfig.cache),
                cacheTtl: memoization ? memoizationCacheTtl(memoization) : String(stepConfig.cache || ''),
                skippedWhen: false,
                failedError: detail,
                // Permanent failures keep staleness (write); retryable clear it.
                permanentFailure: permanent,
              });
              emitActivity({ event: 'error', phase: 'enrichment', step: id, row: rowLabel, detail, non_retryable: permanent });
              return;
            }
            markStepFailure(recordId, id);
            const permanent = isNonRetryableProviderError(error);
            failures.push({
              recordId,
              rowLabel,
              error: detail,
              permanentFailure: permanent,
              dependencyHashes: {
                depHash: !memoization && permanent
                  ? freshnessDepHash({ dependencyHashes, executionConfig })
                  : dependencyHashes.depHash,
                inputHash: dependencyHashes.inputHash,
                policyHash: dependencyHashes.policyHash,
              },
              cacheTtlSeconds: memoization ? memoizationTtlSeconds(memoization) : ttlToSeconds(stepConfig.cache),
              cacheTtl: memoization ? memoizationCacheTtl(memoization) : String(stepConfig.cache || ''),
            });
            emitActivity({
              event: 'error',
              phase: 'enrichment',
              step: id,
              row: rowLabel,
              detail,
              non_retryable: permanent,
            });
          }
        }, concurrency);

        emitActivity({ event: 'step_complete', phase: 'enrichment', step: id });
        return {
          id,
          patches,
          failures,
          managesContacts,
          isPolicyApply: String(stepConfig.action || '').trim().toLowerCase() === 'policy_apply',
        };
      }));

      for (const result of levelResults) {
        for (const item of result.patches) {
          try {
            const currentRow = db.prepare('SELECT * FROM records WHERE _row_id = ? OR id = ? LIMIT 1').get(item.recordId, item.recordId)
              || recordState.get(item.recordId)
              || {};
            let patch = !item.skippedWhen && !item.skippedCeiling && !item.failedError
              ? {
                ...item.patch,
                ...clearedLastErrorPatch({ record: currentRow, stepId: result.id }),
              }
              : item.patch;
            // Material retrieval evidence → mark scoring stale so next dataflow re-scores.
            if (
              !item.failedError
              && !item.skippedWhen
              && !item.skippedCeiling
              && !result.isPolicyApply
              && evidencePatchIsMaterialRetrieval(patch)
            ) {
              markScoringStale({
                db,
                recordId: item.recordId,
                scoreStageIds: configuredScoreStalenessStepIds(config),
              });
              patch = { ...patch, ...scoringStaleRecordPatch() };
            }
            const merged = { ...currentRow, ...patch };
            upsertRecord({ db, row: merged });
            if (!result.managesContacts) upsertPrimaryContactIfPresent({ db, record: merged });
            if (item.failedError) {
              if (item.permanentFailure) {
                writeStaleness({
                  db,
                  recordId: item.recordId,
                  stepId: result.id,
                  depHash: item.depHash,
                  inputHash: item.inputHash,
                  policyHash: item.policyHash,
                  cacheTtlSeconds: item.cacheTtlSeconds,
                  cacheTtl: item.cacheTtl,
                });
              } else {
                clearStaleness({ db, recordId: item.recordId, stepId: result.id });
              }
            } else if (item.skipStaleness) {
              clearStaleness({ db, recordId: item.recordId, stepId: result.id });
            } else if (!item.skippedWhen && !item.skippedCeiling) {
              writeStaleness({
                db,
                recordId: item.recordId,
                stepId: result.id,
                depHash: item.depHash,
                inputHash: item.inputHash,
                policyHash: item.policyHash,
                cacheTtlSeconds: item.cacheTtlSeconds,
                cacheTtl: item.cacheTtl,
              });
            }
            recordState.set(item.recordId, merged);
            if (item.skippedCeiling) {
              summary.skipped_ceiling += 1;
            } else if (item.skippedWhen) {
              summary.skipped_when += 1;
            } else if (item.failedError) {
              summary.failed += 1;
              summary.errors.push({ step: result.id, record_id: item.recordId, error: item.failedError });
            } else {
              summary.processed += 1;
              emitActivity({ event: 'row_complete', phase: 'enrichment', step: result.id, row: item.rowLabel });
            }
          } catch (error) {
            if (isBudgetExceededError(error)) throw error;
            const detail = formatErrorMessage(error);
            markStepFailure(item.recordId, result.id);
            summary.failed += 1;
            summary.errors.push({ step: result.id, record_id: item.recordId, error: detail });
            emitActivity({ event: 'error', phase: 'enrichment', step: result.id, row: item.rowLabel, detail });
          }
        }

        for (const failure of result.failures) {
          summary.failed += 1;
          summary.errors.push({ step: result.id, record_id: failure.recordId, error: failure.error });
          if (failure.permanentFailure && failure.dependencyHashes) {
            writeStaleness({
              db,
              recordId: failure.recordId,
              stepId: result.id,
              depHash: failure.dependencyHashes.depHash,
              inputHash: failure.dependencyHashes.inputHash,
              policyHash: failure.dependencyHashes.policyHash,
              cacheTtlSeconds: failure.cacheTtlSeconds || 0,
              cacheTtl: failure.cacheTtl || '',
            });
          } else {
            clearStaleness({ db, recordId: failure.recordId, stepId: result.id });
          }
          const currentRow = recordState.get(failure.recordId);
          if (currentRow) {
            const evidencePatch = buildEnrichEvidencePatch({
              record: currentRow,
              step_id: result.id,
              step_config: enrichmentStepConfig(level.find((n) => n.id === result.id)?.step),
              error: failure.error,
              failed: true,
            });
            const updated = {
              ...currentRow,
              ...evidencePatch,
              [`${result.id}__status`]: 'failed',
              retry_count: Number(currentRow.retry_count || 0) + 1,
              last_error: ownedLastError({ error: failure.error, stepId: result.id }),
            };
            upsertRecord({ db, row: updated });
            recordState.set(failure.recordId, updated);
          }
        }
      }
    }

    emitActivity({
      event: 'phase_complete',
      phase: 'enrichment',
      processed: summary.processed,
      skipped: summary.skipped_fresh + summary.skipped_upstream + summary.skipped_when + summary.skipped_ceiling,
      failed: summary.failed,
    });
    return summary;
  } finally {
    db.close();
  }
};
