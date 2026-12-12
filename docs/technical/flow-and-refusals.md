# Pipeline flow, operator status and refusals

The dataflow runner adds factory-line observation when a list declares
`canary`. The existing scheduler, record-selection rules, dependencies and
memo keys still determine work. A preview leaves station and refusal
tables untouched. Lists without the block retain their existing execution,
output and exit behavior.

## Refusal boundary

The runner recognises a closed set of tool denial codes. Command tools can
include the code in a denial message. AO also recognises the existing
specific provider, ledger and review messages that cross that process
boundary.

| Code | Cause |
| --- | --- |
| `spend_cap` | Spend ledger denies pre-call admission at its cap |
| `wallet_floor` | Available wallet balance or its readback fails the wallet guard |
| `rate_limited` | Provider responds with a rate-limit denial |
| `monid_ack_pending` | The registry has an unacknowledged original submission |
| `monid_lease_expired` | An unacknowledged submission lease reached 30 minutes |
| `review_hold` | The record is parked for operator or author approval |
| `lock_wait` | The tool explicitly reports a refused lock wait |

One `refusals` row records the exact record, step and run, the code, time
and first nonempty detail line. The step's own `__status` column stores
`refused:<code>`. A provider refusal leaves the record in play and prevents
its dependent work from running. A review hold keeps the native park and
approval path. A business gate's rejection stays a business outcome.
The CLI prints one `refused:<code> <count>` line per code with the first
detail below it, largest count first. Refusals and zero selected rows give
a nonzero exit on an opted-in invocation.

The staged agency command tools opt in with `AO_MONID_ACK_LEASE_EXPIRY=1`
in their tool environment. The registry releases an expired pending lease with a conditional
update that requires the original lease to still be present and lack an
acknowledgment. An expiry event retains the original submission timestamp
and reservation. This preserves exact readback and prevents a second POST
for a possibly billed original. A verified original run can still be
attached and consumed through the existing receipt path.

## Stations and configuration

A station begins when the runner schedules an actual step or parks at a
runnable, time-blocked step. A pass or rejection closes its interval.
A refused or review-parked record can retain the open interval across runs.
A retry parked at the same station retains its original entry clock.
The terminal event marks completion of the applicable pipeline graph for
a non-dropped, unsuppressed record. It stamps `records.config_sha`.

The fingerprint is SHA-256 of an ordered JSON array of pairs, each
containing the file name and its exact base64-encoded bytes. The order is
`outbound.yaml`, `lane.json`, `mcp.json`; a missing file contributes null.
Terminal validation and canary arrivals both retain that fingerprint.
A separate arrival event advances allocation. The initial cleared state
is seeded from existing terminal evidence. A durable park reopens arrival
eligibility; a configuration stamp or a memo hit leaves the existing
arrival intact. The batch watermark keeps consumed arrivals consumed
even when the batch is voided. A void retains its membership as audit
evidence and participates in neither confidence nor andon.
Confidence starts at its configured 0–10 value. Each reviewed pass adds
one and each reviewed fail subtracts one after clamping to that range.
See [canary operation](../product/canary.md) for the exact sampling windows,
`pass_floor` and named andon decision.

## Status

`ao status LIST` reads local records only. It prints Markdown by default
(`--md`) or equivalent section objects with `--json`. Every section ends
with its as-of time. `--as-of ISO` evaluates timestamped observations at
the requested cutoff. `--all` discovers immediate list directories below
the given directory, or the current directory, and emits one table per
topic with a lane column.

The default board is a compact table with one line per configured station
showing waiting count and oldest age, followed by refusal total, spend,
flow/stop flags and canary state. Use `--stages` for the full station table.
Topic flags combine, and `--full` selects all the standard topics.

| Flag | Observation |
| --- | --- |
| `--stages` | Waiting count, median and oldest age, advances in the last hour, yield and evidence provenance |
| `--stage ID` | Station totals, waiting IDs with entry times and evidence, and its ten most recent refusals |
| `--refusals` | Counts by code, over `--since 1h` by default; accepts minutes, hours or days |
| `--spend` | Stored costs today, open reservations, agency ledger share when enabled |
| `--wallets` | Local timestamped wallet observations, or unobserved |
| `--canary` | Confidence, sample fraction, next batch distance, recent judgments and stop state |
| `--stalls` | Stall and andon flags and elapsed time since the last advancement |
| `--yield` | Station passes, rejects and pass fraction since observation began |

When `AGENCY_SPEND_LEDGER=1`, the board reads the lane share and IANA
timezone from `shared/spend-caps.json` beside the agency's `lanes` directory.
The timezone defines the day for the local AO cost total. A missing or
disabled ledger share is shown as `—`. Wallet observations are stored locally in `.outbound/wallet-balances.json`.
Live `ao status --wallets` (including `--full`) and bounded runs refresh
configured Monid and OpenRouter balances when the last check is at least
ten minutes old. Monid uses `monid balance -j`; OpenRouter reads `/api/v1/credits`
and uses total credits minus usage. AO reads an OpenRouter key from the
provider entry in its models file if present, or its normal environment
credential. The board shows the last good balance and observation time,
plus `unreachable since <time>` after a failed refresh. A failed check
does not change the balance timestamp. Budget admission requires a good
balance less than 60 minutes old by default and adequate for the estimate.
Historical `--as-of` queries and status sections without wallets make no
balance requests. Other wallet types can use supplied timestamped readings.

Each record contributes observed station transitions once it has one at
or before the cutoff. For other records, the board derives the latest
substantive pass, reject or parked visit per configured step from
`pipeline_events` at or before the cutoff. Explicit drop timestamps in
`records.disqualified_gate` and `records.disqualified_at` identify terminal
rejections. When no substantive event exists for a step, an applicable
`records.<step>__status` supplies a pass or hold if the record update
timestamp is at or before the cutoff. This uses the update timestamp as
the fallback entry time.

The derived waiting station is the furthest configured step passed or
parked. The latest substantive event there supplies the entry time.
A terminal pass or drop, suppression or opt-out does not count as waiting.
A downstream dependency skip is evidence that a station did not run and
does not establish an entry. The full tables label evidence as `observed`,
`derived`, `mixed` when both contribute, or `unobserved` where neither
exists. Individual waiting rows identify their own provenance.
Counts, ages, advances and yield combine both evidence sources.

The Backlog line counts waiting records outside the live slice and shows
their oldest age. Backlog appears on cold and active boards and cannot
raise an alert. A bounded run records the exact IDs admitted in each
slice. The live slice raises STALL after ten minutes with neither a
settlement nor a real passed or rejected transition among those IDs.
A sourcing slice uses its own admission clock until it returns.
Settlements clear the active slice, and explicit wallet and provider
waits suspend the clock. The runner checks during a slice, stops further
admissions after a stall and lets in-flight requests settle under their
existing custody bounds. A latched stall remains visible for ten minutes
after the run ends. `watch any` and `watch stall` use the live flag,
with the waiting count and oldest age from the affected slice.

## Lineage and withdrawal

`extends: health` compares against the sibling `health/outbound.yaml` and
its role or title lists in `lane.json`. It is a validation baseline.
`ao config validate LIST` prints gate policy, predicate and role-list
differences, with one key per difference. Enter an explanation in the
child's top-level mapping, for example:

```yaml
extends: health
justify:
  pipeline.verify_contact_identity.when: This list uses a dedicated identity review stage.
```

Validation exits nonzero for unexplained differences. A gate whose inputs
come only from producers that can skip under a different `when` receives a
warning. Validation leaves the pipeline graph and record state alone.

`ao withdraw LIST --since-batch SEQ --dry-run` prints the terminal records
after the anchor's sampled window with that exact configuration digest.
`--yes` applies the same selection, stamps the withdrawal batch and time,
and makes the records ineligible. Existing disqualifications remain in
effect. AO records native list and global suppressions for sent rows using
`launched_at` or an active ID in the list's `instantly/sent-log.jsonl`.
Receipts with `superseded_at` are excluded from send evidence. This command
requires no campaign or mailbox access.

`--from-step ID` re-evaluates the named station and its downstream graph
for unsent withdrawn rows. Upstream writes, memo keys and pipeline evidence
stay intact. Unsupported or external action steps fail preflight. A paused
or rejected recheck retains the withdrawal hold or the new native gate
decision. A completed, unsuppressed recheck can restore eligibility while
retaining the causing batch.

## Yield contracts

An executable step may declare `expect: {pass_rate: [0.65, 0.85]}`. The
closed interval is used verbatim. Both endpoints are fractions from zero
through one, in ascending order. The declaration is observation metadata.
It stays out of execution inputs and existing memo fingerprints.

A list with `extends` and no explicit interval for a step uses the matching
step ID and kind from the template. The band is the template's observed
pass fraction plus or minus **10 percentage points**, clipped to `[0, 1]`.
At 200 distinct completed local records for the step before the measurement
window, the same formula uses that list's history. An explicit interval has
priority. A list with neither source of contracts returns an empty yield
section.

For historical observations, each record counts once per step in a window.
The latest substantive pass or reject wins. Skips, replayed memos, provider
errors, refusals and parked records do not enter the denominator. Baselines
use decisions strictly before the measurement starts. With no recent
bounded-run slice for the active config fingerprint, `ao status --yield`
reports the trailing 24 hours ending at the selected as-of time.

A bounded run measures the actual completed decisions in each slice and
stores the sample with its pre-slice reference band. Its journal and
stderr name each `YIELD` flag. `ao status --yield` reads the latest such
sample from the last 24 hours when available. Yield flags diagnose changes
in conversion. Run and status exit behavior continues to follow the existing
budget, stall, and andon rules.

## Bounded-run estimates and wake-ups

The ready target counts distinct arrivals in the run's own attempted scope.
An arrival moves an uncleared row to cleared for the first time or after
a park or withdrawal. Replaying a cleared row does not count, even when
the config digest changes. Each slice reports its new arrivals, progress
toward the target, and the separate starting ready count.

Install and run entry seed legacy clears as `@baseline` markers after
checking the configured deterministic clear gate or historical clearance.
Baseline markers affect the starting count and never fill a canary window.
An exact historical repair can exclude false arrivals through a reviewed
timestamp while preserving their original transition rows and any later
true re-clear. Canary voids retain the original members and an audit note.

Each slice picks in-play, uncleared rows outside review, retry and custody
holds. The furthest actual passed or waiting station goes first, with
older rows first within a station and untouched rows last. Native
transitions and recorded step evidence establish the station. Sourcing
fills only the part of a slice the backlog cannot fill. The row cap counts
rows admitted to the pipeline, and a run with no eligible candidates ends
successfully as `no_candidates`. The slice's fresh line lists only stations
with new decisions. Only those stations can print a yield or warming flag.

Admission logs the estimated rows per paid step, median cost from up to the
last 200 distinct rows, and whether the sample came from the lane or its
lineage template. A configurable row estimate (default $0.10) covers missing
history and unseen source rows. Deployments can bind historical step IDs and
ledger label prefixes to current step IDs with `factory_run.cost_history`.
A completed slice releases its estimate. The next admission reads actual
costs and still-open reservations. Wallet checks subtract charges after the
last good balance observation, without subtracting already reflected costs.
Yield is `warming` until the slice has at least one canary batch of newly
sourced rows and that step has enough fresh decisions.

Bounded runs admit declared side-effecting tool enrichments that write
record outputs and whose primary and fallback tool effects are all
`data_lookup` or `data_enrichment` without a channel. Unknown effects
on side-effecting steps and outbound actions refuse preflight.
`factory_run.dormant_actions` can name a conditional leaf action.
The bounded executor excludes it before station execution, even if its
`when` would pass. Config validation and run receipts name those actions.
Other pipeline entry points retain their own execution policy.

A bounded run with `--where` uses the same record predicate as
`pipeline --where`. It freezes the matching, visible record IDs before
admission and selects only eligible pending work within that set. Each
slice reports the predicate and the initial membership count. All spend,
readiness, and custody checks still apply. A scoped run skips sourcing
and exits `no_candidates` when its work runs out.

Run `ao watch LIST CONDITION` in the background. Its exit is your wake-up.
The watcher opens SQLite read-only, retries busy or locked reads, and
never calls a provider. `next-canary` uses the canary show payload.
`stall` includes the affected station and wait, `andon` includes the two
failing batches, and `run-end` includes the final slice and stop reason
and its timestamp from the run journal. Every condition checks the
current state when the watch arms. An active run is watched through its
stop, and an idle lane returns its latest recorded stop immediately.
With no recorded stop, the watch waits for the first one. `refusal`
reads persisted and preflight journal refusals since the active run's
start, or since arm time for an idle lane. `--since` supplies an ISO
timestamp or a duration such as `1h` for `refusal` and `any`. By default,
`any` wakes on the earliest eligible event at or after arm time across
canary creation, andon entry, stall onset, run stop and refusal. Its refusal
branch includes lane-wide refusals and systemic tool stops. An explicit
`--since` changes the cutoff for all five classes. The dedicated
`refusal` condition can still display individual row deferrals. Timeout returns the board with exit 2.
For a refusal, watch prints the same grouped rows as status for its
matching code and time window. JSON also carries the triggering event.

Row custody refusals defer the row and let other candidates proceed.
An acknowledgement refusal records a wake time 30 minutes later. An
unresolved original remains fenced until reconciliation. An isolated
tool error defers with its retry window. Spend cap, wallet floor,
provider-wide rate limits, lane writer lock failures and andon stop admission. Repeating
tool or custody mechanisms on consecutive slices stop the bounded run.

## Tool failures and retry windows

A failed tool attempt keeps its original error receipt. A structured
transient enrichment failure also writes a retry event with `wake_at`.
Service errors, timeouts and connection failures wait six hours. HTTP
403 and 429 bot-block results wait 24 hours. Definitive DNS and NXDOMAIN
results from an owned-site verification step become a `site_unreachable`
park under that step. An explicit provider rate-limit refusal continues
to use its existing provider guard. Cooling rows keep their displayed
age and are skipped by slice admission. They do not drive STALL while
their wake time is in the future. Older recorded transient errors use
their original attempt timestamp for the same window. A refusal for an
unresolved paid original remains fenced under its custody rules.

The slice prints deferred counts by category and moves on to eligible
rows. Errors stop a run when at least half the slice has non-deferrable
errors at one step, or two successive slices share an error category.
The stop has reason `tool_error` and records the affected step, distinct
row counts by category, retryability and one cleaned sample. This makes
the repeat or concentration visible in status and watch while allowing
isolated origin outages to cool down without blocking other work.
When a command exits 1 and its stderr reports `retryable enrichment
error`, the affected row defers with its reported category. Neither
a repeat on later slices nor a majority of these rows triggers a
`tool_error` stop. A marked retryable DNS error defers as well. Known
or uncertain original submissions retain their custody fence. Definitive
DNS errors and explicit provider or budget refusals keep their usual
handling when the tool has given no retryable enrichment verdict.


When the agency ledger is enabled, the spend board combines native AO
costs with shared ledger bookings for the lane and local day. It shows
confirmed Monid billing and unsettled-at-provider estimates separately.
Open shared and native reservations count against the same lane share
once. The ledger's AO-spend cache represents native model cost only.

A keep-alive run releases the lane and legacy writer locks during wallet
waits and between completed tranches. It keeps a separate supervisor
identity, the tranche account and original reservations. Reacquisition
waits for active writers. After wallet recovery the supervisor rereads
the original predicate and performs fresh preflight before admitting work.
The wallet wait suspends the stall clock.
Each target starts a tranche with a fresh ledger run tag bounded by the
per-run cap and the same live daily share. Row limits remain hard bounds
for a tranche. No eligible candidates ends with a cohort-exhausted receipt.
A failed canary, andon, repeated mechanism, spend cap, config drift or
operator signal stops the supervisor with its reason on the board. Only
explicit canary review receipts may be written concurrently with an active
supervisor under the Mission lane lock. An operator decision and a fresh
invocation own any later restart.


The contacts FIFO grants one batch at a time by default. A hash-bound
discovery command can instead claim a ticket per provider hop. Up to
two lanes can hold disjoint provider families, and other paid hops use
the exclusive ticket. The endpoint pacing token is still required
before submission. An independent sealed verification route has its
own FIFO. The contact admission wait grows with distinct queued processes,
from two minutes to at most twelve. Status shows ticket depth and the
current holder's lane and PID when recorded. A contact queue admission
timeout occurs before the tool call. It cools the affected rows for ten
seconds, lets other eligible rows advance first, and gives those rows a
new FIFO ticket when they are selected again within the original bounds.
Two consecutive slices entirely deferred by this mechanism stop the run.

A slice entirely affected by provider transport or acknowledgement delays
pauses admission and records the pause and resume. Isolated rows defer.
First-party connect timeouts retain their normal origin retry window. A keep-alive owner yields the lane writer lease during that
pause and re-reads the cohort after reacquiring it. This gives subsequent
eligible work a paced retry opportunity. A command exit reports the
child's stderr as a tool error. A command reporting an outstanding paid
original still fences that original until exact reconciliation.

A bounded sweep import accepts an immutable manifest through
`ao source LIST --members FILE --strategy ID`. The manifest supplies
`label` and `members`, with each member carrying its exact domain,
business name, and the source fields declared by the selected
`keyword_geo` strategy's output map. Its existing source exclusion
rules and native record insert apply. The importer reads a slim lane
identity projection for deterministic domain deduplication, including
historical and held records. Cache partitions, source tools, AI dedup,
and pipeline steps are outside this command.

SQLite commits the rows and their receipt together. The receipt records
the label, manifest SHA-256, counts, inserted IDs and first/last rowid.
An identical replay reads the original receipt and inserts zero.
Reusing a label with changed bytes or strategy refuses.
`--members-sha256` binds the expected bytes before the first import. `--dry-run`
predicts membership counts without writing rows or claiming the label.

A bounded run can carry a lane-specific sealed verification binding.
Exactly one command tool, with no fallback, is admitted through the
verification FIFO. Both queues remain FIFO and retain stage-specific
deferrals. Existing provider buckets continue to pace transport. A
changed command, registry or executable digest fails closed before
verification starts. Ordinary discovery uses its existing contact FIFO.

When the deployment supplies mailbox evidence mapping,
`status --full` includes a shared rolling-hour mailbox rate.
The board counts unique current mailbox values for distinct native
non-memo contact completions across sibling lane databases. It shows
coverage and keeps verification and ready counts separate.

## Supervisor release boundary

A staged lane release binds a candidate, runner, installer and the exact
old and proposed wrapper digests. Wrapper-only manifests retain the original
wire shape so a still-running older supervisor can read the next queue entry.
A waiting release is checked before a new supervisor's first slice. The supervisor also installs after the
current slice settles, during a wallet or provider wait, between target
runs, or before a normal exit. A staged maximum chain age makes healthy
runs yield at the next slice boundary. It never interrupts an executing
tool. A release may also bind exact before and after digests for its lane's
`outbound.yaml`, `lane.json` or `mcp.json`. Other targets are outside the
lane manifest. Readback failure restores the old wrapper and config and
retains the old runner. An unverifiable rollback stops admission.

The live supervisor keeps its PID, lease protocol and aggregate progress.
It adopts the validated installed config digest and canary policy while
it still holds the lane lease. An edit outside that boundary remains
config drift. It loads the installed runner in the same process and carries the same
cohort predicate and remaining tranche row and spend limits into the next
run. An existing judgment stop still requires a decision. The process
starts with its installed supervisor kernel, so changes to that kernel
take effect on the next start. A supervisor started before this protocol
needs one quiet-boundary bootstrap swap.

## Pending Monid acknowledgements

`status --full` and `status --acks` read the registry and ledger locally
to show unresolved Monid originals by lane, tool and route. Ages come
from the original submission time. The table separates leases eligible
for expiry from archived claims still held for original reconciliation.
Expiry preserves the original input and reservation. Unattributed
registry claims are outside the per-lane counts.

## Contact queue and route attribution

A sealed factory discovery adapter binds a provider bucket when it claims a ticket. A second lane can hold a disjoint bucket, and conflicting claims retain FIFO order. An adapter can claim a configured alternative immediately when another lane holds its preferred bucket. If no alternative can enter, the ordinary FIFO path retains control. Legacy serial holders remain exclusive while older releases are in service. Provider rates and response budgets apply independently of the ticket.

The contacts board shows grants and waiters per bucket. The hourly mailbox board counts distinct current mailbox values on fresh contact completions and reports each existing `contact_source` route. Evidence suffixes do not split a route, and a missing source is unattributed. The same mailbox can appear under multiple routes if separate records attribute it differently; the agency total is deduplicated independently.

### Transport recovery on sealed discovery routes

A sealed adapter can opt its contact step into original-only recovery. The first failed attempt records a five-minute cooldown. Unresolved readbacks extend it to 15, 45 and 135 minutes, then cap at six hours. The pipeline event and factory run receipt carry the attempt ordinal and wake time. The full board shows unresolved, cooling and eligible work. Older recorded provider-transport holds use their first five-minute boundary when the sealed adapter supports recovery.

While a row is recovering, its native provider command reads the exact registry claim, checks terminal run and ledger evidence and can settle the original reservation. A sealed provider adapter may persist an idempotency key, exact request digest, account scope and original reservation before admission. After a complete acknowledgement read finds no match, the adapter may replay those same bytes and key once within the provider's guaranteed window and the original budget. A response that could still represent more than one original, an incomplete read, an expired key or an originally unkeyed submission remains GET-only. A mismatched request or unknown billed cost keeps the row held. The ordinary pipeline resumes downstream once the exact result passes native contact checks. Other rows can advance during the cooldown.

### Sealed direct provider pools

A lane adapter may give direct provider keys named slots alongside the existing contact provider. A request claims the least-loaded eligible key with budget headroom and queues its immutable alias in FIFO order. Endpoint pace belongs to that key, with independent key and account aggregate rates. A provider throttle halves just the throttled key's endpoint pace. The normal contact gate continues to consume the normalized result.

The adapter reserves the configured vendor credit estimate in the existing ledger before sending, under key, account, lane, run and agency limits. An exact existing claim takes precedence over alternate transports and keys. A lost direct response retains its original reservation and prevents a replacement. Receipts carry transport and key alias. The full board shows per-key grants, waiters and attributed mailboxes in the last hour.

### Sealed discovery admission and zero results

A sealed lane adapter can sort rows at its contact admission station using a deterministic score from fields already present on the row. More advanced work keeps its station precedence, and cohort and review filters apply before scoring. Ties preserve the existing row order. The selected order carries through to native batch admission.

A provider's explicit zero-address result can defer a row as `no_known_mailboxes`. The receipt stores a hash of the row's site evidence. The factory skips that hold while the evidence remains current. A changed website or fetched evidence reopens the ordinary contact path. An unknown or malformed provider response uses the provider-error and original-custody path. A lane adapter can use an already published address under its existing first-party and custody rules, with ordinary verification still required.
