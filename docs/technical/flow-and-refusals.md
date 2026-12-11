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
Both the terminal event and the sampled batch retain that fingerprint.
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

The usual board shows stations, a spend/refusal summary, flow and stop
flags, and the canary state. Topic flags combine, and `--full` selects all
the standard topics.

| Flag | Observation |
| --- | --- |
| `--stages` | Waiting count, median and oldest age, advances in the last hour, observed yield |
| `--stage ID` | Exact waiting IDs and ages plus the station's ten most recent refusals |
| `--refusals` | Counts by code, over `--since 1h` by default; accepts minutes, hours or days |
| `--spend` | Stored costs today, open reservations, configured AO list LLM share where available |
| `--wallets` | Local timestamped wallet observations, or unobserved |
| `--canary` | Confidence, sample fraction, next batch distance, recent judgments and stop state |
| `--stalls` | Stall and andon flags and elapsed time since the last advancement |
| `--yield` | Station passes, rejects and pass fraction since observation began |

Wallet snapshots, when supplied, are a local `.outbound/wallet-balances.json`
array of `{wallet, balance_usd, observed_at}` objects. AO displays the most
recent observation for each wallet at the cutoff. It makes zero provider
requests. A pipeline log saying a downstream step was skipped does not
establish a station entry. Historical times before station instrumentation
remain unobserved. A station detail may list the latest historical
unresolved-dependency observations separately from measured waiting.

A station with waiting records raises `STALL` when both the oldest wait
and the period since its last observed pass exceed five times its median
completed pass cycle, with a ten-minute minimum. When the station has
no observed pass, AO measures from the oldest waiting entry and uses the
ten-minute floor. `ao status` exits nonzero for a stall or an andon stop,
including when the requested sections omit those flags.
