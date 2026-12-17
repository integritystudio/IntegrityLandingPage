# Webhook Dead Letter Architecture

## Overview

The Stripe webhook system uses a two-layer retry model:

1. **Stripe layer:** Stripe retries anything that is not a 2xx. Since 2026-12-09 (observability-toolkit sign-up review S5, reversing CR21) the Worker handles each event **before** it answers; nothing runs in `ctx.waitUntil`. It verifies the signature, skips an event `webhook_events_log` already holds (`200 {ok: true, processed: false, skipped: true, reason: 'already_processed'}`), runs the handler, and only then records the event (`claimEvent`: `INSERT … ON CONFLICT DO NOTHING`). Stripe's retry takes over on a bad signature, a failed idempotency read, a failed processed-log write after success, and a dead letter that cannot be written.
2. **Dead letter queue:** When the handler fails, the event is written to `webhook_dead_letters` before the response (`200 {ok: true, processed: false, deadLettered: true}`). A reconciliation cron (every 15 min) retries pending dead letters with exponential backoff (`2^retry_count × 1 min`, up to `DEAD_LETTER_MAX_RETRIES = 5`).
3. **Daily comparison with Stripe** (`30 6 * * *`, `src/stripe-reconcile.ts`): lists Stripe's subscriptions and logs `ALERT stripe_reconcile_drift` for each difference from `organizations` and `subscriptions`, so an event Stripe never delivered is still found. Report only; it needs `STRIPE_SECRET_KEY`.

**Why CR21 was reversed.** CR21 answered 2xx first, on Stripe's advice to respond quickly. But a handler cut off inside `waitUntil` (time limit, deploy) left the event claimed with no dead letter and no Stripe retry, a failed dead-letter write was only logged, and a failed un-claim made the cron resolve the dead letter unprocessed. The handlers make a few Supabase round trips and at most one Stripe read. If one is slow enough that Stripe times out, Stripe retries: the event is not yet logged, so it runs again, which is safe because every handler is idempotent.

**Stale events.** Stripe does not order its events, and a dead-lettered one is replayed by the 15-minute cron after the customer may have resubscribed. `subscriptions` holds **one row per org** (`on_conflict=organization_id`), and `upsertSubscription` first cancels every row whose Stripe id differs, so writing a terminal state for the *old* subscription would overwrite the live one, clear `organizations.active_subscription_id` and downgrade an org that is still paying. `staleForOrg` (`handlers/subscription.ts`) prevents it: a `customer.subscription.deleted`, or any write whose state is terminal (`canceled`, `incomplete_expired`), is ignored with a `console.warn` (`Ignoring a terminal write for <sub>: org <org> now holds <sub>`) and answers `ok` when the org holds a *different* live subscription (`findLiveSubscriptionId`). The org's own subscription, or none, goes through, and so does a live-to-live replacement (the upgrade path). The state checked is the one about to be written, which is Stripe's own when a reader is bound, so a replayed `active` event for a subscription Stripe now reports `canceled` is caught. A failed lookup fails the event, so it is dead-lettered and retried. Replay order among dead letters (`payload.created`) does not help here: it cannot see an event that was processed live.

**Invoices with no subscription** (one-off charges, setup intents) are a skip on every path, with or without a Stripe reader: the handler logs `<type> <event id> has no subscription; no org state to change` and answers `ok`, so nothing dead-letters and no org state changes. The line carries the event id because the same shape is what a Stripe payload change looks like (CR27).

**Alerts.** Lines opening `ALERT <kind>` (`src/alert.ts`): `stripe_dead_letter_write_failed`, `stripe_dead_letter_abandoned` (its last retry failed, or no handler), `stripe_reconcile_failed`, `stripe_reconcile_drift`. The daily `worker-signals` workflow fails, and so emails the repo owner, when any appears in the last 26 hours (SIGNAL 7, `docs/observability-signals.md`).

---

## Failure Modes and Retry Behavior

There are two distinct failure paths once an event has been claimed:

### Path A: Handler failure

**What happens:** The business logic handler (`handleCheckoutSessionCompleted`, etc.) returns `ok: false`, or throws — `processEvent` converts a throw into `ok: false` so it takes the same path.

**In `handleWebhook`:** the event is not logged as processed. `addDeadLetter(eventId, eventType, payload, error)` writes the row with `retry_count = 0`, `max_retries = 5`, `next_retry_at = now + 1 min`, then the Worker answers 200. If the dead-letter insert fails, it logs `ALERT stripe_dead_letter_write_failed` and answers 500, so Stripe keeps the event and retries it.

**In reconciliation cron:** the handler runs again; on `ok: false`, `failDeadLetter(id, retry_count, max_retries, error)` increments `retry_count` and sets the next backoff. When `retry_count >= max_retries` the dead letter is abandoned and `ALERT stripe_dead_letter_abandoned` is logged.

**Operator signal:** Dead letter row accumulates a rising `retry_count` with the handler error in `error_message`.

### Path B: Claim failure after a successful retry (handler succeeded, claim write failed)

**What happens:** In the cron, the handler returns `ok: true` but `claimEvent` — the write that records the event as processed — returns a DB error.

**In reconciliation cron:** the cron logs and `continue`s. It does **not** call `failDeadLetter`, so `retry_count` is not incremented, and it does not resolve the row. `claimed: false` (another cron tick already claimed it) is *not* an error: the event is logged, so the row is resolved normally.

**Operator signal:** Dead letter row stays pending with `retry_count` unchanged. Without inspecting the cron logs it is indistinguishable from a dead letter awaiting its first retry.

The webhook path has a Path B too: when the handler succeeds and the processed-log write fails, it answers 500 and Stripe retries; the handler runs again, idempotently. The hazard of the CR21 design, an `unclaimEvent` failure that made the cron resolve a dead letter without retrying, is gone with `unclaimEvent`: a row in `webhook_events_log` is written only after success.

---

## Accepted Assumptions (M38, M39)

### M38: Failure mode conflation

**Accepted assumption:** Handler failures and claim-write failures share the same dead letter row structure with no `failure_type` discriminator column. An operator querying `webhook_dead_letters` cannot distinguish "handler failed" from "handler succeeded but the claim write failed" by column alone.

**Accepted trade-off:** Both failure paths have reasonable retry behavior:
- Handler failures retry with exponential backoff until `max_retries` is reached.
- Claim-write failures retry on every cron tick without consuming `retry_count`, because the database write is expected to be transient infrastructure.

**If this becomes a problem:** Add a `failure_type` enum column (`handler_error` | `logging_error`) to `webhook_dead_letters` with separate backoff curves per type.

### M39: Indefinite pending on sustained database outage

**Accepted assumption:** When `claimEvent` fails repeatedly in the cron (e.g., sustained Supabase outage), the dead letter stays pending indefinitely — `retry_count` is never incremented, so `max_retries` is never reached, and the row is never abandoned.

**Rationale:** This is intentional. Abandoning a dead letter where the handler succeeded but the claim was never written would drop the event from the idempotency record. Indefinite pending is safer than silent abandonment.

**Handler idempotency requirement:** All handlers MUST be fully idempotent. A Path B dead letter causes the handler to run again on each cron tick until the claim write succeeds, so re-running a handler that already applied its DB write must produce no net effect.

**If sustained database failures occur:**
1. The dead letter stays in `pending` state with its original `error_message`.
2. The handler runs on each eligible cron tick (idempotent, so no duplicate side effects).
3. Once Supabase connectivity is restored, `claimEvent` succeeds, `resolveDeadLetter` is called, and the row is resolved normally.
4. If the write never recovers, a manual `resolveDeadLetter` call is required to clean up the row.

---

## Flow Diagrams

### Initial webhook processing (`handleWebhook` → `processEvent`)

```
Stripe POST /webhook
  ↓
verifyStripeSignature()
  ├─ invalid → 4xx (Stripe retries)
  ↓
isEventProcessed(eventId)
  ├─ DB error  → 500 "Failed to check idempotency"         ← Stripe retries
  ├─ processed → 200 {ok:true, processed:false, skipped:true, reason:'already_processed'}
  ↓ not processed
processEvent(event, db, reader)        ← runs BEFORE the response
  ├─ unknown event.type → ok
  ├─ ok: true  → claimEvent(eventId, eventType)
  │               ├─ DB error → 500 "Failed to record event" ← Stripe retries (idempotent)  [Path B]
  │               └─ ok       → 200 {ok:true, processed:true}
  └─ ok: false / threw → addDeadLetter(next_retry_at = now + 1 min)                     [Path A]
                          ├─ fails → ALERT stripe_dead_letter_write_failed, 500 ← Stripe retries
                          └─ ok    → 200 {ok:true, processed:false, deadLettered:true}
```

**Two concurrent deliveries** of one event may both run the handler; both write the same state, and `claimEvent`'s `ON CONFLICT DO NOTHING` keeps one log row.

### Reconciliation cron (every 15 min, `runReconciliation`)

```
fetchPendingDeadLetters(50)            ← status=pending, next_retry_at <= now, retry_count < max
  ↓ sorted by payload.created ascending (replay in Stripe's order)
for each dead letter:
  ↓
  isEventProcessed(stripe_event_id)
    ├─ DB error  → skip (fail-closed, no double-process)
    ├─ processed → resolveDeadLetter()   ← orphan cleanup (a prior resolve failed, or a duplicate delivery succeeded)
    └─ not processed → handler(event, db)
          ├─ unknown event_type → abandonDeadLetter() + ALERT ← removed from retry queue immediately
          ├─ ok: false → failDeadLetter() (retry_count++, backoff 2^n × 1 min)  [Path A retry]
          │               └─ last retry → ALERT stripe_dead_letter_abandoned
          └─ ok: true  → claimEvent()
                ├─ DB error      → continue (retry_count unchanged)             [Path B]
                └─ claimed (either value) → resolveDeadLetter()
                      └─ if resolveDeadLetter fails: leave pending; next run's isEventProcessed
                         guard detects event as processed and calls resolveDeadLetter again
```

**Note on `fetchPendingDeadLetters` timing:**

The cron queries with `next_retry_at <= now()`. `addDeadLetter` writes `next_retry_at = now() + 1 minute`, and `failDeadLetter` doubles the delay on each retry. This means:
- First cron tick after creation (if within the minute): dead letter is **excluded**
- Cron tick 1+ minutes later: dead letter is **included** and retried
- **Impact:** every dead letter has at least a 1-minute initial delay before its first cron retry

This backoff window gives transient infrastructure issues time to resolve before the retry. If immediate retry is needed, `next_retry_at` can be updated manually or the cron run by hand.

---

## Files

| File | Role |
|------|------|
| `workers/stripe-webhook/src/index.ts` | `handleWebhook` (verify → processed? → handle → log or dead-letter → respond), `runReconciliation` (15-min cron), `runStripeReconciliation` (daily cron) |
| `workers/stripe-webhook/src/stripe-reconcile.ts` | The daily comparison with Stripe; report only |
| `workers/stripe-webhook/src/alert.ts` | `ALERT <kind>` log lines |
| `workers/stripe-webhook/src/handlers/` | Business logic handlers (must be idempotent) |
| `workers/stripe-webhook/src/supabase.ts` | DB client: `claimEvent`, `isEventProcessed`, `listLiveSubscriptionRows`, `findLiveSubscriptionId`, `findOrgBillingBy`, `addDeadLetter`, `fetchPendingDeadLetters`, `failDeadLetter`, `resolveDeadLetter`, `abandonDeadLetter` |
| `workers/constants.ts` | `DEAD_LETTER_MAX_RETRIES`, `DEAD_LETTER_INITIAL_RETRY_DELAY_MS` |

---

## Testing

```bash
cd workers/stripe-webhook
npx vitest run
```

Tests cover handling before the response, logging only after success, duplicate suppression, dead letter creation on handler failure, reconciliation retry logic, a cron routing row for each of the 15 handled event types (a test asserts the table matches `HANDLED_EVENT_TYPES`), and the stale-event guard at handler level. The Supabase and Stripe layers are real code over a stubbed `fetch`; see `src/test-support.ts`.
