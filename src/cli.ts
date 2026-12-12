#!/usr/bin/env node
import { sourceMembership } from './orchestrator/sourcing/membership.js';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import {
  DEEPINFRA_RECOMMENDED_MODELS,
  aiUsageCommand,
  attioDomainsCommand,
  assetsCommand,
  authConnectCommand,
  authLoginCommand,
  authListCommand,
  configAuthorCommand,
  configDiffCommand,
  configInferDepsCommand,
  configReadCommand,
  configUpdateCommand,
  configValidateCommand,
  contextCommand,
  crmSyncCommand,
  dashboardCommand,
  describeCommand,
  draftsApproveCommand,
  draftsEditCommand,
  draftsListCommand,
  draftsRefreshCommand,
  draftsRejectCommand,
  draftsShowCommand,
  duplicatesBreakCommand,
  duplicatesConfirmCommand,
  duplicatesListCommand,
  exportCommand,
  pipelineCommand,
  pipelineReportCommand,
  overrideKeepCommand,
  overrideDropCommand,
  overrideClearCommand,
  overrideListCommand,
  overrideShowCommand,
  reviewClearCommand,
  reviewDropCommand,
  reviewListCommand,
  reviewPassCommand,
  reviewStagesCommand,
  manualCompleteCommand,
  manualListCommand,
  callBoardCommand,
  callBoardClaimCommand,
  callBoardDisposeCommand,
  healthCheckCommand,
  timelineCommand,
  decisionViewCommand,
  metricsCommand,
  auditExportCommand,
  workQueuesCommand,
  WORK_QUEUE_NAMES,
  stageReviewAuthorizeCommand,
  stageReviewListCommand,
  stageReviewReopenCommand,
  sequencesBoardCommand,
  sequencesListCommand,
  rejectedListCommand,
  rejectedRestoreCommand,
  rejectedRestoreGateCommand,
  rejectedSourcesCommand,
  pipelineShowCommand,
  queryCommand,
  refreshToolsCommand,
  reconcileCommand,
  recordShowCommand,
  removeCommand,
  repliesShowCommand,
  routeShowCommand,
  runCommand,
  schemaCommand,
  followupSendCommand,
  recordRevertScoreCommand,
  recordRevertSequenceCommand,
  recordsReevaluateCommand,
  recordRevertStepCommand,
  snapshotCreateCommand,
  snapshotDeleteCommand,
  snapshotListCommand,
  snapshotRestoreCommand,
  usageCommand,
  visitsTodayCommand,
  viewsSaveCommand,
  templatesCreateCommand,
  templatesListCommand,
  templatesShowCommand,
  templatesUpdateCommand,
  initCommand,
  briefCommand,
  purgeCommand,
  briefShowCommand,
  automationsCommand,
  automationsShowCommand,
  territoriesAssignCommand,
  territoriesListCommand,
  territoriesNoteCommand,
  territoriesShowCommand,
  interactionAddCommand,
  interactionDoneCommand,
  interactionEditCommand,
  interactionListCommand,
  interactionRemoveCommand,
  interactionShowCommand,
  followupsCommand,
  leadAddCommand,
  leadOverridesCommand,
  leadSetCommand,
  leadUnsetCommand,
  launchDraftCommand,
  launchSendCommand,
  listCreateCommand,
  listInfoCommand,
  listsCommand,
  logCommand,
  mcpAddCommand,
  mcpListCommand,
  mcpRemoveCommand,
  mcpTestCommand,
  mailboxesListCommand,
  mailboxesShowCommand,
  mailboxesTestCommand,
  inboundListCommand,
  inboundPollCommand,
  inboundResolveCommand,
  liveInteractionBudgetCommand,
  modelsAddCommand,
  modelsListCommand,
  modelsRefreshCommand,
  modelsRemoveCommand,
  monitorCommand,
  pendingActionCommand,
  pendingListCommand,
  pendingShowCommand,
  scoreCommand,
  policyApplyCommand,
  sequenceRunCommand,
  sequenceStatusCommand,
  sourceCommand,
  sourceMoreCommand,
  sourceTerritoryCommand,
  suppressCommand,
  unsuppressCommand,
  forgetCommand,
  generateCommand,
  routePlanCommand,
} from './commands/index.js';
import { externalCommand, turnsCommand } from './commands/external.js';
import { onboardCommand } from './commands/onboard.js';
import { validateAnthropicKey } from './orchestrator/runtime/anthropic.js';
import { listDeepInfraModels } from './orchestrator/runtime/deepinfra.js';
import { closeMcpClient } from './orchestrator/runtime/mcp.js';
import { startServeMode } from './serve.js';
import { getDbPath, getServePidPath, getServePortPath, resolveListDir } from './orchestrator/runtime/paths.js';
import { factoryRunCommand } from './commands/factory-run.js';
import { superviseFactoryRun } from './commands/factory-supervisor.js';
import { lineageMarkdown } from './commands/lineage.js';
import { withdrawCommand } from './commands/withdraw.js';
import { canaryCommand, fullStatusTopics, refreshStatusWallets, statusCommand, statusMarkdown } from './commands/factory-line.js';
import { getEnv } from './orchestrator/runtime/env.js';
import { AgentOutboundError, failureEnvelope, successEnvelope, toStructuredError } from './orchestrator/runtime/contract.js';

const args = process.argv.slice(2);
const cliState = {
  responseCommand: '',
  responseList: '',
  globalIdemKey: '',
  skipMcpClose: false,
};

/** Flags considered by the active command path (via consumeFlag/hasFlag). */
const acceptedFlags = new Set<string>();

/** Active argv under parse; set for the duration of `run()`. */
let activeArgv: string[] | null = null;

const trackAcceptedFlag = (name: string) => {
  if (name) acceptedFlags.add(String(name));
};

const isFlagToken = (token: unknown) => {
  const value = String(token || '');
  if (!value) return false;
  if (value === '--') return true;
  if (value.startsWith('--')) return true;
  // Short flags like -h / -abc; do not treat negative numbers as flags.
  if (/^-[A-Za-z]/.test(value)) return true;
  return false;
};

/**
 * After a command path has consumed its recognised flags, any remaining
 * `--`-prefixed (or short-flag) tokens are unrecognised by definition.
 * Call before executing the command — never after (and never only inside
 * `print`, which runs after `await command(...)`).
 */
const rejectUnknownFlags = () => {
  const arr = activeArgv;
  if (!arr || arr.length === 0) return;

  const unknown: string[] = [];
  for (const token of arr) {
    if (isFlagToken(token)) unknown.push(String(token));
  }
  if (unknown.length === 0) return;

  const commandLabel = String(cliState.responseCommand || 'unknown').trim() || 'unknown';
  const accepted = [...acceptedFlags].sort();
  const acceptedNote = accepted.length > 0
    ? ` Accepted flags: ${accepted.join(', ')}.`
    : ' This command does not accept flags.';
  const extra = unknown.length > 1
    ? ` Also unknown: ${unknown.slice(1).join(', ')}.`
    : '';

  throw new AgentOutboundError({
    code: 'INVALID_ARGUMENT',
    message: `Unknown flag "${unknown[0]}" for command "${commandLabel}".${acceptedNote}${extra}`,
    retryable: false,
    hint: accepted.length > 0
      ? `Remove "${unknown[0]}" or use one of: ${accepted.join(', ')}.`
      : `Remove "${unknown[0]}".`,
    fields: {
      flag: unknown[0],
      unknown_flags: unknown,
      accepted_flags: accepted,
      command: commandLabel,
    },
    status: 400,
  });
};

const consumeFlag = (arr, name, fallback = '') => {
  trackAcceptedFlag(name);
  const idx = arr.indexOf(name);
  if (idx < 0) return fallback;
  const value = arr[idx + 1] ?? '';
  arr.splice(idx, 2);
  return value;
};

const hasFlag = (arr, name) => {
  trackAcceptedFlag(name);
  const idx = arr.indexOf(name);
  if (idx < 0) return false;
  arr.splice(idx, 1);
  return true;
};

const consumeFlags = (arr, name) => {
  trackAcceptedFlag(name);
  const values = [];
  for (;;) {
    const idx = arr.indexOf(name);
    if (idx < 0) return values;
    const value = arr[idx + 1] ?? '';
    arr.splice(idx, 2);
    values.push(value);
  }
};

const toNumber = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

const setResponseContext = ({ command = '', list = '' }: { command?: string; list?: string }) => {
  if (command) cliState.responseCommand = String(command);
  if (list !== undefined) cliState.responseList = String(list || '');
};

const print = (value) => {
  const hasEnvelope = value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, 'ok');
  const payload = hasEnvelope
    ? value
    : (() => {
      const raw = value && typeof value === 'object' ? value : { value };
      const result = { ...(raw || {}) };
      const warnings = Array.isArray((result as any).warnings) ? (result as any).warnings : [];
      const signals = (result as any).signals && typeof (result as any).signals === 'object' ? (result as any).signals : null;
      const summary = typeof (result as any).summary === 'string' ? String((result as any).summary || '') : '';
      delete (result as any).warnings;
      delete (result as any).signals;
      return successEnvelope({
        command: cliState.responseCommand || 'unknown',
        list: cliState.responseList || '',
        result,
        warnings,
        signals,
        summary,
      });
    })();
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
};

/**
 * Guard then print. Call as `out()(value)` or `out()(await cmd())` so the
 * unknown-flag check runs before command work: the callee `out()` is
 * evaluated before the argument expression.
 */
const out = () => {
  rejectUnknownFlags();
  return print;
};

const printHelp = () => {
  process.stdout.write(`agent-outbound commands

`);
  process.stdout.write(`  (global) --idem-key KEY       # idempotency key for mutating commands\n`);
  process.stdout.write(`  onboard                     # agent-consumable setup guide (paste into your AI agent)\n`);
  process.stdout.write(`  init [--anthropic-api-key KEY] [--deepinfra-api-key KEY] [--non-interactive]\n`);
  process.stdout.write(`  models [--provider anthropic|deepinfra] [--search TEXT]\n`);
  process.stdout.write(`  models add deepinfra/<model-id>\n`);
  process.stdout.write(`  models remove <provider/model-id>\n`);
  process.stdout.write(`  models refresh\n`);
  process.stdout.write(`  mcp list <list>\n`);
  process.stdout.write(`  mcp add <list> --name N --type command --command CMD --args 'a,b,c' [--env K=V ...] [--cwd DIR] [--tools-file path.json]\n`);
  process.stdout.write(`  mcp remove <list> --name N\n`);
  process.stdout.write(`  mcp test <list> --name N\n`);
  process.stdout.write(`  mailboxes list <list>\n`);
  process.stdout.write(`  mailboxes show <list> --id ID\n`);
  process.stdout.write(`  mailboxes test <list> --id ID --to EMAIL\n`);
  process.stdout.write(`  inbound list <list> [--status matched|unmatched|ambiguous] [--classification reply|bounce|auto_reply]\n`);
  process.stdout.write(`  inbound poll <list>                                                        # force an IMAP inbound check now\n`);
  process.stdout.write(`  inbound resolve <list> --message IMAP_MESSAGE_ID --record RECORD_ID\n`);
  process.stdout.write(`  budget live <list> [--limit N]\n`);
  process.stdout.write(`  list create <list> [--description TEXT]\n`);
  process.stdout.write(`  list info <list>\n`);
  process.stdout.write(`  lists\n`);
  process.stdout.write(`  describe [--command NAME]\n`);
  process.stdout.write(`  context --list LIST\n`);
  process.stdout.write(`  pending [--list LIST | --all-lists] [--summary] [--kind KIND] [--priority PRIORITY] [--status STATUS]\n`);
  process.stdout.write(`  pending show <pending-id> [--list LIST]\n`);
  process.stdout.write(`  pending claim <pending-id> --owner OWNER [--task-id ID] [--lease-minutes N] [--list LIST]\n`);
  process.stdout.write(`  pending release|dismiss <pending-id> --reason REASON [--list LIST]\n`);
  process.stdout.write(`  pending resolve <pending-id> --reason REASON [--evidence-json JSON] [--actions-json JSON] [--list LIST]\n`);
  process.stdout.write(`  pending snooze <pending-id> --until ISO --reason REASON [--list LIST]\n`);
  process.stdout.write(`  events ingest|list|resolve LIST [--file JSON] [--source SOURCE --id ID --row ROW]\n`);
  process.stdout.write(`  turns LIST [--record ID] [--block ID]                                      # event turn history\n`);
  process.stdout.write(`  operations list|reconcile LIST [--file RECEIPT]\n`);
  process.stdout.write(`  monitor [--list LIST | --all-lists] [--interval-seconds N] [--once]\n`);
  process.stdout.write(`  attio-domains [--out contacted-domains.txt] [--list LIST]\n`);
  process.stdout.write(`  query <list> --sql "SELECT ..."\n`);
  process.stdout.write(`  schema <list> [--table NAME] [--format json|markdown]\n`);
  process.stdout.write(`  export <list> --to FILE --select "col1,col2" [--where SQL] [--format csv|jsonl|parquet]\n`);
  process.stdout.write(`  views save <list> --name NAME --select "col1,col2" [--where SQL]\n`);
  process.stdout.write(`  record show <list> <row_id> [--include enrichment,scores,events,contacts,sequence,drafts,ai-usage]\n`);
  process.stdout.write(`  records reevaluate <list> [--what provenance,confidences,near_duplicates] [--where SQL] [--dry-run] [--apply] [--declare-phone-source-kind structured]\n`);
  process.stdout.write(`  lead add <list> --name NAME [--near LOCALITY] [--query TEXT] [--run] [--dry-run] [--max N]\n`);
  process.stdout.write(`  lead set <list> <record> --field FIELD --value VALUE [--reason TEXT]        # human-set a field; survives pipeline reruns\n`);
  process.stdout.write(`  lead unset <list> <record> [--field FIELD]                                  # release manually-set field(s) back to the pipeline\n`);
  process.stdout.write(`  lead overrides <list> <record>                                              # manual field values + history for one lead\n`);
  process.stdout.write(`  interaction add <list> <record> --kind visit|call|email|meeting|note --summary TEXT [--body TEXT] [--objections TEXT] [--contact NAME] [--follow-up YYYY-MM-DD] [--occurred-at ISO]\n`);
  process.stdout.write(`  interaction list <list> [<record>] [--kind K] [--due] [--overdue]           # logged touchpoints\n`);
  process.stdout.write(`  interaction show|done|remove <list> <interaction_id> [--note TEXT]\n`);
  process.stdout.write(`  followups <list> [--due-by YYYY-MM-DD]                                      # open follow-ups, overdue first\n`);
  process.stdout.write(`  brief <list> [--where SQL] [--limit N] [--force]                            # generate SDR briefs for qualified leads\n`);
  process.stdout.write(`  brief show <list> <record>                                                  # the generated brief for one lead\n`);
  process.stdout.write(`  automations <list> [--where SQL] [--limit N] [--force]                      # generate automation plans (needs a brief)\n`);
  process.stdout.write(`  automations show <list> <record>                                            # the generated automation plan for one lead\n`);
  process.stdout.write(`  territories list <list>\n`);
  process.stdout.write(`  territories assign <list>\n`);
  process.stdout.write(`  territories note <list> <territoryId> --body TEXT [--by NAME]\n`);
  process.stdout.write(`  territories show <list> <territoryId>\n`);
  process.stdout.write(`  purge <list> [--dry-run]                                                    # hard-delete records matching source.exclude (backs up the db first)\n`);
  process.stdout.write(`  override keep <list> <record> [--step STEP_ID | --all-gates] --reason TEXT   # bypass a gate that dropped a lead\n`);
  process.stdout.write(`  override drop <list> <record> --reason TEXT                                 # manually disqualify a lead\n`);
  process.stdout.write(`  override clear <list> <record> [--step STEP_ID]                             # remove human overrides on a lead\n`);
  process.stdout.write(`  override list <list>                                                        # active keep/drop overrides\n`);
  process.stdout.write(`  override show <list> <record>                                               # decision history for one lead\n`);
  process.stdout.write(`  review stages <list>                                                        # configured review stages and awaiting counts\n`);
  process.stdout.write(`  review list <list> --stage ID [--limit N] [--offset N]                      # records awaiting a stage verdict\n`);
  process.stdout.write(`  review approve <list> <record> --stage ID [--reason TEXT] [--set field=value] # approve a record at a review stage (alias: pass)\n`);
  process.stdout.write(`  review reject <list> <record> --stage ID --reason TEXT                      # reject a record at a review stage (alias: drop)\n`);
  process.stdout.write(`  review clear <list> <record> --stage ID                                     # clear a review verdict\n`);
  process.stdout.write(`  rejected sources <list>                                                     # rejection sources and counts\n`);
  process.stdout.write(`  rejected list <list> [--source ID] [--limit N] [--offset N]                 # rejected records, optionally filtered by source\n`);
  process.stdout.write(`  rejected restore <list> <record> [--reason TEXT]                            # restore a rejected record; reason required for gate/score rejects\n`);
  process.stdout.write(`  rejected restore <list> --gate ID [--where SQL] --reason TEXT               # clear automatic rejections without keep overrides\n`);
  process.stdout.write(`  pipeline show <list> [--format json|summary]\n`);
  process.stdout.write(`  pipeline report <list> [--json] [--run latest]\n`);
  process.stdout.write(`  route show <list> --date YYYY-MM-DD [--include enrichment,contacts,prior-touches]\n`);
  process.stdout.write(`  replies show <list> [--record ROW_ID] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--classification VALUE]\n`);
  process.stdout.write(`  ai-usage <list> [--step STEP_ID] [--record ROW_ID] [--period 7d] [--group-by step|record|run|period] [--format json|summary]\n`);
  process.stdout.write(`  usage <list> [--toolkit TOOLKIT] [--tool TOOL] [--step STEP_ID] [--record ROW_ID] [--period 7d] [--group-by toolkit|tool|step|record|period]\n`);
  process.stdout.write(`    NOTE: Agent-Outbound tracks AI usage only. Third-party tool costs are provider-billed and not visible here.\n`);
  process.stdout.write(`  config read <list>\n`);
  process.stdout.write(`  config update <list> [--file FILE | --yaml TEXT]\n`);
  process.stdout.write(`  config validate <list> [--file FILE]\n`);
  process.stdout.write(`  config diff <list> [--file FILE | --from-snapshot SNAPSHOT_ID]\n`);
  process.stdout.write(`  config author <list> --request TEXT [--force]\n`);
  process.stdout.write(`  config infer-deps <list> [--write]\n`);
  process.stdout.write(`  refresh-tools <list>\n`);
  process.stdout.write(`  source <list> [--limit N] [--more N] [--redensify] [--dry-run] [--sample N]\n  source <list> --members FILE --strategy ID [--members-sha256 SHA] [--dry-run]\n`);
  process.stdout.write(`  source-territory <list> <territoryId> [--r0 350] [--floor 60] [--dry-run] [--max-calls 400] [--concurrency 5]\n`);
  process.stdout.write(`  remove <list> --row ROW_ID\n`);
  process.stdout.write(`  remove <list> --where SQL\n`);
  process.stdout.write(`  remove <list> --keep-top N [--sort-by COLUMN]\n`);
  process.stdout.write(`  run <list> --until N ready --budget USD [--max-rows N] [--where SQL]\n`);
  process.stdout.write(`  run <list> --keep-alive --until N ready --until-total N --run-cap-usd USD [--wallet-interval SECONDS] [--max-rows N] [--where SQL]\n`);
  process.stdout.write(`  withdraw <list> --since-batch SEQ [--from-step ID] [--dry-run|--yes]\n`);
  process.stdout.write(`  release stage SHA --lanes LANE[,LANE] --stage-dir DIR [--max-chain-minutes 10]\n`);
  process.stdout.write(`  status <list> [--all] [--stages|--refusals|--spend|--wallets|--canary|--stalls|--yield|--supervisor|--acks|--full] [--stage ID] [--since 1h] [--as-of ISO] [--md|--json]\n`);
  process.stdout.write(`  canary list|show|review|resume|void <list> [SEQ] [--include-void] [--from-seq N --through-seq M] [--verdict pass|fail] [--note TEXT] [--decision TEXT] [--reviewer NAME]\n  canary show <list> SEQ [--json]\n`);
  process.stdout.write(`  canary baseline <list> [--legacy-ids FILE --through ISO]\n`);
  process.stdout.write(`  pipeline <list> [--where SQL] [--limit N] [--dry-run] [--sample N] [--concurrency N] [--rerun-step ID]\n`);
  process.stdout.write(`  score <list> [--where SQL] [--dry-run] [--sample N] [--force]\n`);
  process.stdout.write(`  generate <list> [--where SQL] [--step ID] [--dry-run] [--sample N] [--force]\n`);
  process.stdout.write(`  run <list> [--more N]\n`);
  process.stdout.write(`  launch draft <list> [--limit N] [--sequence NAME] [--dry-run] [--sample N]\n`);
  process.stdout.write(`  launch send <list> [--limit N] [--dry-run] [--sample N]\n`);
  process.stdout.write(`  followup send <list> [--limit N]\n`);
  process.stdout.write(`  sequence run <list> [--sequence NAME] [--dry-run] [--sample N]\n`);
  process.stdout.write(`  sequence run --all-lists [--sequence NAME] [--dry-run] [--sample N]\n`);
  process.stdout.write(`  sequence status <list>\n`);
  process.stdout.write(`  sequence list <list>                                                         # configured sequences / sub-pipelines\n`);
  process.stdout.write(`  sequence board <list> --sequence NAME [--limit N]                             # step buckets for a sequence\n`);
  process.stdout.write(`  manual list <list> [--type visit|mail|linkedin] [--limit N]                  # parked manual tasks\n`);
  process.stdout.write(`  manual complete <list> <record> --step STEP_ID [--note TEXT]                 # complete a manual task\n`);
  process.stdout.write(`  manual skip <list> <record> --step STEP_ID [--note TEXT]                     # skip a manual task\n`);
  process.stdout.write(`  stage-review list <list> [--status open|pending|all] [--limit N]              # pending stage reviews (LI/mail)\n`);
  process.stdout.write(`  stage-review authorize <list> <record> --stage STAGE --decision authorize|reject [--asset-version V] [--actor NAME] [--notes TEXT]\n`);
  process.stdout.write(`  stage-review reject <list> <record> --stage STAGE [--asset-version V] [--actor NAME] [--notes TEXT]\n`);
  process.stdout.write(`  stage-review reopen <list> <record> --stage STAGE [--asset-version V] [--actor NAME] [--notes TEXT]  # re-open a rejected review as pending\n`);
  process.stdout.write(`  call-board <list> [--capacity N] [--limit N]                                  # capacity-ranked human call board\n`);
  process.stdout.write(`  call-board claim <list> <record> [--owner NAME]\n`);
  process.stdout.write(`  call-board dispose <list> <record> --disposition D [--note TEXT]\n`);
  process.stdout.write(`  health <list> [--limit N]                                                      # integrity / orphan / visit-path health\n`);
  process.stdout.write(`  timeline <list> <record> [--limit N]                                           # account timeline\n`);
  process.stdout.write(`  decision <list> <record>                                                       # why treatment/priority/readiness\n`);
  process.stdout.write(`  metrics <list>                                                                 # commercial vs activity metrics\n`);
  process.stdout.write(`  audit export <list> [--record ID] [--limit N]                                   # transition_audit / stage_review JSON dump\n`);
  process.stdout.write(`  work-queues <list> [--queue NAME|all] [--limit N] [--offset N]                # operator work queues (repair/enrichment/…)\n`);
  process.stdout.write(`  queues <list> [--queue NAME|all]                                               # alias for work-queues\n`);
  process.stdout.write(`  dashboard [--list LIST | --all-lists] [--alerts]\n`);
  process.stdout.write(`  visits today [<list> | --all-lists] [--date YYYY-MM-DD]\n`);
  process.stdout.write(`  route plan <list> [--date YYYY-MM-DD]\n`);
  process.stdout.write(`  route show <list> --date YYYY-MM-DD [--include enrichment,contacts,prior-touches]\n`);
  process.stdout.write(`  drafts list <list> [--status pending_approval|ready|rejected|sent] [--step N]\n`);
  process.stdout.write(`  drafts show <list> --id DRAFT_ID\n`);
  process.stdout.write(`  drafts approve <list> --id DRAFT_ID | --all --where SQL\n`);
  process.stdout.write(`  drafts reject <list> --id DRAFT_ID [--reason TEXT]\n`);
  process.stdout.write(`  drafts edit <list> --id DRAFT_ID [--subject TEXT] [--body TEXT]\n`);
  process.stdout.write(`  drafts refresh <list> --id DRAFT_ID | --all                                  # re-queue diverged draft from current config\n`);
  process.stdout.write(`  assets list <list> [--label X] [--step ID] [--row ID] [--status S]\n`);
  process.stdout.write(`  assets show <list> <row_id> [--step ID]\n`);
  process.stdout.write(`  assets open <list> <row_id> --step ID\n`);
  process.stdout.write(`  templates list <list>\n`);
  process.stdout.write(`  templates show <list> --id TEMPLATE_ID\n`);
  process.stdout.write(`  templates create <list> --id TEMPLATE_ID [--channel CHANNEL] [--subject TEXT] [--body TEXT] [--variables JSON]\n`);
  process.stdout.write(`  templates update <list> --id TEMPLATE_ID [--subject TEXT] [--body TEXT] [--variables JSON] [--note TEXT]\n`);
  process.stdout.write(`  log <list> --prospect NAME --action ACTION [--note TEXT] [--transition STATE]\n`);
  process.stdout.write(`  record revert <list> <row_id> --step STEP_ID\n`);
  process.stdout.write(`  record revert-score <list> <row_id>\n`);
  process.stdout.write(`  record revert-sequence <list> <row_id> --to-step N\n`);
  process.stdout.write(`  snapshot create <list> [--label TEXT]\n`);
  process.stdout.write(`  snapshot list <list>\n`);
  process.stdout.write(`  snapshot restore <list> --id SNAPSHOT_ID\n`);
  process.stdout.write(`  snapshot delete <list> --id SNAPSHOT_ID\n`);
  process.stdout.write(`  suppress <list> --value VALUE [--type email|phone|domain] [--reason TEXT]\n`);
  process.stdout.write(`  forget <list> [--email EMAIL] [--phone PHONE]\n`);
  process.stdout.write(`  crm sync <list> [--limit N]\n`);
  process.stdout.write(`  duplicates list <list> [--status needs_review|confirmed] [--limit N]\n`);
  process.stdout.write(`  duplicates confirm <list> --row ROW_ID --canonical ROW_ID\n`);
  process.stdout.write(`  duplicates break <list> --row ROW_ID\n`);
  process.stdout.write(`  auth --list\n`);
  process.stdout.write(`  auth login                 # browser login for Composio OAuth\n`);
  process.stdout.write(`  auth <toolkit>              # prints the Composio dashboard URL for this toolkit\n`);
  process.stdout.write(`  serve <list> [--port N]\n`);
  process.stdout.write(`  view <list> [--port N] [--no-open] [--build]\n`);
  process.stdout.write(`  reconcile <list> [--stale-minutes N]\n`);
  process.stdout.write(`  watch <list> [--history]\n  watch <list> <condition> [--timeout 2h] [--interval 5s] [--code CODE] [--since ISO|1h] [--md|--json]\n`);
  process.stdout.write(`  kill\n`);
};

const isProcessAlive = (pid: number) => {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const getServePortForList = (list: string) => {
  if (!String(list || '').trim()) return null;
  let listDir = '';
  try {
    listDir = resolveListDir(list);
  } catch {
    return null;
  }

  const pidPath = getServePidPath(listDir);
  const portPath = getServePortPath(listDir);
  if (!existsSync(pidPath) || !existsSync(portPath)) return null;

  const pid = Number(String(readFileSync(pidPath, 'utf8') || '').trim());
  const port = Number(String(readFileSync(portPath, 'utf8') || '').trim());
  if (!isProcessAlive(pid) || !Number.isFinite(port) || port <= 0) return null;
  return port;
};

const callServeAction = async (action: string, payload: any, listForDiscovery = '') => {
  // Serve delegation is command execution: refuse unknown flags first.
  rejectUnknownFlags();
  const port = getServePortForList(listForDiscovery);
  if (!port) return null;

  try {
    const resp = await fetch(`http://127.0.0.1:${port}/v1/actions/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...(payload || {}),
        ...(cliState.globalIdemKey ? { idem_key: cliState.globalIdemKey } : {}),
      }),
    });
    if (!resp.ok) {
      throw new Error(`Serve mode is active for "${listForDiscovery}" on port ${port}, but action "${action}" failed with HTTP ${resp.status}.`);
    }
    const data = await resp.json();
    if (!data?.ok) {
      const message = String(data?.error?.message || `Serve mode is active for "${listForDiscovery}" on port ${port}, but action "${action}" returned an error.`);
      const error: any = new Error(message);
      if (data?.error?.code) error.code = data.error.code;
      if (data?.error?.retryable != null) error.retryable = Boolean(data.error.retryable);
      if (data?.error?.hint) error.hint = String(data.error.hint);
      if (data?.error?.fields && typeof data.error.fields === 'object') error.fields = data.error.fields;
      throw error;
    }
    return data.result;
  } catch (error) {
    throw new Error(String(error?.message || error));
  }
};

const run = async () => {
  const argv = [...args];
  activeArgv = argv;
  acceptedFlags.clear();
  const format = consumeFlag(argv, '--format', 'json');
  cliState.globalIdemKey = consumeFlag(argv, '--idem-key', '');
  if (format && format !== 'json' && format !== 'summary' && format !== 'markdown') {
    throw new Error(`Unsupported --format "${format}". Supported: json, summary, markdown.`);
  }
  const command = String(argv.shift() || '').trim();
  setResponseContext({ command, list: '' });

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  if (hasFlag(argv, '--help') || hasFlag(argv, '-h')) {
    const subcommand = String(argv.find((argument) => !argument.startsWith('-')) || '').trim();
    const target = subcommand ? `${command} ${subcommand}` : command;
    setResponseContext({ command: 'describe', list: '' });
    const described = describeCommand({ command: target });
    out()(described.count > 0 ? described : describeCommand({ command }));
    return;
  }

  // Command-path flag accounting (globals already consumed above).
  acceptedFlags.clear();

  if (command === 'onboard') {
    rejectUnknownFlags();
    await onboardCommand();
    return;
  }

  if (command === 'init') {
    const anthropicApiKeyFlag = consumeFlag(argv, '--anthropic-api-key', '');
    const deepinfraApiKeyFlag = consumeFlag(argv, '--deepinfra-api-key', '');
    const nonInteractive = hasFlag(argv, '--non-interactive');
    rejectUnknownFlags();

    const ciLike = Boolean(
      process.env.CI
      || process.env.GITHUB_ACTIONS
      || process.env.BUILDKITE
      || process.env.GITLAB_CI
    );
    const interactive = Boolean(process.stdin.isTTY && !nonInteractive && !ciLike);

    const say = (text: string) => process.stderr.write(`${text}\n`);
    const sayInline = (text: string) => process.stderr.write(text);

    const promptSecret = (label: string) => new Promise<string>((resolve) => {
      let muted = true;
      const out = new Writable({
        write(_chunk, _encoding, callback) {
          if (!muted) process.stderr.write(String(_chunk));
          callback();
        },
      });
      const rl = readline.createInterface({
        input: process.stdin,
        output: out as any,
        terminal: true,
      });
      process.stderr.write(`${label}: `);
      rl.question('', (answer) => {
        rl.close();
        muted = false;
        process.stderr.write('\n');
        resolve(String(answer || '').trim());
      });
    });

    const promptText = (label: string) => new Promise<string>((resolve) => {
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stderr,
        terminal: true,
      });
      rl.question(`${label}: `, (answer) => {
        rl.close();
        resolve(String(answer || '').trim());
      });
    });
    const promptYesNo = async (label: string, defaultYes = true) => {
      const suffix = defaultYes ? '[Y/n]' : '[y/N]';
      const answer = String(await promptText(`${label} ${suffix}`)).trim().toLowerCase();
      if (!answer) return defaultYes;
      return answer === 'y' || answer === 'yes';
    };

    // Step 1 — Composio
    say('');
    say('Step 1 of 2 — Composio');
    say('----------------------');
    say('Composio now uses browser OAuth. After init, run `agent-outbound auth login` to authenticate.');

    // Step 2 — LLM providers
    say('');
    say('Step 2 of 2 — LLM Providers');
    say('----------------------------');

    const existingAnthropic = String(getEnv('ANTHROPIC_API_KEY') || '').trim();
    const existingDeepinfra = String(getEnv('DEEPINFRA_API_KEY') || '').trim();
    let anthropicApiKey = String(anthropicApiKeyFlag || existingAnthropic).trim();
    let deepinfraApiKey = String(deepinfraApiKeyFlag || existingDeepinfra).trim();

    if (interactive && !anthropicApiKeyFlag && !anthropicApiKey) {
      const useAnthropic = await promptYesNo('Configure Anthropic?', Boolean(existingAnthropic));
      if (useAnthropic) {
        while (!anthropicApiKey) {
          anthropicApiKey = await promptSecret('Anthropic API key');
          if (!anthropicApiKey) say('Key is required.');
        }
      }
    }
    if (interactive && !deepinfraApiKeyFlag && !deepinfraApiKey) {
      const useDeepinfra = await promptYesNo('Configure DeepInfra?', Boolean(existingDeepinfra));
      if (useDeepinfra) {
        while (!deepinfraApiKey) {
          deepinfraApiKey = await promptSecret('DeepInfra API key');
          if (!deepinfraApiKey) say('Key is required.');
        }
      }
    }

    if (!anthropicApiKey && existingAnthropic && !anthropicApiKeyFlag) {
      anthropicApiKey = existingAnthropic;
      say('Anthropic API key: (already set)');
    }
    if (!deepinfraApiKey && existingDeepinfra && !deepinfraApiKeyFlag) {
      deepinfraApiKey = existingDeepinfra;
      say('DeepInfra API key: (already set)');
    }

    if (!anthropicApiKey && !deepinfraApiKey) {
      throw new Error('At least one LLM provider key is required (Anthropic and/or DeepInfra).');
    }

    let anthropicCheck: any = { ok: false, model_count: 0, models: [] };
    if (anthropicApiKey) {
      sayInline('Validating Anthropic key... ');
      anthropicCheck = await validateAnthropicKey(anthropicApiKey);
      if (!anthropicCheck.ok) {
        say('failed.');
        say(`Error: ${anthropicCheck.error}`);
        if (anthropicApiKeyFlag || !deepinfraApiKey) {
          throw new Error('Anthropic key validation failed. Check the key and re-run `agent-outbound init`.');
        }
        say('Continuing with DeepInfra only.');
        anthropicApiKey = '';
      } else {
        say(`ok. (${anthropicCheck.model_count} models available)`);
      }
    }

    let deepinfraSelectedModels: string[] = [];
    if (deepinfraApiKey) {
      sayInline('Validating DeepInfra key... ');
      const deepinfraCheck = await listDeepInfraModels(deepinfraApiKey);
      if (!deepinfraCheck.ok) {
        say('failed.');
        say(`Error: ${deepinfraCheck.error}`);
        if (deepinfraApiKeyFlag || !anthropicApiKey) {
          throw new Error('DeepInfra key validation failed. Check the key and re-run `agent-outbound init`.');
        }
        say('Continuing with Anthropic only.');
        deepinfraApiKey = '';
      } else {
        say(`ok. (${deepinfraCheck.models.length} models available)`);

        const available = new Set(deepinfraCheck.models);
        const recommended = DEEPINFRA_RECOMMENDED_MODELS.filter((id) => available.has(id));
        const preselected = recommended;
        if (interactive) {
          say('');
          say('DeepInfra recommended models:');
          recommended.forEach((modelId, index) => {
            say(`  ${index + 1}. ${modelId}`);
          });
          const selectedIdxRaw = await promptText('Select recommended models (comma-separated numbers, blank for all recommended)');
          const selectedIndexes = selectedIdxRaw
            ? selectedIdxRaw.split(',').map((item) => Number(String(item || '').trim())).filter((n) => Number.isFinite(n) && n >= 1 && n <= recommended.length)
            : [];
          deepinfraSelectedModels = selectedIndexes.length > 0
            ? selectedIndexes.map((n) => recommended[n - 1]).filter(Boolean)
            : preselected;

          const extraRaw = await promptText('Additional DeepInfra model IDs (one per line, blank to skip)');
          const extras = extraRaw.split('\n').map((line) => String(line || '').trim()).filter(Boolean);
          for (const extra of extras) {
            if (!available.has(extra)) {
              throw new Error(`DeepInfra model not found during init: ${extra}`);
            }
            deepinfraSelectedModels.push(extra);
          }
        } else {
          deepinfraSelectedModels = preselected;
        }
        deepinfraSelectedModels = [...new Set(deepinfraSelectedModels)];
      }
    }

    // Persist and summarize
    const result = await initCommand({
      anthropicApiKey,
      deepinfraApiKey,
      deepinfraModels: deepinfraSelectedModels,
      keepExistingDeepinfra: deepinfraSelectedModels.length === 0,
    });

    say('');
    say('Setup complete.');
    say(`Env: ${result.env_path}`);
    say('');
    out()(result);

    say('');
    say('Next:');
    say('  agent-outbound auth login               # authenticate Composio');
    say('  agent-outbound list create <name>       # start a new list');
    say('  agent-outbound source <list> --limit 20 # source your first records');
    say('  agent-outbound --help                   # all commands');
    return;
  }

  if (command === 'list') {
    const sub = String(argv.shift() || '').trim();
    if (sub === 'create') {
      const list = String(argv.shift() || '');
      const description = consumeFlag(argv, '--description', '');
      const delegated = await callServeAction('list_create', { list, description }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(await listCreateCommand({ list, description }));
      return;
    }
    if (sub === 'info') {
      const list = String(argv.shift() || '');
      const delegated = await callServeAction('list_info', { list }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(listInfoCommand({ list }));
      return;
    }
    throw new Error(`Unknown list subcommand: ${sub}`);
  }

  if (command === 'lists') {
    setResponseContext({ command: 'lists', list: '' });
    const delegated = await callServeAction('lists', {}, '.');
    if (delegated) {
      out()(delegated);
      return;
    }
    out()(listsCommand());
    return;
  }

  if (command === 'models') {
    const provider = consumeFlag(argv, '--provider', '');
    const search = consumeFlag(argv, '--search', '');
    const nextTok = String(argv[0] || '').trim();
    // Do not shift flag tokens as a subcommand — leftover-flag rejection handles them.
    const sub = !nextTok || isFlagToken(nextTok) ? '' : String(argv.shift() || '').trim();
    if (!sub) {
      setResponseContext({ command: 'models', list: '' });
      out()(modelsListCommand({ provider, search }));
      return;
    }
    if (sub === 'add') {
      const model = String(argv.shift() || '').trim();
      setResponseContext({ command: 'models add', list: '' });
      out()(await modelsAddCommand({ model }));
      return;
    }
    if (sub === 'remove') {
      const model = String(argv.shift() || '').trim();
      setResponseContext({ command: 'models remove', list: '' });
      out()(modelsRemoveCommand({ model }));
      return;
    }
    if (sub === 'refresh') {
      setResponseContext({ command: 'models refresh', list: '' });
      rejectUnknownFlags();
      const ciLike = Boolean(
        process.env.CI
        || process.env.GITHUB_ACTIONS
        || process.env.BUILDKITE
        || process.env.GITLAB_CI
      );
      const interactive = Boolean(process.stdin.isTTY && !ciLike);
      if (interactive) {
        const deepinfraKey = String(getEnv('DEEPINFRA_API_KEY') || '').trim();
        if (deepinfraKey) {
          const listed = await listDeepInfraModels(deepinfraKey);
          if (listed.ok) {
            const available = new Set(listed.models || []);
            const current = new Set(modelsListCommand({ provider: 'deepinfra' }).models.map((row: any) => String(row?.model_id || '')));
            const recommended = DEEPINFRA_RECOMMENDED_MODELS.filter((id) => available.has(id));
            process.stderr.write('\nDeepInfra recommended models (current picks marked with *):\n');
            recommended.forEach((id, idx) => {
              const marker = current.has(id) ? '*' : ' ';
              process.stderr.write(`  ${idx + 1}. [${marker}] ${id}\n`);
            });
            const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
            const selectedRaw = await new Promise<string>((resolve) => {
              rl.question('Select recommended models (comma-separated numbers, blank keeps current): ', (answer) => resolve(String(answer || '').trim()));
            });
            const extraRaw = await new Promise<string>((resolve) => {
              rl.question('Additional DeepInfra model IDs (comma-separated, blank to skip): ', (answer) => resolve(String(answer || '').trim()));
            });
            rl.close();

            const selectedIndexes = selectedRaw
              ? selectedRaw.split(',').map((item) => Number(String(item || '').trim())).filter((n) => Number.isFinite(n) && n >= 1 && n <= recommended.length)
              : [];
            const selectedRecommended = selectedIndexes.length > 0
              ? selectedIndexes.map((n) => recommended[n - 1]).filter(Boolean)
              : Array.from(current).filter((id) => available.has(id));
            const extraModels = extraRaw
              ? extraRaw.split(',').map((item) => String(item || '').trim()).filter(Boolean)
              : [];
            const nextModels = [...new Set([...selectedRecommended, ...extraModels])];
            for (const modelId of nextModels) {
              if (!available.has(modelId)) {
                throw new Error(`DeepInfra model not found: ${modelId}`);
              }
            }
            out()(await modelsRefreshCommand({ deepinfraModels: nextModels, keepExistingDeepinfra: false }));
            return;
          }
        }
      }
      out()(await modelsRefreshCommand({ keepExistingDeepinfra: true }));
      return;
    }
    throw new Error(`Unknown models subcommand: ${sub}`);
  }

  if (command === 'mcp') {
    const sub = String(argv.shift() || '').trim();
    const list = String(argv.shift() || '');
    setResponseContext({ command: `mcp ${sub}`, list });

    if (sub === 'list') {
      out()(mcpListCommand({ list }));
      return;
    }
    if (sub === 'add') {
      const name = consumeFlag(argv, '--name', '');
      const type = consumeFlag(argv, '--type', '');
      const commandName = consumeFlag(argv, '--command', '');
      const commandArgs = consumeFlag(argv, '--args', '');
      const env = consumeFlags(argv, '--env');
      const cwd = consumeFlag(argv, '--cwd', '');
      const toolsFile = consumeFlag(argv, '--tools-file', '');
      out()(mcpAddCommand({
        list,
        name,
        type,
        command: commandName,
        args: commandArgs,
        env,
        cwd,
        toolsFile,
      }));
      return;
    }
    if (sub === 'remove') {
      const name = consumeFlag(argv, '--name', '');
      out()(mcpRemoveCommand({ list, name }));
      return;
    }
    if (sub === 'test') {
      const name = consumeFlag(argv, '--name', '');
      out()(await mcpTestCommand({ list, name }));
      return;
    }
    throw new Error(`Unknown mcp subcommand: ${sub}`);
  }

  if (command === 'mailboxes') {
    const sub = String(argv.shift() || '').trim();
    const list = String(argv.shift() || '');
    setResponseContext({ command: `mailboxes ${sub}`, list });
    if (sub === 'list') {
      out()(mailboxesListCommand({ list }));
      return;
    }
    const mailboxId = consumeFlag(argv, '--id', '');
    if (sub === 'show') {
      out()(mailboxesShowCommand({ list, mailboxId }));
      return;
    }
    if (sub === 'test') {
      const to = consumeFlag(argv, '--to', '');
      if (!to) throw new Error('mailboxes test requires --to EMAIL.');
      out()(await mailboxesTestCommand({ list, mailboxId, to }));
      return;
    }
    throw new Error(`Unknown mailboxes subcommand: ${sub}`);
  }

  if (command === 'inbound') {
    const sub = String(argv.shift() || '').trim();
    const list = String(argv.shift() || '');
    setResponseContext({ command: `inbound ${sub}`, list });
    if (sub === 'list') {
      const status = consumeFlag(argv, '--status', '');
      const classification = consumeFlag(argv, '--classification', '');
      const limit = toNumber(consumeFlag(argv, '--limit', '100'), 100);
      out()(inboundListCommand({ list, status, classification, limit }));
      return;
    }
    if (sub === 'poll') {
      out()(await inboundPollCommand({ list }));
      return;
    }
    if (sub === 'resolve') {
      const inboundMessageId = consumeFlag(argv, '--message', '');
      const recordId = consumeFlag(argv, '--record', '') || consumeFlag(argv, '--row', '');
      if (!inboundMessageId || !recordId) throw new Error('inbound resolve requires --message and --record.');
      out()(inboundResolveCommand({ list, inboundMessageId, recordId }));
      return;
    }
    throw new Error(`Unknown inbound subcommand: ${sub}`);
  }

  if (command === 'budget') {
    const sub = String(argv.shift() || '').trim();
    const list = String(argv.shift() || '');
    setResponseContext({ command: `budget ${sub}`, list });
    if (sub === 'live') {
      const limit = toNumber(consumeFlag(argv, '--limit', '100'), 100);
      out()(liveInteractionBudgetCommand({ list, limit }));
      return;
    }
    throw new Error(`Unknown budget subcommand: ${sub}`);
  }

  if (command === 'describe') {
    const targetCommand = consumeFlag(argv, '--command', '');
    setResponseContext({ command: 'describe', list: '' });
    out()(describeCommand({ command: targetCommand }));
    return;
  }

  if (command === 'context') {
    const configuredList = consumeFlag(argv, '--list', '');
    const list = configuredList || String(argv.shift() || '');
    if (!list) throw new Error('context requires --list LIST.');
    hasFlag(argv, '--json');
    setResponseContext({ command: 'context', list });
    out()(contextCommand({ list }));
    return;
  }

  if (command === 'pending') {
    const sub = String(argv[0] || '').trim();
    if (['show', 'claim', 'release', 'resolve', 'dismiss', 'snooze'].includes(sub)) {
      argv.shift();
      const pendingId = String(argv.shift() || '');
      const list = consumeFlag(argv, '--list', '');
      hasFlag(argv, '--json');
      setResponseContext({ command: `pending ${sub}`, list });
      if (sub === 'show') {
        out()(pendingShowCommand({ list, pendingId }));
        return;
      }
      const owner = consumeFlag(argv, '--owner', '');
      const reason = consumeFlag(argv, '--reason', '');
      const until = consumeFlag(argv, '--until', '');
      const taskId = consumeFlag(argv, '--task-id', '');
      const leaseMinutes = toNumber(consumeFlag(argv, '--lease-minutes', '60'), 60);
      const evidenceJson = consumeFlag(argv, '--evidence-json', '');
      const actionsJson = consumeFlag(argv, '--actions-json', '');
      out()(pendingActionCommand({
        list,
        pendingId,
        action: sub as 'claim' | 'release' | 'resolve' | 'dismiss' | 'snooze',
        owner,
        reason,
        until,
        taskId,
        leaseMinutes,
        idemKey: cliState.globalIdemKey,
        evidenceJson,
        actionsJson,
      }));
      return;
    }
    const allLists = hasFlag(argv, '--all-lists');
    const summary = hasFlag(argv, '--summary');
    hasFlag(argv, '--json');
    const list = consumeFlag(argv, '--list', '');
    const kind = consumeFlag(argv, '--kind', '');
    const priority = consumeFlag(argv, '--priority', '');
    const status = consumeFlag(argv, '--status', '');
    setResponseContext({ command: 'pending', list });
    out()(pendingListCommand({ list, allLists, kind, priority, status, summary }));
    return;
  }

  if (command === 'events' || command === 'operations') {
    const action = String(argv.shift() || '');
    const list = String(argv.shift() || '');
    const file = consumeFlag(argv, '--file', '');
    const source = consumeFlag(argv, '--source', '');
    const id = consumeFlag(argv, '--id', '');
    const recordId = consumeFlag(argv, '--row', '');
    const status = consumeFlag(argv, '--status', '');
    setResponseContext({ command: `${command} ${action}`, list });
    out()(externalCommand({ list, group: command, action, file, source, id, recordId, status }));
    return;
  }

  if (command === 'turns') {
    const list = String(argv.shift() || '');
    const recordId = consumeFlag(argv, '--record', '');
    const blockId = consumeFlag(argv, '--block', '');
    setResponseContext({ command: 'turns', list });
    out()(turnsCommand({ list, recordId, blockId }));
    return;
  }

  if (command === 'monitor') {
    const allLists = hasFlag(argv, '--all-lists');
    const once = hasFlag(argv, '--once');
    const configuredList = consumeFlag(argv, '--list', '');
    const list = configuredList || String(argv.shift() || '');
    const intervalSeconds = toNumber(consumeFlag(argv, '--interval-seconds', '15'), 15);
    setResponseContext({ command: 'monitor', list });
    out()(await monitorCommand({ list, allLists, intervalSeconds, once }));
    return;
  }

  if (command === 'attio-domains') {
    const out = consumeFlag(argv, '--out', 'contacted-domains.txt');
    const list = consumeFlag(argv, '--list', '');
    setResponseContext({ command: 'attio-domains', list });
    out()(await attioDomainsCommand({ out, list }));
    return;
  }

  if (command === 'query') {
    const list = String(argv.shift() || '');
    const sql = consumeFlag(argv, '--sql', '');
    const cursor = consumeFlag(argv, '--cursor', '');
    const limit = toNumber(consumeFlag(argv, '--limit', '500'), 500);
    const timeoutMs = toNumber(consumeFlag(argv, '--timeout-ms', '4000'), 4000);
    setResponseContext({ command: 'query', list });
    const delegated = await callServeAction('query', { list, sql, cursor, limit, timeoutMs }, list);
    if (delegated) {
      out()(delegated);
      return;
    }
    out()(queryCommand({ list, sql, cursor, limit, timeoutMs }));
    return;
  }

  if (command === 'schema') {
    const list = String(argv.shift() || '');
    const table = consumeFlag(argv, '--table', '');
    setResponseContext({ command: 'schema', list });
    const delegated = await callServeAction('schema', { list, table, format }, list);
    if (delegated) {
      out()(delegated);
      return;
    }
    out()(schemaCommand({ list, table, format }));
    return;
  }

  if (command === 'export') {
    const list = String(argv.shift() || '');
    const toFile = consumeFlag(argv, '--to', '');
    const select = consumeFlag(argv, '--select', '');
    const where = consumeFlag(argv, '--where', '');
    setResponseContext({ command: 'export', list });
    const delegated = await callServeAction('export', {
      list,
      toFile,
      select,
      where,
      format,
    }, list);
    if (delegated) {
      out()(delegated);
      return;
    }
    out()(await exportCommand({ list, toFile, select, where, format }));
    return;
  }

  if (command === 'views') {
    const sub = String(argv.shift() || '').trim();
    if (sub !== 'save') throw new Error(`Unknown views subcommand: ${sub}`);
    const list = String(argv.shift() || '');
    const name = consumeFlag(argv, '--name', '');
    const select = consumeFlag(argv, '--select', '');
    const where = consumeFlag(argv, '--where', '');
    setResponseContext({ command: 'views save', list });
    const delegated = await callServeAction('views_save', { list, name, select, where }, list);
    if (delegated) {
      out()(delegated);
      return;
    }
    out()(viewsSaveCommand({ list, name, select, where }));
    return;
  }

  if (command === 'override') {
    const sub = String(argv.shift() || '').trim();
    if (sub === 'keep') {
      const list = String(argv.shift() || '');
      const ref = String(argv.shift() || '');
      const allGates = hasFlag(argv, '--all-gates');
      const step = consumeFlag(argv, '--step', '');
      const reason = consumeFlag(argv, '--reason', '');
      setResponseContext({ command: 'override keep', list });
      out()(overrideKeepCommand({ list, ref, step, allGates, reason }));
      return;
    }
    if (sub === 'drop') {
      const list = String(argv.shift() || '');
      const ref = String(argv.shift() || '');
      const reason = consumeFlag(argv, '--reason', '');
      setResponseContext({ command: 'override drop', list });
      out()(overrideDropCommand({ list, ref, reason }));
      return;
    }
    if (sub === 'clear') {
      const list = String(argv.shift() || '');
      const ref = String(argv.shift() || '');
      const hasStep = argv.indexOf('--step') >= 0;
      const step = consumeFlag(argv, '--step', '');
      setResponseContext({ command: 'override clear', list });
      out()(overrideClearCommand({ list, ref, step: hasStep ? step : null }));
      return;
    }
    if (sub === 'list') {
      const list = String(argv.shift() || '');
      setResponseContext({ command: 'override list', list });
      out()(overrideListCommand({ list }));
      return;
    }
    if (sub === 'show') {
      const list = String(argv.shift() || '');
      const ref = String(argv.shift() || '');
      setResponseContext({ command: 'override show', list });
      out()(overrideShowCommand({ list, ref }));
      return;
    }
    throw new Error(`Unknown override subcommand: ${sub}`);
  }

  if (command === 'review') {
    const sub = String(argv.shift() || '').trim();
    if (sub === 'stages') {
      const list = String(argv.shift() || '');
      setResponseContext({ command: 'review stages', list });
      out()(reviewStagesCommand({ list }));
      return;
    }
    if (sub === 'list') {
      const list = String(argv.shift() || '');
      const stage = consumeFlag(argv, '--stage', '');
      const limit = toNumber(consumeFlag(argv, '--limit', '100'), 100);
      const offset = toNumber(consumeFlag(argv, '--offset', '0'), 0);
      setResponseContext({ command: 'review list', list });
      out()(reviewListCommand({ list, stage, limit, offset }));
      return;
    }
    if (sub === 'approve' || sub === 'pass') {
      const list = String(argv.shift() || '');
      const ref = String(argv.shift() || '');
      const stage = consumeFlag(argv, '--stage', '');
      const reason = consumeFlag(argv, '--reason', '');
      const edits = Object.fromEntries(consumeFlags(argv, '--set').map((entry) => {
        const index = entry.indexOf('=');
        if (index <= 0) throw new Error('--set must use field=value.');
        return [entry.slice(0, index), entry.slice(index + 1)];
      }));
      setResponseContext({ command: `review ${sub}`, list });
      out()(reviewPassCommand({ list, ref, stage, reason, edits }));
      return;
    }
    if (sub === 'reject' || sub === 'drop') {
      const list = String(argv.shift() || '');
      const ref = String(argv.shift() || '');
      const stage = consumeFlag(argv, '--stage', '');
      const reason = consumeFlag(argv, '--reason', '');
      setResponseContext({ command: `review ${sub}`, list });
      out()(reviewDropCommand({ list, ref, stage, reason }));
      return;
    }
    if (sub === 'clear') {
      const list = String(argv.shift() || '');
      const ref = String(argv.shift() || '');
      const stage = consumeFlag(argv, '--stage', '');
      setResponseContext({ command: 'review clear', list });
      out()(reviewClearCommand({ list, ref, stage }));
      return;
    }
    throw new Error(`Unknown review subcommand: ${sub}`);
  }

  if (command === 'rejected') {
    const sub = String(argv.shift() || '').trim();
    if (sub === 'sources') {
      const list = String(argv.shift() || '');
      setResponseContext({ command: 'rejected sources', list });
      out()(rejectedSourcesCommand({ list }));
      return;
    }
    if (sub === 'list') {
      const list = String(argv.shift() || '');
      const source = consumeFlag(argv, '--source', '');
      const limit = toNumber(consumeFlag(argv, '--limit', '100'), 100);
      const offset = toNumber(consumeFlag(argv, '--offset', '0'), 0);
      setResponseContext({ command: 'rejected list', list });
      out()(rejectedListCommand({ list, source, limit, offset }));
      return;
    }
    if (sub === 'restore') {
      const list = String(argv.shift() || '');
      const ref = String(argv[0] || '').startsWith('--') ? '' : String(argv.shift() || '');
      const reason = consumeFlag(argv, '--reason', '');
      const gate = consumeFlag(argv, '--gate', '');
      const where = consumeFlag(argv, '--where', '');
      setResponseContext({ command: 'rejected restore', list });
      if (gate) {
        out()(rejectedRestoreGateCommand({ list, gate, where, reason }));
        return;
      }
      out()(rejectedRestoreCommand({ list, ref, reason }));
      return;
    }
    throw new Error(`Unknown rejected subcommand: ${sub}`);
  }

  if (command === 'record') {
    const sub = String(argv.shift() || '').trim();
    if (sub === 'show') {
      const list = String(argv.shift() || '');
      const rowId = String(argv.shift() || '');
      const include = consumeFlag(argv, '--include', '');
      setResponseContext({ command: 'record show', list });
      const delegated = await callServeAction('record_show', { list, rowId, include }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(recordShowCommand({ list, rowId, include }));
      return;
    }
    if (sub === 'revert') {
      const list = String(argv.shift() || '');
      const rowId = String(argv.shift() || '');
      const stepId = consumeFlag(argv, '--step', '');
      setResponseContext({ command: 'record revert', list });
      const delegated = await callServeAction('record_revert', { list, rowId, stepId }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(recordRevertStepCommand({ list, rowId, stepId }));
      return;
    }
    if (sub === 'revert-score') {
      const list = String(argv.shift() || '');
      const rowId = String(argv.shift() || '');
      setResponseContext({ command: 'record revert-score', list });
      const delegated = await callServeAction('record_revert_score', { list, rowId }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(recordRevertScoreCommand({ list, rowId }));
      return;
    }
    if (sub === 'revert-sequence') {
      const list = String(argv.shift() || '');
      const rowId = String(argv.shift() || '');
      const toStep = toNumber(consumeFlag(argv, '--to-step', '1'), 1);
      setResponseContext({ command: 'record revert-sequence', list });
      const delegated = await callServeAction('record_revert_sequence', { list, rowId, toStep }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(recordRevertSequenceCommand({ list, rowId, toStep }));
      return;
    }
    throw new Error(`Unknown record subcommand: ${sub}`);
  }

  if (command === 'records') {
    const sub = String(argv.shift() || '').trim();
    if (sub !== 'reevaluate') throw new Error(`Unknown records subcommand: ${sub}`);
    const list = String(argv.shift() || '');
    const what = consumeFlag(argv, '--what', '');
    const where = consumeFlag(argv, '--where', '');
    const limit = toNumber(consumeFlag(argv, '--limit', '0'), 0);
    const dryRun = hasFlag(argv, '--dry-run');
    const apply = hasFlag(argv, '--apply');
    const declaredPhoneSourceKind = consumeFlag(argv, '--declare-phone-source-kind', '');
    setResponseContext({ command: 'records reevaluate', list });
    out()(recordsReevaluateCommand({
      list, what, where, limit, dryRun, apply, declaredPhoneSourceKind,
    }));
    return;
  }

  if (command === 'lead') {
    const sub = String(argv.shift() || '').trim();
    if (sub === 'add') {
      const list = String(argv.shift() || '');
      const name = consumeFlag(argv, '--name', '');
      const near = consumeFlag(argv, '--near', '');
      const query = consumeFlag(argv, '--query', '');
      const runLead = hasFlag(argv, '--run');
      const dryRun = hasFlag(argv, '--dry-run');
      const max = toNumber(consumeFlag(argv, '--max', '5'), 5);
      setResponseContext({ command: 'lead add', list });
      out()(await leadAddCommand({
        list, name, near, query, run: runLead, dryRun, max,
      }));
      return;
    }
    if (sub === 'set') {
      const list = String(argv.shift() || '');
      // Bulk form: `lead set <list> --file rows.jsonl` has no positional ref.
      const file = consumeFlag(argv, '--file', '');
      const createdBy = consumeFlag(argv, '--by', '');
      setResponseContext({ command: 'lead set', list });
      if (file) {
        out()(leadSetCommand({ list, ref: '', field: '', value: '', createdBy, file }));
        return;
      }
      const ref = String(argv.shift() || '');
      const field = consumeFlag(argv, '--field', '');
      const value = consumeFlag(argv, '--value', '');
      const reason = consumeFlag(argv, '--reason', '');
      out()(leadSetCommand({ list, ref, field, value, reason, createdBy }));
      return;
    }
    if (sub === 'unset') {
      const list = String(argv.shift() || '');
      const ref = String(argv.shift() || '');
      const field = consumeFlag(argv, '--field', '');
      const clearedBy = consumeFlag(argv, '--by', '');
      setResponseContext({ command: 'lead unset', list });
      out()(leadUnsetCommand({ list, ref, field: field || null, clearedBy }));
      return;
    }
    if (sub === 'overrides') {
      const list = String(argv.shift() || '');
      const ref = String(argv.shift() || '');
      setResponseContext({ command: 'lead overrides', list });
      out()(leadOverridesCommand({ list, ref }));
      return;
    }
    throw new Error(`Unknown lead subcommand: ${sub}`);
  }

  if (command === 'interaction') {
    const sub = String(argv.shift() || '').trim();
    if (sub === 'add') {
      const list = String(argv.shift() || '');
      const ref = String(argv.shift() || '');
      setResponseContext({ command: 'interaction add', list });
      out()(interactionAddCommand({
        list,
        ref,
        kind: consumeFlag(argv, '--kind', 'note'),
        summary: consumeFlag(argv, '--summary', ''),
        body: consumeFlag(argv, '--body', ''),
        objections: consumeFlag(argv, '--objections', ''),
        contact: consumeFlag(argv, '--contact', ''),
        followUp: consumeFlag(argv, '--follow-up', ''),
        followUpNote: consumeFlag(argv, '--follow-up-note', ''),
        occurredAt: consumeFlag(argv, '--occurred-at', ''),
        createdBy: consumeFlag(argv, '--by', ''),
      }));
      return;
    }
    if (sub === 'list') {
      const list = String(argv.shift() || '');
      const ref = String(argv[0] || '').startsWith('--') ? '' : String(argv.shift() || '');
      setResponseContext({ command: 'interaction list', list });
      out()(interactionListCommand({
        list,
        ref,
        kind: consumeFlag(argv, '--kind', ''),
        due: hasFlag(argv, '--due'),
        overdue: hasFlag(argv, '--overdue'),
      }));
      return;
    }
    if (sub === 'show') {
      const list = String(argv.shift() || '');
      const interactionId = String(argv.shift() || '');
      setResponseContext({ command: 'interaction show', list });
      out()(interactionShowCommand({ list, interactionId }));
      return;
    }
    if (sub === 'edit') {
      const list = String(argv.shift() || '');
      const interactionId = String(argv.shift() || '');
      const patch = Object.fromEntries([
        ['kind', consumeFlag(argv, '--kind', undefined as any)],
        ['summary', consumeFlag(argv, '--summary', undefined as any)],
        ['body', consumeFlag(argv, '--body', undefined as any)],
        ['objections', consumeFlag(argv, '--objections', undefined as any)],
        ['contact', consumeFlag(argv, '--contact', undefined as any)],
        ['follow_up_at', consumeFlag(argv, '--follow-up', undefined as any)],
        ['follow_up_note', consumeFlag(argv, '--follow-up-note', undefined as any)],
        ['occurred_at', consumeFlag(argv, '--occurred-at', undefined as any)],
      ].filter(([, value]) => value !== undefined && value !== ''));
      setResponseContext({ command: 'interaction edit', list });
      out()(interactionEditCommand({ list, interactionId, patch }));
      return;
    }
    if (sub === 'done') {
      const list = String(argv.shift() || '');
      const interactionId = String(argv.shift() || '');
      setResponseContext({ command: 'interaction done', list });
      const doneNote = consumeFlag(argv, '--note', '');
      out()(interactionDoneCommand({ list, interactionId, note: doneNote }));
      return;
    }
    if (sub === 'remove') {
      const list = String(argv.shift() || '');
      const interactionId = String(argv.shift() || '');
      setResponseContext({ command: 'interaction remove', list });
      out()(interactionRemoveCommand({ list, interactionId }));
      return;
    }
    throw new Error(`Unknown interaction subcommand: ${sub}`);
  }

  if (command === 'followups') {
    const list = String(argv.shift() || '');
    setResponseContext({ command: 'followups', list });
    const dueBy = consumeFlag(argv, '--due-by', '');
    out()(followupsCommand({ list, dueBy }));
    return;
  }

  if (command === 'brief') {
    if (String(argv[0] || '').trim() === 'show') {
      argv.shift();
      const list = String(argv.shift() || '');
      const ref = String(argv.shift() || '');
      setResponseContext({ command: 'brief show', list });
      out()(briefShowCommand({ list, ref }));
      return;
    }
    const list = String(argv.shift() || '');
    setResponseContext({ command: 'brief', list });
    out()(await briefCommand({
      list,
      where: consumeFlag(argv, '--where', ''),
      limit: toNumber(consumeFlag(argv, '--limit', '0'), 0),
      force: hasFlag(argv, '--force'),
    }));
    return;
  }

  if (command === 'automations') {
    if (String(argv[0] || '').trim() === 'show') {
      argv.shift();
      const list = String(argv.shift() || '');
      const ref = String(argv.shift() || '');
      setResponseContext({ command: 'automations show', list });
      out()(automationsShowCommand({ list, ref }));
      return;
    }
    const list = String(argv.shift() || '');
    setResponseContext({ command: 'automations', list });
    out()(await automationsCommand({
      list,
      where: consumeFlag(argv, '--where', ''),
      limit: toNumber(consumeFlag(argv, '--limit', '0'), 0),
      force: hasFlag(argv, '--force'),
    }));
    return;
  }

  if (command === 'territories') {
    const sub = String(argv.shift() || '').trim();
    const list = String(argv.shift() || '');
    setResponseContext({ command: `territories ${sub}`, list });
    if (sub === 'list') {
      out()(territoriesListCommand({ list }));
      return;
    }
    if (sub === 'assign') {
      out()(territoriesAssignCommand({ list }));
      return;
    }
    if (sub === 'note') {
      const territoryId = String(argv.shift() || '');
      out()(territoriesNoteCommand({
        list,
        territoryId,
        body: consumeFlag(argv, '--body', ''),
        by: consumeFlag(argv, '--by', ''),
      }));
      return;
    }
    if (sub === 'show') {
      const territoryId = String(argv.shift() || '');
      out()(territoriesShowCommand({ list, territoryId }));
      return;
    }
    throw new Error(`Unknown territories subcommand: ${sub}`);
  }

  if (command === 'purge') {
    const list = String(argv.shift() || '');
    setResponseContext({ command: 'purge', list });
    const purgeDryRun = hasFlag(argv, '--dry-run');
    out()(await purgeCommand({ list, dryRun: purgeDryRun }));
    return;
  }

  if (command === 'pipeline' && String(argv[0] || '').trim() === 'show') {
    argv.shift();
    const list = String(argv.shift() || '');
    setResponseContext({ command: 'pipeline show', list });
    const delegated = await callServeAction('pipeline_show', { list }, list);
    const result = delegated || pipelineShowCommand({ list });
    if (format === 'summary') {
      out()(successEnvelope({
        command: 'pipeline show',
        list,
        result,
        summary: String(result?.summary || ''),
      }));
      return;
    }
    out()(result);
    return;
  }

  if (command === 'pipeline' && String(argv[0] || '').trim() === 'report') {
    argv.shift();
    const list = String(argv.shift() || '');
    const json = hasFlag(argv, '--json');
    const run = consumeFlag(argv, '--run', 'latest');
    setResponseContext({ command: 'pipeline report', list });
    const result = pipelineReportCommand({ list, run });
    if (json) {
      out()(result);
      return;
    }
    rejectUnknownFlags();
    process.stdout.write(`${String(result?.summary || '')}\n`);
    return;
  }

  if (command === 'replies') {
    const sub = String(argv.shift() || '').trim();
    if (sub !== 'show') throw new Error(`Unknown replies subcommand: ${sub}`);
    const list = String(argv.shift() || '');
    const recordId = consumeFlag(argv, '--record', '');
    const since = consumeFlag(argv, '--since', '');
    const until = consumeFlag(argv, '--until', '');
    const classification = consumeFlag(argv, '--classification', '');
    const cursor = consumeFlag(argv, '--cursor', '');
    const limit = toNumber(consumeFlag(argv, '--limit', '100'), 100);
    setResponseContext({ command: 'replies show', list });
    const delegated = await callServeAction('replies_show', {
      list, recordId, since, until, classification, cursor, limit,
    }, list);
    if (delegated) {
      out()(delegated);
      return;
    }
    out()(repliesShowCommand({
      list, recordId, since, until, classification, cursor, limit,
    }));
    return;
  }

  if (command === 'drafts') {
    const sub = String(argv.shift() || '').trim();
    if (sub === 'list') {
      const list = String(argv.shift() || '');
      const status = consumeFlag(argv, '--status', '');
      const step = toNumber(consumeFlag(argv, '--step', '0'), 0);
      const cursor = consumeFlag(argv, '--cursor', '');
      const limit = toNumber(consumeFlag(argv, '--limit', '100'), 100);
      setResponseContext({ command: 'drafts list', list });
      const delegated = await callServeAction('drafts_list', { list, status, step, cursor, limit }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(draftsListCommand({ list, status, step, cursor, limit }));
      return;
    }
    if (sub === 'show') {
      const list = String(argv.shift() || '');
      const draftId = consumeFlag(argv, '--id', '');
      setResponseContext({ command: 'drafts show', list });
      const delegated = await callServeAction('drafts_show', { list, draftId }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(draftsShowCommand({ list, draftId }));
      return;
    }
    if (sub === 'approve') {
      const list = String(argv.shift() || '');
      const draftId = consumeFlag(argv, '--id', '');
      const all = hasFlag(argv, '--all');
      const where = consumeFlag(argv, '--where', '');
      setResponseContext({ command: 'drafts approve', list });
      const delegated = await callServeAction('drafts_approve', {
        list, draftId, all, where,
      }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(draftsApproveCommand({ list, draftId, all, where }));
      return;
    }
    if (sub === 'reject') {
      const list = String(argv.shift() || '');
      const draftId = consumeFlag(argv, '--id', '');
      const reason = consumeFlag(argv, '--reason', '');
      setResponseContext({ command: 'drafts reject', list });
      const delegated = await callServeAction('drafts_reject', { list, draftId, reason }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(draftsRejectCommand({ list, draftId, reason }));
      return;
    }
    if (sub === 'edit') {
      const list = String(argv.shift() || '');
      const draftId = consumeFlag(argv, '--id', '');
      const subject = consumeFlag(argv, '--subject', '');
      const body = consumeFlag(argv, '--body', '');
      setResponseContext({ command: 'drafts edit', list });
      const delegated = await callServeAction('drafts_edit', {
        list, draftId, subject, body,
      }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(draftsEditCommand({ list, draftId, subject, body }));
      return;
    }
    if (sub === 'refresh') {
      const list = String(argv.shift() || '');
      const draftId = consumeFlag(argv, '--id', '');
      const all = hasFlag(argv, '--all');
      setResponseContext({ command: 'drafts refresh', list });
      const delegated = await callServeAction('drafts_refresh', {
        list, draftId, all,
      }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(draftsRefreshCommand({ list, draftId, all }));
      return;
    }
    throw new Error(`Unknown drafts subcommand: ${sub}`);
  }

  if (command === 'assets') {
    const sub = String(argv.shift() || '').trim();
    if (sub === 'list') {
      const list = String(argv.shift() || '');
      const label = consumeFlag(argv, '--label', '');
      const step = consumeFlag(argv, '--step', '');
      const row = consumeFlag(argv, '--row', '');
      const status = consumeFlag(argv, '--status', '');
      setResponseContext({ command: 'assets list', list });
      const delegated = await callServeAction('assets_list', {
        list, label, step, row, status,
      }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(await assetsCommand({
        action: sub, list, label, step, row, status,
      }));
      return;
    }
    if (sub === 'show') {
      const list = String(argv.shift() || '');
      const rowId = String(argv.shift() || '');
      const step = consumeFlag(argv, '--step', '');
      setResponseContext({ command: 'assets show', list });
      const delegated = await callServeAction('assets_show', { list, rowId, step }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(await assetsCommand({ action: sub, list, rowId, step }));
      return;
    }
    if (sub === 'open') {
      const list = String(argv.shift() || '');
      const rowId = String(argv.shift() || '');
      const step = consumeFlag(argv, '--step', '');
      if (!step) throw new Error('assets open requires --step ID.');
      setResponseContext({ command: 'assets open', list });
      const delegated = await callServeAction('assets_open', { list, rowId, step }, list);
      const result = delegated || await assetsCommand({ action: sub, list, rowId, step });
      if (!result?.opened) {
        process.stdout.write(`${String(result?.result || '')}\n`);
        return;
      }
      out()(result);
      return;
    }
    throw new Error(`Unknown assets subcommand: ${sub}`);
  }

  if (command === 'ai-usage') {
    const list = String(argv.shift() || '');
    const step = consumeFlag(argv, '--step', '');
    const record = consumeFlag(argv, '--record', '');
    const period = consumeFlag(argv, '--period', '');
    const groupBy = consumeFlag(argv, '--group-by', '');
    setResponseContext({ command: 'ai-usage', list });
    const delegated = await callServeAction('ai_usage', {
      list, step, record, period, groupBy,
    }, list);
    const result = delegated || aiUsageCommand({
      list, step, record, period, groupBy,
    });
    if (format === 'summary') {
      out()(successEnvelope({
        command: 'ai-usage',
        list,
        result,
        summary: String(result?.summary || ''),
      }));
      return;
    }
    out()(result);
    return;
  }

  if (command === 'usage') {
    const list = String(argv.shift() || '');
    const toolkit = consumeFlag(argv, '--toolkit', '');
    const tool = consumeFlag(argv, '--tool', '');
    const step = consumeFlag(argv, '--step', '');
    const record = consumeFlag(argv, '--record', '');
    const period = consumeFlag(argv, '--period', '');
    const groupBy = consumeFlag(argv, '--group-by', '');
    setResponseContext({ command: 'usage', list });
    const delegated = await callServeAction('usage', {
      list, toolkit, tool, step, record, period, groupBy,
    }, list);
    if (delegated) {
      out()(delegated);
      return;
    }
    out()(usageCommand({
      list, toolkit, tool, step, record, period, groupBy,
    }));
    return;
  }

  if (command === 'config') {
    const sub = String(argv.shift() || '').trim();
    const list = String(argv.shift() || '');

    if (sub === 'read') {
      const delegated = await callServeAction('config_read', { list }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(configReadCommand({ list }));
      return;
    }

    if (sub === 'update') {
      const filePath = consumeFlag(argv, '--file', '');
      const yamlTextArg = consumeFlag(argv, '--yaml', '');
      let yamlText = yamlTextArg;
      if (filePath) {
        const { readFileSync } = await import('node:fs');
        yamlText = readFileSync(filePath, 'utf8');
      }
      const delegated = await callServeAction('config_update', { list, yamlText }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(configUpdateCommand({ list, yamlText }));
      return;
    }

    if (sub === 'author') {
      const request = consumeFlag(argv, '--request', argv.join(' '));
      const force = hasFlag(argv, '--force');
      const delegated = await callServeAction('config_author', { list, request, force }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(await configAuthorCommand({ list, request, force }));
      return;
    }

    if (sub === 'infer-deps') {
      const write = hasFlag(argv, '--write');
      setResponseContext({ command: 'config infer-deps', list });
      out()(configInferDepsCommand({ list, write }));
      return;
    }

    if (sub === 'validate') {
      const filePath = consumeFlag(argv, '--file', '');
      setResponseContext({ command: 'config validate', list });
      const delegated = await callServeAction('config_validate', { list, filePath }, list);
      const write = out();
      const result = delegated || await configValidateCommand({ list, filePath });
      if (result.divergences) {
        process.stderr.write(lineageMarkdown(result.divergences));
        if (!result.ok) process.exitCode = 1;
      }
      write(result);
      return;
    }

    if (sub === 'diff') {
      const filePath = consumeFlag(argv, '--file', '');
      const snapshotId = consumeFlag(argv, '--from-snapshot', '');
      setResponseContext({ command: 'config diff', list });
      const delegated = await callServeAction('config_diff', { list, filePath, snapshotId }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(configDiffCommand({ list, filePath, snapshotId }));
      return;
    }

    throw new Error(`Unknown config subcommand: ${sub}`);
  }

  if (command === 'refresh-tools') {
    const list = String(argv.shift() || '');
    const delegated = await callServeAction('refresh_tools', { list }, list);
    if (delegated) {
      out()(delegated);
      return;
    }
    out()(await refreshToolsCommand({ list }));
    return;
  }

  if (command === 'source') {
    const list = String(argv.shift() || '');
    if (argv.includes('--members') || argv.includes('--strategy') || argv.includes('--members-sha256')) {
      const file = consumeFlag(argv, '--members', '');
      const strategyId = consumeFlag(argv, '--strategy', '');
      const expectedSha = argv.includes('--members-sha256') ? consumeFlag(argv, '--members-sha256', '') : undefined;
      const dryRun = hasFlag(argv, '--dry-run');
      if (!file || !strategyId || argv.length) throw new Error('Use source <list> --members FILE --strategy ID [--members-sha256 SHA] [--dry-run].');
      setResponseContext({ command: 'source', list });
      out()(sourceMembership({ list, file, strategyId, dryRun, expectedSha }));
      return;
    }
    const limit = toNumber(consumeFlag(argv, '--limit', '0'), 0);
    const more = toNumber(consumeFlag(argv, '--more', '0'), 0);
    const dryRun = hasFlag(argv, '--dry-run');
    const redensify = hasFlag(argv, '--redensify');
    const sample = toNumber(consumeFlag(argv, '--sample', '0'), 0);
    if (more > 0) {
      const delegatedMore = await callServeAction('source_more', { list, more }, list);
      if (delegatedMore) {
        out()(delegatedMore);
        return;
      }
      out()(await sourceMoreCommand({ list, more }));
      return;
    }
    const delegated = await callServeAction('source', {
      list, limit, dryRun, sample, redensify,
    }, list);
    if (delegated) {
      out()(delegated);
      return;
    }
    out()(await sourceCommand({ list, limit, dryRun, sample, redensify }));
    return;
  }

  if (command === 'source-territory') {
    const list = String(argv.shift() || '');
    const territoryId = String(argv.shift() || '');
    setResponseContext({ command: 'source-territory', list });
    out()(await sourceTerritoryCommand({
      list,
      territoryId,
      r0: toNumber(consumeFlag(argv, '--r0', '350'), 350),
      floor: toNumber(consumeFlag(argv, '--floor', '60'), 60),
      dryRun: hasFlag(argv, '--dry-run'),
      maxCalls: toNumber(consumeFlag(argv, '--max-calls', '400'), 400),
      concurrency: toNumber(consumeFlag(argv, '--concurrency', '5'), 5),
    }));
    return;
  }

  if (command === 'remove') {
    const list = String(argv.shift() || '');
    const row = consumeFlag(argv, '--row', '');
    const where = consumeFlag(argv, '--where', '');
    const keepTop = toNumber(consumeFlag(argv, '--keep-top', '0'), 0);
    const sortBy = consumeFlag(argv, '--sort-by', 'updated_at');
    const delegated = await callServeAction('remove', {
      list, row, where, keepTop, sortBy,
    }, list);
    if (delegated) {
      out()(delegated);
      return;
    }
    out()(removeCommand({
      list, row, where, keepTop, sortBy,
    }));
    return;
  }

  if (command === 'status') {
    const list = String(argv.shift() || '');
    const all = hasFlag(argv, '--all');
    const json = hasFlag(argv, '--json');
    const md = hasFlag(argv, '--md');
    if (md && json) throw new Error('Choose --md or --json.');
    const selected = fullStatusTopics.filter((topic) => hasFlag(argv, `--${topic}`));
    const full = hasFlag(argv, '--full');
    const stage = consumeFlag(argv, '--stage', '');
    const asOf = consumeFlag(argv, '--as-of', '');
    const since = consumeFlag(argv, '--since', '1h');
    const flags = [...(full ? fullStatusTopics : selected), ...(stage ? ['stage'] : [])];
    rejectUnknownFlags();
    if (!asOf && flags.includes('wallets')) await refreshStatusWallets(list, all);
    const report = statusCommand({ list, all, flags, stage, asOf, since });
    process.stdout.write(json ? `${JSON.stringify(report.sections, null, 2)}\n` : statusMarkdown(report.sections));
    if (report.alerted) process.exitCode = 1;
    return;
  }

  if (command === 'withdraw') {
    const list = String(argv.shift() || '');
    const batch = Number(consumeFlag(argv, '--since-batch', ''));
    const from = consumeFlag(argv, '--from-step', '');
    const yes = hasFlag(argv, '--yes');
    const dryRun = hasFlag(argv, '--dry-run');
    const write = out();
    write(await withdrawCommand({ list, batch, from, yes, dryRun, preview: ({ count, suppress, ids }) => {
      process.stderr.write(`Withdraw ${count} records; suppress ${suppress} sent records.\n${ids.join('\n')}${ids.length ? '\n' : ''}`);
    } }));
    return;
  }

  if (command === 'canary') {
    const action = String(argv.shift() || '');
    const list = String(argv.shift() || '');
    const sequence = ['show', 'review', 'void'].includes(action) && argv[0] && !argv[0].startsWith('-') ? Number(argv.shift()) : 0;
    const verdict = consumeFlag(argv, '--verdict', '');
    const note = consumeFlag(argv, '--note', '');
    const decision = consumeFlag(argv, '--decision', '');
    const reviewer = consumeFlag(argv, '--reviewer', '');
    const includeVoid = action === 'list' && hasFlag(argv, '--include-void');
    const fromSeq = action === 'void' ? Number(consumeFlag(argv, '--from-seq', '0')) : 0;
    const throughSeq = action === 'void' ? Number(consumeFlag(argv, '--through-seq', '0')) : 0;
    if (action === 'show') hasFlag(argv, '--json');
    const legacyIds = action === 'baseline' ? consumeFlag(argv, '--legacy-ids', '') : '';
    const through = action === 'baseline' ? consumeFlag(argv, '--through', '') : '';
    out()(canaryCommand({ action, list, sequence, verdict, note, decision, reviewer, includeVoid, fromSeq, throughSeq, legacyIds, through }));
    return;
  }

  if (command === 'pipeline') {
    const list = String(argv.shift() || '');
    const where = consumeFlag(argv, '--where', '');
    const limit = toNumber(consumeFlag(argv, '--limit', '0'), 0);
    const dryRun = hasFlag(argv, '--dry-run');
    const force = hasFlag(argv, '--force');
    const reapply = hasFlag(argv, '--reapply');
    const rerunSteps = consumeFlags(argv, '--rerun-step');
    const sample = toNumber(consumeFlag(argv, '--sample', '0'), 0);
    const concurrency = toNumber(consumeFlag(argv, '--concurrency', '0'), 0);
    const write = out();
    const options = { list, where, limit, dryRun, sample, force, reapply, rerunSteps, concurrency };
    const delegated = await callServeAction('pipeline', options, list);
    const result = delegated || await pipelineCommand(options);
    const pipeline = result.pipeline ?? result;
    if (pipeline.factory_exit) {
      process.exitCode = pipeline.factory_exit;
      if (pipeline.refusals?.length) {
        for (const { code, count, detail } of pipeline.refusals) {
          process.stderr.write(`refused:${code} ${count}\n  ${detail}\n`);
        }
      } else {
        process.stderr.write('Pipeline selected zero records.\n');
      }
    }
    write(result);
    return;
  }

  if (command === 'score') {
    const list = String(argv.shift() || '');
    const where = consumeFlag(argv, '--where', '');
    const dryRun = hasFlag(argv, '--dry-run');
    const force = hasFlag(argv, '--force');
    const sample = toNumber(consumeFlag(argv, '--sample', '0'), 0);
    const delegated = await callServeAction('score', {
      list, where, dryRun, sample, force,
    }, list);
    if (delegated) {
      out()(delegated);
      return;
    }
    out()(await scoreCommand({
      list, where, dryRun, sample, force,
    }));
    return;
  }

  if (command === 'policy' && String(argv[0] || '') === 'apply') {
    argv.shift();
    const list = String(argv.shift() || '');
    const where = consumeFlag(argv, '--where', '');
    const limit = toNumber(consumeFlag(argv, '--limit', '0'), 0);
    const dryRun = hasFlag(argv, '--dry-run');
    out()(await policyApplyCommand({ list, where, limit, dryRun }));
    return;
  }

  if (command === 'generate') {
    const list = String(argv.shift() || '');
    const where = consumeFlag(argv, '--where', '');
    const step = consumeFlag(argv, '--step', '');
    const dryRun = hasFlag(argv, '--dry-run');
    const force = hasFlag(argv, '--force');
    const sample = toNumber(consumeFlag(argv, '--sample', '0'), 0);
    const delegated = await callServeAction('generate', {
      list, where, step, dryRun, sample, force,
    }, list);
    if (delegated) {
      out()(delegated);
      return;
    }
    out()(await generateCommand({
      list, where, step, dryRun, sample, force,
    }));
    return;
  }

  if (command === 'release') {
    if (argv.shift() !== 'stage') throw new Error('Use release stage SHA --lanes LANE[,LANE] --stage-dir DIR.');
    const sha = String(argv.shift() || '');
    const lanes = consumeFlag(argv,'--lanes','').split(',').filter(Boolean);
    const stageDir = consumeFlag(argv,'--stage-dir',process.env.AO_FACTORY_RELEASE_STAGE_DIR ?? '');
    const minutes = Number(consumeFlag(argv,'--max-chain-minutes','10'));
    if (argv.length) throw new Error(`Unexpected release arguments: ${argv.join(' ')}`);
    const { stageFactoryRelease } = await import('./commands/factory-release.js');
    out()({staged:stageFactoryRelease(sha,lanes,stageDir,minutes)});
    return;
  }

  if (command === 'run') {
    const list = String(argv.shift() || '');
    const until = consumeFlag(argv, '--until', '');
    const budget = consumeFlag(argv, '--budget', '');
    const maxRows = consumeFlag(argv, '--max-rows', '');
    const scoped = argv.includes('--where');
    const where = consumeFlag(argv, '--where', '');
    const keepAlive = hasFlag(argv,'--keep-alive');
    const hasSupervisorFlags = ['--until-total','--run-cap-usd','--wallet-interval'].some((flag) => argv.includes(flag));
    const total = consumeFlag(argv,'--until-total','');
    const runCap = consumeFlag(argv,'--run-cap-usd','');
    const walletInterval = consumeFlag(argv,'--wallet-interval','60');
    if (hasSupervisorFlags && !keepAlive) throw new Error('Supervisor flags require --keep-alive.');
    if (keepAlive) {
      if (scoped && !where.trim()) throw new Error('--where requires a SQL predicate.');
      if (argv.shift() !== 'ready' || !until || !total || !runCap || budget) {
        throw new Error('Use --keep-alive --until N ready --until-total N --run-cap-usd USD.');
      }
      const write = out();
      const result = await superviseFactoryRun({list,where,until:Number(until),total:Number(total),runCap:Number(runCap),
        maxRows:maxRows ? Number(maxRows) : Math.max(1000,Number(until)),walletInterval:Number(walletInterval)*1000,
        progress:(text) => process.stderr.write(text)});
      process.exitCode = result.exit;
      write(result);
      return;
    }
    if (until || budget || maxRows || scoped) {
      if (scoped && !where.trim()) throw new Error('--where requires a SQL predicate.');
      if (argv[0] !== 'ready' || !until || !budget) throw new Error('Use --until N ready --budget USD.');
      argv.shift();
      const write = out();
      const result = await factoryRunCommand({
        list, where, until: Number(until), budget: Number(budget), maxRows: maxRows ? Number(maxRows) : Math.max(1000, Number(until)),
        progress: (text) => process.stderr.write(text),
      });
      process.exitCode = result.exit;
      write(result);
      return;
    }
    const more = toNumber(consumeFlag(argv, '--more', '0'), 0);
    const delegated = await callServeAction('run', { list, more }, list);
    if (delegated) {
      out()(delegated);
      return;
    }
    out()(await runCommand({ list, more }));
    return;
  }

  if (command === 'launch') {
    const sub = String(argv.shift() || '').trim();
    const list = String(argv.shift() || '');
    const limit = toNumber(consumeFlag(argv, '--limit', '50'), 50);
    const dryRun = hasFlag(argv, '--dry-run');
    const sample = toNumber(consumeFlag(argv, '--sample', '0'), 0);

    if (sub === 'draft') {
      const sequenceName = consumeFlag(argv, '--sequence', '');
      const delegated = await callServeAction('launch_draft', {
        list, limit, sequenceName, dryRun, sample,
      }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(await launchDraftCommand({
        list, limit, sequenceName, dryRun, sample,
      }));
      return;
    }
    if (sub === 'send') {
      const delegated = await callServeAction('launch_send', {
        list, limit, dryRun, sample,
      }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(await launchSendCommand({ list, limit, dryRun, sample }));
      return;
    }
    throw new Error(`Unknown launch subcommand: ${sub}`);
  }

  if (command === 'followup') {
    const sub = String(argv.shift() || '').trim();
    const list = String(argv.shift() || '');
    const limit = toNumber(consumeFlag(argv, '--limit', '50'), 50);
    if (sub !== 'send') throw new Error(`Unknown followup subcommand: ${sub}`);
    const delegated = await callServeAction('followup_send', { list, limit }, list);
    if (delegated) {
      out()(delegated);
      return;
    }
    out()(await followupSendCommand({ list, limit }));
    return;
  }

  if (command === 'sequence') {
    const sub = String(argv.shift() || '').trim();
    if (sub === 'run') {
      const allLists = hasFlag(argv, '--all-lists');
      const list = allLists ? '' : String(argv.shift() || '');
      const sequenceName = consumeFlag(argv, '--sequence', '');
      const dryRun = hasFlag(argv, '--dry-run');
      const sample = toNumber(consumeFlag(argv, '--sample', '0'), 0);
      const delegated = !allLists
        ? await callServeAction('sequence_run', {
          list, allLists, sequenceName, dryRun, sample,
        }, list)
        : null;
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(await sequenceRunCommand({
        list, allLists, sequenceName, dryRun, sample,
      }));
      return;
    }
    if (sub === 'status') {
      const list = String(argv.shift() || '');
      const delegated = await callServeAction('sequence_status', { list }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(sequenceStatusCommand({ list }));
      return;
    }
    if (sub === 'list') {
      const list = String(argv.shift() || '');
      out()(sequencesListCommand({ list }));
      return;
    }
    if (sub === 'board') {
      const list = String(argv.shift() || '');
      const sequence = consumeFlag(argv, '--sequence', '');
      if (!sequence) throw new Error('sequence board requires --sequence NAME');
      const limit = toNumber(consumeFlag(argv, '--limit', '50'), 50);
      out()(sequencesBoardCommand({ list, sequence, limit }));
      return;
    }
    throw new Error(`Unknown sequence subcommand: ${sub}`);
  }

  if (command === 'manual') {
    const sub = String(argv.shift() || '').trim();
    if (sub === 'list') {
      const list = String(argv.shift() || '');
      const taskType = consumeFlag(argv, '--type', '');
      const limit = toNumber(consumeFlag(argv, '--limit', '100'), 100);
      const offset = toNumber(consumeFlag(argv, '--offset', '0'), 0);
      out()(manualListCommand({ list, taskType, limit, offset }));
      return;
    }
    if (sub === 'complete' || sub === 'skip') {
      const list = String(argv.shift() || '');
      const record = String(argv.shift() || '');
      const step = consumeFlag(argv, '--step', '');
      if (!step) throw new Error('manual complete/skip requires --step STEP_ID');
      const note = consumeFlag(argv, '--note', '');
      out()(await manualCompleteCommand({ list, record, step, note, skip: sub === 'skip' }));
      return;
    }
    throw new Error(`Unknown manual subcommand: ${sub}`);
  }

  if (command === 'stage-review' || command === 'stage_review') {
    const sub = String(argv.shift() || '').trim();
    if (sub === 'list' || sub === 'pending') {
      const list = String(argv.shift() || '');
      const status = consumeFlag(argv, '--status', 'open');
      const limit = toNumber(consumeFlag(argv, '--limit', '100'), 100);
      const offset = toNumber(consumeFlag(argv, '--offset', '0'), 0);
      setResponseContext({ command: 'stage-review list', list });
      out()(stageReviewListCommand({ list, status, limit, offset }));
      return;
    }
    if (sub === 'authorize' || sub === 'reject') {
      const list = String(argv.shift() || '');
      const record = String(argv.shift() || '');
      const stage = consumeFlag(argv, '--stage', '') || consumeFlag(argv, '--stage-id', '');
      const decision = sub === 'reject'
        ? 'reject'
        : consumeFlag(argv, '--decision', 'authorize');
      const assetVersion = consumeFlag(argv, '--asset-version', '')
        || consumeFlag(argv, '--asset_version', '');
      const actor = consumeFlag(argv, '--actor', 'operator');
      const notes = consumeFlag(argv, '--notes', '') || consumeFlag(argv, '--note', '');
      if (!stage) throw new Error('stage-review authorize/reject requires --stage STAGE_ID');
      setResponseContext({ command: `stage-review ${sub}`, list });
      out()(stageReviewAuthorizeCommand({
        list,
        recordId: record,
        stage_id: stage,
        decision,
        asset_version: assetVersion,
        actor,
        notes,
      }));
      return;
    }
    if (sub === 'reopen') {
      const list = String(argv.shift() || '');
      const record = String(argv.shift() || '');
      const stage = consumeFlag(argv, '--stage', '') || consumeFlag(argv, '--stage-id', '');
      const assetVersion = consumeFlag(argv, '--asset-version', '')
        || consumeFlag(argv, '--asset_version', '');
      const actor = consumeFlag(argv, '--actor', 'operator');
      const notes = consumeFlag(argv, '--notes', '') || consumeFlag(argv, '--note', '');
      if (!stage) throw new Error('stage-review reopen requires --stage STAGE_ID');
      setResponseContext({ command: 'stage-review reopen', list });
      out()(stageReviewReopenCommand({
        list,
        recordId: record,
        stage_id: stage,
        asset_version: assetVersion,
        actor,
        notes,
      }));
      return;
    }
    throw new Error(`Unknown stage-review subcommand: ${sub || '(none)'}. Use list|authorize|reject|reopen.`);
  }

  if (command === 'audit') {
    const sub = String(argv.shift() || '').trim();
    if (sub === 'export') {
      const list = String(argv.shift() || '');
      const record = consumeFlag(argv, '--record', '')
        || consumeFlag(argv, '--row', '')
        || consumeFlag(argv, '--record-id', '');
      const limit = toNumber(consumeFlag(argv, '--limit', '500'), 500);
      setResponseContext({ command: 'audit export', list });
      out()(auditExportCommand({ list, record, limit }));
      return;
    }
    throw new Error(`Unknown audit subcommand: ${sub || '(none)'}. Use export.`);
  }

  if (command === 'call-board' || command === 'call_board') {
    const subOrList = String(argv.shift() || '').trim();
    if (subOrList === 'claim') {
      const list = String(argv.shift() || '');
      const record = String(argv.shift() || '');
      const owner = consumeFlag(argv, '--owner', 'operator');
      out()(callBoardClaimCommand({ list, record, owner }));
      return;
    }
    if (subOrList === 'dispose') {
      const list = String(argv.shift() || '');
      const record = String(argv.shift() || '');
      const disposition = consumeFlag(argv, '--disposition', '');
      if (!disposition) throw new Error('call-board dispose requires --disposition');
      const note = consumeFlag(argv, '--note', '');
      out()(callBoardDisposeCommand({ list, record, disposition, note }));
      return;
    }
    const list = subOrList;
    const capacity = toNumber(consumeFlag(argv, '--capacity', '25'), 25);
    const limit = toNumber(consumeFlag(argv, '--limit', '50'), 50);
    out()(callBoardCommand({ list, capacity, limit }));
    return;
  }

  if (command === 'health') {
    const list = String(argv.shift() || '');
    const limit = toNumber(consumeFlag(argv, '--limit', '500'), 500);
    out()(healthCheckCommand({ list, limit }));
    return;
  }

  if (command === 'timeline') {
    const list = String(argv.shift() || '');
    const record = String(argv.shift() || '');
    const limit = toNumber(consumeFlag(argv, '--limit', '100'), 100);
    out()(timelineCommand({ list, record, limit }));
    return;
  }

  if (command === 'decision') {
    const list = String(argv.shift() || '');
    const record = String(argv.shift() || '');
    out()(decisionViewCommand({ list, record }));
    return;
  }

  if (command === 'metrics') {
    const list = String(argv.shift() || '');
    out()(metricsCommand({ list }));
    return;
  }

  if (
    command === 'work-queues'
    || command === 'work_queues'
    || command === 'queues'
    || command === 'operator-queues'
    || command === 'operator_queues'
  ) {
    const list = String(argv.shift() || '');
    const queue = consumeFlag(argv, '--queue', '')
      || consumeFlag(argv, '--name', '')
      || String(argv[0] && !String(argv[0]).startsWith('-') ? argv.shift() : '')
      || 'all';
    const limit = toNumber(consumeFlag(argv, '--limit', '100'), 100);
    const offset = toNumber(consumeFlag(argv, '--offset', '0'), 0);
    const status = consumeFlag(argv, '--status', 'open');
    const taskType = consumeFlag(argv, '--type', '') || consumeFlag(argv, '--task-type', '');
    setResponseContext({ command: 'work-queues', list });
    if (queue && queue !== 'all' && !WORK_QUEUE_NAMES.includes(queue as any)
      && !['counts'].includes(queue)) {
      // Allow hyphenated aliases; listWorkQueue normalizes.
      const normalized = String(queue).toLowerCase().replace(/-/g, '_');
      if (!WORK_QUEUE_NAMES.includes(normalized as any) && normalized !== 'counts') {
        throw new Error(
          `Unknown queue "${queue}". Valid: all, ${WORK_QUEUE_NAMES.join(', ')}`,
        );
      }
    }
    out()(workQueuesCommand({ list, queue, limit, offset, status, taskType }));
    return;
  }

  if (command === 'dashboard') {
    const allLists = hasFlag(argv, '--all-lists');
    const alerts = hasFlag(argv, '--alerts');
    let list = '';
    if (!allLists) {
      list = consumeFlag(argv, '--list', '');
      if (!list) {
        const positional = String(argv.shift() || '').trim();
        list = positional && !positional.startsWith('-') ? positional : '.';
      }
    }
    const delegated = !allLists ? await callServeAction('dashboard', { list, allLists, alerts }, list) : null;
    if (delegated) {
      out()(delegated);
      return;
    }
    out()(await dashboardCommand({ list, allLists, alerts }));
    return;
  }

  if (command === 'duplicates') {
    const sub = String(argv.shift() || '').trim();
    if (sub === 'list') {
      const list = String(argv.shift() || '');
      const status = consumeFlag(argv, '--status', 'needs_review');
      const limit = toNumber(consumeFlag(argv, '--limit', '100'), 100);
      out()(duplicatesListCommand({ list, status, limit }));
      return;
    }
    if (sub === 'confirm') {
      const list = String(argv.shift() || '');
      const rowId = consumeFlag(argv, '--row', '');
      const canonicalRowId = consumeFlag(argv, '--canonical', '');
      out()(duplicatesConfirmCommand({ list, rowId, canonicalRowId }));
      return;
    }
    if (sub === 'break') {
      const list = String(argv.shift() || '');
      const rowId = consumeFlag(argv, '--row', '');
      out()(duplicatesBreakCommand({ list, rowId }));
      return;
    }
    throw new Error(`Unknown duplicates subcommand: ${sub}`);
  }

  if (command === 'visits') {
    const sub = String(argv.shift() || '').trim();
    if (sub !== 'today') throw new Error(`Unknown visits subcommand: ${sub}`);
    const allLists = hasFlag(argv, '--all-lists');
    const date = consumeFlag(argv, '--date', '');
    const list = allLists ? '' : String(argv.shift() || '');
    const delegated = await callServeAction('visits_today', { list, allLists, date }, list || '.');
    if (delegated) {
      out()(delegated);
      return;
    }
    out()(visitsTodayCommand({ list, allLists, date }));
    return;
  }

  if (command === 'route') {
    const sub = String(argv.shift() || '').trim();
    if (sub === 'plan') {
      const list = String(argv.shift() || '');
      const date = consumeFlag(argv, '--date', '');
      setResponseContext({ command: 'route plan', list });
      const delegated = await callServeAction('route_plan', { list, date }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(await routePlanCommand({ list, date }));
      return;
    }
    if (sub === 'show') {
      const list = String(argv.shift() || '');
      const date = consumeFlag(argv, '--date', '');
      const include = consumeFlag(argv, '--include', '');
      const cursor = consumeFlag(argv, '--cursor', '');
      const limit = toNumber(consumeFlag(argv, '--limit', '100'), 100);
      setResponseContext({ command: 'route show', list });
      const delegated = await callServeAction('route_show', {
        list, date, include, cursor, limit,
      }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(routeShowCommand({
        list, date, include, cursor, limit,
      }));
      return;
    }
    throw new Error(`Unknown route subcommand: ${sub}`);
  }

  if (command === 'templates') {
    const sub = String(argv.shift() || '').trim();
    if (sub === 'list') {
      const list = String(argv.shift() || '');
      setResponseContext({ command: 'templates list', list });
      const delegated = await callServeAction('templates_list', { list }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(templatesListCommand({ list }));
      return;
    }
    if (sub === 'show') {
      const list = String(argv.shift() || '');
      const templateId = consumeFlag(argv, '--id', '');
      setResponseContext({ command: 'templates show', list });
      const delegated = await callServeAction('templates_show', { list, templateId }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(templatesShowCommand({ list, templateId }));
      return;
    }
    if (sub === 'create') {
      const list = String(argv.shift() || '');
      const templateId = consumeFlag(argv, '--id', '');
      const channelHint = consumeFlag(argv, '--channel', '');
      const subject = consumeFlag(argv, '--subject', '');
      const body = consumeFlag(argv, '--body', '');
      const variablesJson = consumeFlag(argv, '--variables', '{}');
      setResponseContext({ command: 'templates create', list });
      const delegated = await callServeAction('templates_create', {
        list, templateId, channelHint, subject, body, variablesJson,
      }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(templatesCreateCommand({
        list, templateId, channelHint, subject, body, variablesJson,
      }));
      return;
    }
    if (sub === 'update') {
      const list = String(argv.shift() || '');
      const templateId = consumeFlag(argv, '--id', '');
      const subject = consumeFlag(argv, '--subject', '');
      const body = consumeFlag(argv, '--body', '');
      const variablesJson = consumeFlag(argv, '--variables', '');
      const note = consumeFlag(argv, '--note', '');
      setResponseContext({ command: 'templates update', list });
      const delegated = await callServeAction('templates_update', {
        list, templateId, subject, body, variablesJson, note,
      }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(templatesUpdateCommand({
        list, templateId, subject, body, variablesJson, note,
      }));
      return;
    }
    throw new Error(`Unknown templates subcommand: ${sub}`);
  }

  if (command === 'snapshot') {
    const sub = String(argv.shift() || '').trim();
    if (sub === 'create') {
      const list = String(argv.shift() || '');
      const label = consumeFlag(argv, '--label', '');
      setResponseContext({ command: 'snapshot create', list });
      const delegated = await callServeAction('snapshot_create', { list, label }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(snapshotCreateCommand({ list, label }));
      return;
    }
    if (sub === 'list') {
      const list = String(argv.shift() || '');
      setResponseContext({ command: 'snapshot list', list });
      const delegated = await callServeAction('snapshot_list', { list }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(snapshotListCommand({ list }));
      return;
    }
    if (sub === 'restore') {
      const list = String(argv.shift() || '');
      const snapshotId = consumeFlag(argv, '--id', '');
      setResponseContext({ command: 'snapshot restore', list });
      const delegated = await callServeAction('snapshot_restore', { list, snapshotId }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(snapshotRestoreCommand({ list, snapshotId }));
      return;
    }
    if (sub === 'delete') {
      const list = String(argv.shift() || '');
      const snapshotId = consumeFlag(argv, '--id', '');
      setResponseContext({ command: 'snapshot delete', list });
      const delegated = await callServeAction('snapshot_delete', { list, snapshotId }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(snapshotDeleteCommand({ list, snapshotId }));
      return;
    }
    throw new Error(`Unknown snapshot subcommand: ${sub}`);
  }

  if (command === 'log') {
    const list = String(argv.shift() || '');
    const prospect = consumeFlag(argv, '--prospect', '');
    const action = consumeFlag(argv, '--action', '');
    const note = consumeFlag(argv, '--note', '');
    const transition = consumeFlag(argv, '--transition', '');
    const followUpIn = consumeFlag(argv, '--follow-up-in', '');
    const delegated = await callServeAction('log', {
      list, prospect, action, note, transition, followUpIn,
    }, list);
    if (delegated) {
      out()(delegated);
      return;
    }
    out()(logCommand({
      list, prospect, action, note, transition, followUpIn,
    }));
    return;
  }

  if (command === 'suppress') {
    const list = String(argv.shift() || '');
    const file = consumeFlag(argv, '--file', '');
    if (file) {
      // Bulk form: per-row type/value/reason come from the file.
      const delegated = await callServeAction('suppress', { list, file }, list);
      if (delegated) {
        out()(delegated);
        return;
      }
      out()(suppressCommand({ list, value: '', file }));
      return;
    }
    const value = consumeFlag(argv, '--value', '');
    const valueType = consumeFlag(argv, '--type', 'email');
    const reason = consumeFlag(argv, '--reason', 'manual_suppress');
    const delegated = await callServeAction('suppress', { list, value, valueType, reason }, list);
    if (delegated) {
      out()(delegated);
      return;
    }
    out()(suppressCommand({ list, value, valueType, reason }));
    return;
  }

  if (command === 'unsuppress') {
    const list = String(argv.shift() || '');
    const value = consumeFlag(argv, '--value', '');
    const whereReason = consumeFlag(argv, '--where-reason', '');
    const valueType = consumeFlag(argv, '--type', '');
    const reason = consumeFlag(argv, '--reason', 'manual_unsuppress');
    const dryRun = hasFlag(argv, '--dry-run');
    const allSources = hasFlag(argv, '--all-sources');
    setResponseContext({ command: 'unsuppress', list });
    const payload = { list, value, whereReason, valueType, reason, dryRun, allSources };
    const delegated = await callServeAction('unsuppress', payload, list);
    if (delegated) {
      out()(delegated);
      return;
    }
    out()(unsuppressCommand(payload));
    return;
  }

  if (command === 'forget') {
    const list = String(argv.shift() || '');
    const email = consumeFlag(argv, '--email', '');
    const phone = consumeFlag(argv, '--phone', '');
    const delegated = await callServeAction('forget', { list, email, phone }, list);
    if (delegated) {
      out()(delegated);
      return;
    }
    out()(forgetCommand({ list, email, phone }));
    return;
  }

  if (command === 'crm') {
    const sub = String(argv.shift() || '').trim();
    const list = String(argv.shift() || '');
    const limit = toNumber(consumeFlag(argv, '--limit', '200'), 200);
    if (sub !== 'sync') throw new Error(`Unknown crm subcommand: ${sub}`);
    const delegated = await callServeAction('crm_sync', { list, limit }, list);
    if (delegated) {
      out()(delegated);
      return;
    }
    out()(await crmSyncCommand({ list, limit }));
    return;
  }

  if (command === 'auth') {
    if (hasFlag(argv, '--list')) {
      out()(await authListCommand());
      return;
    }
    const sub = String(argv[0] || '').trim();
    if (sub === 'login') {
      argv.shift();
      out()(await authLoginCommand());
      return;
    }
    const toolkit = String(argv.shift() || '').trim();
    if (!toolkit) throw new Error('Toolkit is required.');
    out()(await authConnectCommand({ toolkit }));
    return;
  }

  if (command === 'serve') {
    const list = String(argv.shift() || '.');
    const port = toNumber(consumeFlag(argv, '--port', '49391'), 49391);
    cliState.skipMcpClose = true;
    rejectUnknownFlags();
    startServeMode({ list, port });
    process.stdout.write(`serve mode started on port ${port}\n`);
    return;
  }

  if (command === 'view') {
    const list = String(argv.shift() || '.');
    const port = toNumber(consumeFlag(argv, '--port', '7788'), 7788);
    const noOpen = hasFlag(argv, '--no-open');
    const build = hasFlag(argv, '--build');
    const listDir = resolveListDir(list);
    const dbPath = getDbPath(listDir);
    if (!existsSync(dbPath)) throw new Error(`List DB does not exist: ${dbPath}`);

    const rootDir = process.cwd();
    const uiDir = join(rootDir, 'src/viz/ui');
    const serverUiIndex = join(rootDir, 'dist/viz/ui/dist/index.html');
    const newestUiSourceMtime = (dir: string): number => readdirSync(dir, { withFileTypes: true })
      .filter((entry) => !['dist', 'node_modules'].includes(entry.name))
      .map((entry) => {
        const path = join(dir, entry.name);
        return entry.isDirectory() ? newestUiSourceMtime(path) : statSync(path).mtimeMs;
      })
      .reduce((latest, mtime) => Math.max(latest, mtime), 0);
    const uiBundleMissing = !existsSync(serverUiIndex);
    const uiBundleStale = !uiBundleMissing && newestUiSourceMtime(uiDir) > statSync(serverUiIndex).mtimeMs;
    const runBuildCommand = (name: string, commandName: string, commandArgs: string[], cwd: string) => new Promise<void>((resolveCommand, rejectCommand) => {
      const child = spawn(commandName, commandArgs, { cwd, stdio: 'inherit' });
      child.on('error', rejectCommand);
      child.on('exit', (code) => {
        if (code === 0) {
          resolveCommand();
          return;
        }
        rejectCommand(new Error(`${name} failed with exit code ${code}`));
      });
    });
    if (build || uiBundleMissing || uiBundleStale) {
      if (!existsSync(uiDir)) throw new Error(`Viz UI project does not exist: ${uiDir}`);
      if (!existsSync(join(uiDir, 'node_modules'))) {
        await runBuildCommand('npm install', 'npm', ['install', '--no-audit', '--no-fund'], uiDir);
      }
      await runBuildCommand('npm run build', 'npm', ['run', 'build'], uiDir);
      await runBuildCommand('asset copy', process.execPath, ['scripts/copy-assets.mjs'], rootDir);
    }

    rejectUnknownFlags();
    const { startViewServer } = await import('./viz/server.js');
    await startViewServer({ listDir, port, open: !noOpen });
    return;
  }

  if (command === 'reconcile') {
    const list = String(argv.shift() || '');
    const staleMinutes = toNumber(consumeFlag(argv, '--stale-minutes', '30'), 30);
    const delegated = await callServeAction('reconcile', { list, staleMinutes }, list);
    if (delegated) {
      out()(delegated);
      return;
    }
    out()(reconcileCommand({ list, staleMinutes }));
    return;
  }

  if (command === 'watch') {
    const listPath = String(argv.shift() || '.');
    const condition = argv[0] && !argv[0].startsWith('-') ? String(argv.shift()) : '';
    if (condition) {
      const timeout = consumeFlag(argv, '--timeout', '2h');
      const interval = consumeFlag(argv, '--interval', '5s');
      const code = consumeFlag(argv, '--code', '');
      const since = consumeFlag(argv, '--since', '');
      const md = hasFlag(argv, '--md');
      const json = hasFlag(argv, '--json');
      if (md && json) throw new Error('Choose --md or --json.');
      rejectUnknownFlags();
      const { watchFactory, watchMarkdown } = await import('./commands/factory-watch.js');
      const event = await watchFactory({ list: listPath, condition, timeout, interval, code, since });
      const { exit, ...output } = event;
      process.exitCode = exit;
      process.stdout.write(json ? `${JSON.stringify(output, null, 2)}\n` : watchMarkdown(event));
      return;
    }
    const showAllHistory = hasFlag(argv, '--history');
    rejectUnknownFlags();
    const { runWatch } = await import('./watch.js');
    await runWatch({ listPath, showAllHistory });
    return;
  }

  if (command === 'kill') {
    const cwd = process.cwd();
    const dirs = readdirSync(cwd, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(cwd, entry.name))
      .filter((dir) => existsSync(join(dir, 'outbound.yaml')));

    const pids = dirs
      .map((dir) => {
        const pidPath = getServePidPath(dir);
        if (!existsSync(pidPath)) return null;
        const pid = Number(String(readFileSync(pidPath, 'utf8') || '').trim());
        return Number.isFinite(pid) && pid > 0 ? { dir, pid } : null;
      })
      .filter(Boolean) as Array<{ dir: string; pid: number }>;

    if (pids.length === 0) {
      out()({ status: 'ok', message: 'No running serve processes discovered in current working directory lists.' });
      return;
    }

    const result = [];
    for (const item of pids) {
      try {
        process.kill(item.pid, 'SIGTERM');
        result.push({ pid: item.pid, list: item.dir, status: 'killed' });
      } catch (error) {
        result.push({ pid: item.pid, list: item.dir, status: String(error?.code || 'error') });
      }
    }

    out()({ status: 'ok', result });
    return;
  }

  throw new Error(`Unknown command: ${command}`);
};

const main = async () => {
  try {
    await run();
  } catch (error) {
    const structured = toStructuredError(error);
    const payload = failureEnvelope({
      command: cliState.responseCommand || 'unknown',
      list: cliState.responseList || '',
      error: structured,
    });
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    process.exitCode = 1;
  } finally {
    if (!cliState.skipMcpClose) await closeMcpClient();
  }
};

void main();
