# Inspect an outbound line with canary batches

A list opts in through `outbound.yaml`. The defaults are shown here.

```yaml
canary:
  confidence: 0
  batch_size: 5
  pass_floor: 0.8
  first_at: 10
```

Confidence is an integer from 0 to 10. The sample fraction is
`(10 - confidence) / 10`. Confidence 0 samples at 100% after the initial
window. Confidence 5 samples at 50%. Confidence 10 pauses recurring
sampling. The first batch for a configuration draws `batch_size` distinct
records at random from its first `first_at` terminal arrivals, even at
confidence 10. `first_at` must be at least `batch_size`.

Each later batch draws the same number at random from the next
`ceil(batch_size / fraction)` terminal arrivals. Arrivals are ordered by
their stored terminal event. The window is consumed once, including records
that were not drawn. Batch sequence numbers increase across the list.
Every batch carries the configuration fingerprint under which its members
reached terminal. Changes to `outbound.yaml`, `lane.json` or `mcp.json` start
a separate arrival window. The same record is counted once per fingerprint.

- `ao canary list LIST` shows batches, current confidence, sampling fraction,
  the next batch's remaining arrivals and the recent verdicts.
- `ao canary show LIST SEQ` and `ao watch LIST next-canary` show each
  member's current contact name, title, email, person or shared-inbox type,
  readiness, mailbox verification and scoped identity verdict. The view
  uses the current active contact when it has a contact row, otherwise the
  primary contact row or the lead fields stored on the record. It shows a
  record verdict only for the mailbox it covers. General inboxes can have
  a blank name and title. The member also shows CMS match basis and
  operating model when stored. JSON includes the same fields. Recorded
  pipeline evidence stops at the member's terminal arrival. The batch
  fingerprint identifies the configuration in effect at allocation.
- `ao canary review LIST SEQ --verdict pass|fail --note TEXT` records the
  reviewer and a verdict. Compare the fraction of satisfactory sampled
  records against the batch's stored `pass_floor`. A fraction equal to the
  floor passes. For failures, use a note that describes a `one-off` or
  a `class` of defect. Use `--reviewer NAME` to identify the operator
  explicitly. Otherwise AO uses the local account name.

Each pass raises confidence by one point and each fail lowers it by one,
bounded to 0–10. AO applies the recorded verdicts in batch sequence. A verdict
changes the sampling policy and its stop state. Withdrawal and lead-state
decisions are separate actions.

Two adjacent failed batches stop new `ao run` and `ao pipeline` work. A
pending verdict between two failures leaves the decision open until that
batch has a verdict. `ao status` exposes the stop even if its selected
sections omit the canary table. `ao canary resume LIST --decision TEXT
--reviewer NAME` records a named decision and acknowledges the reviewed
sequence through that point. It retains all previous judgments and their
effect on confidence.

## What counts as an arrival

At opt-in, the clear baseline records eligible legacy clears without
using canary sample slots. The optional `canary.baseline_gate` names the
deterministic gate whose stored inputs prove clearance. Without it, AO
uses native clear history or the last field-check gate's recorded pass.

A record arrives when it first becomes cleared, or when it becomes cleared
again after a park or withdrawal. A memoized pass, repeated qualification,
or config change can update the evidence for a cleared row without creating
a new arrival. This keeps the review sample about newly cleared work even
when an operator rechecks many already-cleared rows.

Voiding an unreviewed batch invalidates its allocation. Its receipt and
members remain inspectable, and its verdict has no effect on confidence,
andon, or lead state. A member can be sampled on a future genuine arrival.
The default batch list shows the count of voided batches beside the active
review queue.
