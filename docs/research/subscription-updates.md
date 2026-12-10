# Stripe Webhook Handler Design: Subscription Updates

> **Research record — implemented.** Shipped in `workers/stripe-webhook/src/handlers/subscription.ts` (`customer.subscription.updated`/`deleted`). Condensed from the original proposal; see [changelog 1.3](../changelog/1.3/CHANGELOG.md) "Superseded Design-Doc Reconciliation".

> **Corrected 2026-12-09: the two RPCs were never the write path.** The proposal had the handler call `update_org_billing` and `replace_entitlements`. The shipped handler calls neither: it updates `organizations` and upserts `subscriptions` directly with the service-role key (`workers/stripe-webhook/src/supabase.ts`), and it writes no `entitlements` rows. The two functions existed on production only, outside any migration, until `supabase/migrations/20261209020000_revoke_public_function_execute.sql` recorded them and limited them to `service_role`; `20261210010000_drop_unused_billing_rpcs.sql` then dropped both. Sections below are marked where the proposal and the code differ.

**Original date:** 2026-07-12 (pre-implementation) · **Domain:** Billing webhook architecture

---

## Overview

Design for the Stripe webhook handler covering subscription lifecycle events. The handler processes `customer.subscription.updated` and `customer.subscription.deleted`, updating billing status, syncing plan tier, and invalidating edge caches via `quota_version` bumps. The proposal also had it recompute `entitlements` rows; that part was not built (see the correction above).

**Responsibilities:**
1. Verify Stripe event authenticity (HMAC-SHA256 signature)
2. Idempotency via Stripe event ID tracking
3. Resolve organization by Stripe customer ID
4. Upsert subscription records (price, status)
5. Update org billing status and plan tier
6. ~~Recompute entitlements when plan changes~~ (proposed, not built: no handler writes `entitlements`)
7. Bump `quota_version` to invalidate caches
8. Handle edge cases (unknown plans, missing orgs, network failures)

## Architecture

```text
Stripe Dashboard / API (subscription updated/deleted)
        │
        ▼
Cloudflare Worker (POST /webhooks)
  1. Verify HMAC signature
  2. Check idempotency
  3. Resolve org by customer ID
  4. Upsert subscription
  5. Update billing + plan
  6. (proposed, not built: recompute entitlements)
  7. Bump quota_version
  8. Record event
        │
   ┌────┼──────────────┐
   ▼    ▼              ▼
Supabase (DB)   Durable Objects   Logs
                (quota invalidation)
```

## Database schema

**Idempotency table:**
```sql
CREATE TABLE stripe_events (
  id            TEXT PRIMARY KEY,       -- Stripe event ID (evt_1Abc...)
  event_type    TEXT NOT NULL,
  processed_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Cleanup: delete events older than 30 days (Stripe retry window is 3 days)
```

**Atomic RPCs (proposed, not used):** no code calls either function. Do not build on them: both are `SECURITY DEFINER` with no `search_path`, and since `20261209020000` only `service_role` may execute them.
- `update_org_billing(org_id, billing_status, plan_key?, bump_quota_version?)` — would update `organizations.billing_status`/`current_plan` and increment `quota_version` by one. The handler instead sends one `PATCH` on `organizations` and sets `quota_version` to `Date.now()`, so the function's `+ 1` would not even agree with the values the handler writes.
- `replace_entitlements(org_id, entitlements_jsonb)` — would delete an org's entitlement rows and insert a new set in one statement. The handler does not recompute entitlements at all (steps 7 and 6 of the flows below are marked as not built).

**Existing tables used (no schema changes required):**
- `organizations`: `stripe_customer_id`, `current_plan` (starter|growth|enterprise), `billing_status` (Stripe's subscription statuses, stored as sent: `active`, `trialing`, `past_due`, `canceled`, …), `quota_version`
- `subscriptions`: `organization_id`, `stripe_subscription_id` (unique), `stripe_price_id` (→ plan via the `plans` table; the proposal's `PRICE_TO_PLAN` constant was not built), `status`, timestamps
- `entitlements`: `organization_id`, `feature_key` (unique per org), `enabled`, `hard_limit`, `soft_limit`. The webhook never writes it, and it held no rows on production or dev on 2026-12-10. What an org may use follows its effective plan, derived on read (`effectivePlan` in `workers/lib/billing.ts`: `current_plan` while the billing status is `active` or `trialing`, otherwise `starter`).

## Handler flows

**`handleSubscriptionUpdated`:**
1. Validate event shape (customer ID, subscription ID, status)
2. Idempotency guard — skip if event ID already processed
3. Resolve org by Stripe customer ID
4. Extract price ID, resolve plan key from the `plans` table (proposed: a `PRICE_TO_PLAN` constant)
5. Upsert subscription record
6. Update org billing status + plan
7. ~~If plan changed (detected via `previous_attributes.items`), recompute entitlements~~ Not built. The handler does not look at `previous_attributes`: it reads the subscription from Stripe and writes its current status and plan on every event, then sets `quota_version`.
8. Mark event processed; return 200 OK

**`handleSubscriptionDeleted`:**
1. Validate event shape
2. Idempotency guard
3. Resolve org
4. Mark subscription canceled
5. Downgrade org to `starter` (the proposal's "free" plan)
6. ~~Recompute entitlements to free-tier limits~~ Not built. Step 5 sets `current_plan` to `starter` and `billing_status` to `canceled`; the limits follow from the plan.
7. Mark event processed

**Billing-status mapping:** Stripe subscription statuses map directly onto `organizations.billing_status`, with `trialing` treated as `active` (trialing users get full plan access, not a limited-access tier). As built, the status is stored as Stripe sends it (`trialing` stays `trialing`), and `isEntitled` in `workers/lib/billing.ts` treats `active` and `trialing` as paid. The proposal's split between status-only changes and plan changes (a full entitlement recompute) was not built: every event writes both status and plan.

**Entry point routing** (`workers/stripe-webhook/src/index.ts`): parse body → verify `stripe-signature` header via HMAC → reject replays outside a 5-minute window → route by `event.type` to the matching handler → unknown event types return `{ ok: true }` without processing → handler failures return 400 with the error, uncaught exceptions return 500.

## Idempotency and security considerations

- **Signature verification** is mandatory before any processing; unsigned/invalid requests get 401.
- **Replay protection** rejects events with a `created` timestamp outside a 5-minute window, independent of the idempotency table.
- **Idempotency is non-fatal** — if the `stripe_events` table is unavailable, events still process rather than blocking (graceful degradation over strict correctness).
- **Direct table updates, no RPC** (the proposal was RPC first with a direct-update fallback; only the direct update was built): the Worker writes `organizations` and `subscriptions` through PostgREST with the service-role key. There is no RPC call and so no fallback path, and the Worker has no dependency on a function migration.
- **No entitlement recompute** (proposed: a recompute whose failure would not fail the webhook). The handler writes `organizations` and `subscriptions` only, so there is no second write that can fail apart from billing state.
- **No plan-change detection** (proposed: `previous_attributes`). Each event writes the subscription's current status and plan.
- **The price to plan map is read from the `plans` table** (`loadPriceToPlan`), not from code (proposed: `PLAN_ENTITLEMENTS` in `plans.ts`, which does not exist). A price in no `plans` row sets the org to `starter`; if the subscription is entitled the event also fails, is dead-lettered and raises `stripe_unmapped_price`.
- **30-day idempotency cleanup window** — generous margin over Stripe's 3-day retry window.

## Key design decisions

| Decision | Rationale | Alternative |
|----------|-----------|--------------|
| Direct table updates with the service-role key (proposed: RPC + direct-update fallback) | No function migration to deploy before the Worker; one write path to test | RPCs `update_org_billing`/`replace_entitlements` (never called; closed to all but `service_role` by `20261209020000`, dropped by `20261210010000`) |
| Idempotency is non-fatal | Events still process if table missing | Fail the webhook if table missing |
| No entitlement rows written (proposed: recompute, failure non-fatal) | Limits follow the effective plan on read; nothing to repair | Recompute `entitlements` on each plan change |
| `trialing` → `active` | Trialing users get full plan access | Limited access during trial |
| Write current status and plan on every event (proposed: `previous_attributes` plan-change detection) | A late or replayed event cannot regress the state | Detect plan changes and write only then |
| Price to plan map in the `plans` table (proposed: `PLAN_ENTITLEMENTS` in code) | One place names each price; an unmapped price is caught and alerted | Plan definitions in code |
| 30-day cleanup window | Stripe retries max 3 days; safe margin | 3-day cleanup (risky if async jobs lag) |

## Testing coverage

Unit tests cover: idempotency (duplicate events produce no duplicate writes), unknown-plan handling, missing-org handling, and subscription-deleted downgrade (org set to `starter`, status `canceled`). That list is the proposal's; the suites as built are `workers/stripe-webhook/src/handlers/*.test.ts` and `src/index.test.ts`, and they have no entitlement or `previous_attributes` cases. An unmapped price no longer leaves the plan unchanged: it sets `starter` (see above).

Integration tests (staging, real Stripe) cover end-to-end upgrade/downgrade/cancellation flows and event-replay idempotency.

## Observability

Structured logs keyed by event type and `org_id`/`status`/`plan_key`; warnings for missing-org lookups. The proposal also listed an RPC-fallback warning and entitlement-recompute errors and a failure count; none exists, because there is no RPC call and no recompute. Proposed metrics: events processed by type, webhook latency (P50/P95/P99), idempotency cache hits, plan-change events by plan.

## Related documentation

- [TWO_LAYER_AUTH_ARCHITECTURE.md](../TWO_LAYER_AUTH_ARCHITECTURE.md) — auth context
- [DISASTER_RECOVERY_PLAN.md](../security/DISASTER_RECOVERY_PLAN.md) — webhook resilience & reconciliation
- [SECURITY_VULNERABILITY_REPORT.md](../security/SECURITY_VULNERABILITY_REPORT.md) — security considerations
- [Durable Object Quota Architecture](../DURABLE_OBJECT_QUOTA_ARCHITECTURE.md) — quota enforcement
