import { createSupabaseClient } from '../../lib/supabase';
import { isTerminalSubscriptionStatus, TERMINAL_SUBSCRIPTION_STATUSES, UNPAID_PLAN } from '../../lib/billing';
import type { BillingStatus, ApiKeyTier, OrgType } from '../../lib/types';
import { ApiKeyTierSchema } from '../../lib/types/schemas';
import { DEAD_LETTER_INITIAL_RETRY_DELAY_MS, DEAD_LETTER_MAX_RETRIES } from '../../constants';

/**
 * Shape passed to and returned from the `subscriptions` upsert. `id` is absent on insert
 * (Postgres generates it) and present in the response, since the client requests
 * `return=representation` — that returned id is what populates
 * `organizations.active_subscription_id`.
 */
interface SubscriptionUpsertRow extends Record<string, unknown> {
  id?: string;
  organization_id: string;
  stripe_subscription_id: string;
  stripe_price_id: string | null;
  status: string;
  current_period_start?: string;
  current_period_end?: string;
  cancel_at_period_end?: boolean;
  created_at?: string;
  updated_at: string;
}

/** PostgREST filters selecting a live (non-terminal) subscription; derived so the policy lives in billing.ts. */
const LIVE_STATUS_FILTERS = TERMINAL_SUBSCRIPTION_STATUSES.map((value) => ({
  column: 'status',
  operator: 'neq' as const,
  value,
}));

/** Current billing period as ISO-8601 timestamps, taken from the first subscription item. */
export interface SubscriptionPeriod {
  start: string;
  end: string;
}

/**
 * Projection of the `webhook_dead_letters` row used by fetchPendingDeadLetters.
 * Contains only the 6 columns selected in the DB query. The canonical full-row
 * shape is the table itself, supabase/migrations/20260321000000_add_webhook_dead_letters.sql,
 * which also carries `error_message`, `next_retry_at`, `status`, `created_at` and
 * `resolved_at`. `payload` is typed as `unknown` here because the Supabase client
 * returns JSON as unknown; narrow it at the point of use.
 */
export interface DeadLetter extends Record<string, unknown> {
  id: string;
  stripe_event_id: string;
  event_type: string;
  payload: unknown;
  retry_count: number;
  max_retries: number;
}

/** A `subscriptions` row as the daily Stripe comparison reads it. */
export interface LiveSubscriptionRow extends Record<string, unknown> {
  organization_id: string;
  stripe_subscription_id: string;
  status: string;
}

/** An org's billing columns as the daily Stripe comparison reads them. */
export interface OrgBillingRow extends Record<string, unknown> {
  id: string;
  stripe_customer_id: string | null;
  billing_status: string | null;
  current_plan: string | null;
}

/** Values per PostgREST `in` list: 100 Stripe or UUID ids keep a URL under 4 KiB. */
const ORG_IN_LIST_CHUNK = 100;

/** `current_plan` values that mean the starter plan: its key, and `free`, the legacy alias and column default. */
const STARTER_PLAN_VALUES = [UNPAID_PLAN, 'free'];
/** Org types that hold billing. A parent organization sits above them and is never billed itself. */
const BILLABLE_ORG_TYPES: readonly OrgType[] = ['personal', 'team'];

type OkVoid = { ok: true };
type Err = { ok: false; error: string };
type VoidResult = OkVoid | Err;

function toVoidResult(result: { ok: true } | Err): VoidResult {
  return result.ok ? { ok: true } : { ok: false, error: result.error };
}

export function createSupabaseAdmin(supabaseUrl: string, serviceRoleKey: string) {
  const sb = createSupabaseClient(supabaseUrl, serviceRoleKey);

  /**
   * Link a Stripe customer to an org that has none. The `is.null` filter makes this a
   * no-op for an org that is already linked: overwriting its customer id would orphan
   * the original subscription, which keeps billing with no org row reaching it.
   * `linked` is false when no row matched (no such org, or one already linked).
   */
  async function linkStripeCustomerIfUnlinked(
    orgId: string,
    stripeCustomerId: string,
  ): Promise<{ ok: true; linked: boolean } | Err> {
    const result = await sb.update<{ id: string; stripe_customer_id: string | null }>(
      'organizations',
      { stripe_customer_id: stripeCustomerId },
      [
        { column: 'id', operator: 'eq', value: orgId },
        { column: 'stripe_customer_id', operator: 'is', value: null },
      ],
    );
    if (!result.ok) return { ok: false, error: result.error };
    return { ok: true, linked: (result.data?.length ?? 0) > 0 };
  }

  /**
   * Create or update subscription row for an org.
   *
   * Conflict key: (organization_id)
   * - Handles duplicate customer.subscription.updated events via last-write-wins.
   * - Design assumption: one subscription row per org, enforced by the
   *   subscriptions_organization_id_key UNIQUE constraint (migration 20260731000000).
   * - Plan upgrades/downgrades reuse the same stripe_subscription_id and only change
   *   stripe_price_id. The upsert correctly overwrites the price on conflict — no special
   *   handling is needed for rapid price changes; the final event's price wins.
   * - Free→paid upgrades may issue a new stripe_subscription_id. The prior row is
   *   soft-deleted (status='canceled') below and then overwritten by the upsert, since
   *   the org already owns the conflicting row.
   *
   * This was previously (organization_id, stripe_subscription_id), for which no unique
   * index existed. Postgres requires an index matching the conflict target exactly, so
   * every customer.subscription.updated event failed with 42P10 and was dead-lettered
   * until 2026-07-31 — a latent bug, since this account saw no real subscription traffic
   * before then. Conflicting on organization_id alone matches the constraint that exists.
   */
  async function upsertSubscription(
    orgId: string,
    stripeSubscriptionId: string,
    stripePriceId: string | null,
    status: string,
    period?: SubscriptionPeriod,
    cancelAtPeriodEnd?: boolean,
  ): Promise<VoidResult> {
    const now = new Date().toISOString();
    // Soft-delete prior active subscriptions with a different ID (free→paid upgrade path).
    const cancelResult = await sb.update(
      'subscriptions',
      { status: 'canceled', updated_at: now },
      [
        { column: 'organization_id', operator: 'eq', value: orgId },
        { column: 'stripe_subscription_id', operator: 'neq', value: stripeSubscriptionId },
        { column: 'status', operator: 'neq', value: 'canceled' },
      ],
    );
    if (!cancelResult.ok) {
      return { ok: false, error: cancelResult.error };
    }
    // `id` is optional on the way in (Postgres generates it) but present on the way back,
    // because the client upserts with `return=representation`.
    const result = await sb.upsert<SubscriptionUpsertRow>(
      'subscriptions',
      {
        organization_id: orgId,
        stripe_subscription_id: stripeSubscriptionId,
        stripe_price_id: stripePriceId,
        status,
        // Omitted rather than nulled when unknown: the upsert merges duplicates, so a
        // Checkout stub (no items yet) must not erase a period a later event wrote.
        ...(period ? { current_period_start: period.start, current_period_end: period.end } : {}),
        // Nothing wrote this column before 2026-12-22, so it read false for a subscription
        // that was about to end. Omitted when unknown, as the period is.
        ...(cancelAtPeriodEnd !== undefined ? { cancel_at_period_end: cancelAtPeriodEnd } : {}),
        // UA05: omit created_at so the column keeps the first-insert value on conflict.
        // The column has `default now()`, so inserts always stamp it; the upsert's
        // merge-duplicates strategy only sets columns present in the body.
        updated_at: now,
      },
      'organization_id',
    );
    if (!result.ok) {
      return toVoidResult(result);
    }

    // Point the org at its current subscription row. Nothing wrote
    // `organizations.active_subscription_id` before 2026-08-01 — not this Worker, not
    // api-gateway, not any DB trigger — so the FK sat permanently null even for paying
    // orgs, and `team-inventoryai-io` was observed with a live subscription row and a
    // null pointer. Doing it here rather than per-handler covers all three writers
    // (checkout.session.completed, customer.subscription.updated, .deleted), which all
    // funnel through this function.
    //
    // The upsert returns representation, so the row id is already in hand — no extra
    // round-trip. Terminal statuses clear the pointer instead of setting it; see
    // isTerminalSubscriptionStatus for why that is not simply `!isEntitled`.
    const subscriptionRowId = result.data?.[0]?.id;
    const linkResult = await sb.update(
      'organizations',
      {
        active_subscription_id: isTerminalSubscriptionStatus(status)
          ? null
          : (subscriptionRowId ?? null),
      },
      [{ column: 'id', operator: 'eq', value: orgId }],
    );
    return toVoidResult(linkResult);
  }

  /**
   * Update org billing status and plan.
   */
  async function updateOrgBillingStatus(
    orgId: string,
    billingStatus: BillingStatus,
    planKey?: ApiKeyTier,
    bumpQuotaVersion?: boolean,
  ): Promise<VoidResult> {
    const updates: Record<string, unknown> = { billing_status: billingStatus };

    if (planKey) {
      updates.current_plan = planKey;
    }

    if (bumpQuotaVersion) {
      updates.quota_version = Date.now();
    }

    const result = await sb.update(
      'organizations',
      updates,
      [{ column: 'id', operator: 'eq', value: orgId }],
    );
    return toVoidResult(result);
  }

  /**
   * The Stripe price id → plan key map, from the `plans` table. A plan with no price
   * (billed by contract) has no entry; a key this Worker does not know is skipped.
   */
  async function loadPriceToPlan(): Promise<{ ok: true; priceToPlan: Record<string, ApiKeyTier> } | Err> {
    const result = await sb.query<{ key: string; stripe_price_id: string | null }>('plans', {
      select: 'key, stripe_price_id',
    });
    if (!result.ok) return { ok: false, error: result.error };

    const priceToPlan: Record<string, ApiKeyTier> = {};
    for (const { key, stripe_price_id: priceId } of result.data) {
      if (!priceId) continue;
      const plan = ApiKeyTierSchema.safeParse(key);
      if (plan.success) {
        priceToPlan[priceId] = plan.data;
      } else {
        console.warn(`plans: unknown plan key "${key}" for price "${priceId}", skipping`);
      }
    }
    return { ok: true, priceToPlan };
  }

  /**
   * Find organization by Stripe customer ID.
   */
  async function findOrgByStripeCustomerId(
    stripeCustomerId: string,
  ): Promise<{ ok: true; orgId: string | null } | Err> {
    const result = await sb.query<{ id: string }>('organizations', {
      select: 'id',
      filters: [{ column: 'stripe_customer_id', operator: 'eq', value: stripeCustomerId }],
      limit: 1,
      single: true,
    });

    if (!result.ok) {
      return { ok: false, error: result.error };
    }

    return { ok: true, orgId: result.data?.id ?? null };
  }

  /**
   * Check whether a Stripe event has already been processed (idempotency guard).
   * Returns a union to distinguish DB failures from "not yet processed".
   */
  async function isEventProcessed(
    stripeEventId: string,
  ): Promise<{ ok: true; processed: boolean } | { ok: false; error: string }> {
    const result = await sb.query('webhook_events_log', {
      select: 'id',
      filters: [{ column: 'stripe_event_id', operator: 'eq', value: stripeEventId }],
      limit: 1,
      single: true,
    });
    if (!result.ok) return { ok: false, error: result.error };
    return { ok: true, processed: result.data !== null };
  }

  /**
   * Record a processed Stripe event via INSERT … ON CONFLICT DO NOTHING.
   *
   * Returns `{ ok: true; claimed: true }` when the row was newly inserted (this
   * request owns the event), or `{ ok: true; claimed: false }` when another
   * request already inserted the same stripe_event_id (duplicate — skip).
   *
   * This replaces the two-step check-then-act pattern (`isEventProcessed` +
   * `logProcessedEvent`) with a single atomic DB round-trip, eliminating the
   * race window in which two concurrent deliveries could both see "not processed"
   * and both execute the handler.
   *
   * Called only after the event's handler succeeded (sign-up review S5), so a row here
   * means the event was processed, not merely received.
   */
  async function claimEvent(
    stripeEventId: string,
    eventType: string,
  ): Promise<{ ok: true; claimed: boolean } | { ok: false; error: string }> {
    const result = await sb.insertOrIgnore(
      'webhook_events_log',
      {
        stripe_event_id: stripeEventId,
        event_type: eventType,
        processed_at: new Date().toISOString(),
      },
      'stripe_event_id',
    );
    if (!result.ok) return result;
    return { ok: true, claimed: result.data.length > 0 };
  }

  /**
   * Write a failed event to the dead letter queue for later retry.
   * Uses next_retry_at = now + 1 min for the first attempt.
   *
   * An upsert on `stripe_event_id`, which is unique: a second delivery of an event that
   * already has a dead letter (a duplicate from Stripe, or an operator's resend) re-arms
   * that row as `pending` with a fresh retry budget. A plain insert answered 23505 there,
   * which read as "the dead letter could not be written": 500, a misleading ALERT, and an
   * abandoned event that no resend could ever retry. A `resolved` row cannot reach this:
   * its event is in `webhook_events_log`, and the caller skips a processed event first.
   */
  async function addDeadLetter(
    stripeEventId: string,
    eventType: string,
    payload: unknown,
    errorMessage: string,
  ): Promise<VoidResult> {
    const nextRetryAt = new Date(Date.now() + DEAD_LETTER_INITIAL_RETRY_DELAY_MS).toISOString();
    const result = await sb.upsert(
      'webhook_dead_letters',
      {
        stripe_event_id: stripeEventId,
        event_type: eventType,
        payload,
        error_message: errorMessage,
        retry_count: 0,
        max_retries: DEAD_LETTER_MAX_RETRIES,
        next_retry_at: nextRetryAt,
        status: 'pending',
        resolved_at: null,
        // created_at is omitted: the column defaults to now() on insert, and merge-duplicates
        // sets only the columns in the body, so a re-armed row keeps its first failure's time.
      },
      'stripe_event_id',
    );
    return toVoidResult(result);
  }

  /**
   * Fetch dead letters due for retry (status=pending, next_retry_at <= now, retry_count < max_retries).
   * Filters on next_retry_at to respect exponential backoff timing.
   */
  async function fetchPendingDeadLetters(limit = 50): Promise<DeadLetter[]> {
    const now = new Date().toISOString();
    const result = await sb.query<DeadLetter>('webhook_dead_letters', {
      select: 'id, stripe_event_id, event_type, payload, retry_count, max_retries',
      filters: [
        { column: 'status', operator: 'eq', value: 'pending' },
        { column: 'next_retry_at', operator: 'lte', value: now },
        { column: 'retry_count', operator: 'lt', value: DEAD_LETTER_MAX_RETRIES },
      ],
      order: { column: 'created_at', ascending: true },
      limit,
    });
    if (!result.ok) {
      console.error('fetchPendingDeadLetters DB error:', result.error);
      return [];
    }
    // PostgREST always returns an array, but the client wraps any non-array
    // body in one (e.g. a malformed null response surfaces as [null]).
    // Filter to objects only so the retry loop never sees a phantom entry.
    return result.data.filter((dl): dl is DeadLetter => dl !== null && typeof dl === 'object');
  }

  /** Close a dead letter for good, stamping when. */
  async function closeDeadLetter(id: string, status: 'resolved' | 'abandoned'): Promise<VoidResult> {
    const result = await sb.update(
      'webhook_dead_letters',
      { status, resolved_at: new Date().toISOString() },
      [{ column: 'id', operator: 'eq', value: id }],
    );
    return toVoidResult(result);
  }

  /** Mark a dead letter as resolved (successfully retried). */
  function resolveDeadLetter(id: string): Promise<VoidResult> {
    return closeDeadLetter(id, 'resolved');
  }

  /** Increment retry count; abandon if max_retries reached. */
  async function failDeadLetter(id: string, retryCount: number, maxRetries: number, errorMessage: string): Promise<VoidResult> {
    const newCount = retryCount + 1;
    const newStatus = newCount >= maxRetries ? 'abandoned' : 'pending';
    const updates: Record<string, unknown> = {
      retry_count: newCount,
      error_message: errorMessage,
      status: newStatus,
    };
    // Only set next_retry_at if still pending (not abandoned)
    if (newStatus === 'pending') {
      updates.next_retry_at = new Date(Date.now() + Math.pow(2, retryCount) * DEAD_LETTER_INITIAL_RETRY_DELAY_MS).toISOString();
    }
    const result = await sb.update(
      'webhook_dead_letters',
      updates,
      [{ column: 'id', operator: 'eq', value: id }],
    );
    return toVoidResult(result);
  }

  /** Abandon a dead letter that has no registered handler. */
  function abandonDeadLetter(id: string): Promise<VoidResult> {
    return closeDeadLetter(id, 'abandoned');
  }

  /**
   * Subscription rows that are not terminal (`canceled`, `incomplete_expired`): those the
   * database still treats as live, for the daily comparison with Stripe (S5).
   */
  async function listLiveSubscriptionRows(): Promise<{ ok: true; rows: LiveSubscriptionRow[] } | Err> {
    // Every live row, so in pages: a plain `query` stops at the server's row cap without
    // saying so, and the comparison would report each subscription past it as drift.
    // `organization_id` is unique in `subscriptions`, so it identifies a row.
    const result = await sb.queryAll<LiveSubscriptionRow>('subscriptions', {
      select: 'organization_id, stripe_subscription_id, status',
      filters: LIVE_STATUS_FILTERS,
      order: { column: 'organization_id' },
    });
    if (!result.ok) return { ok: false, error: result.error };
    return { ok: true, rows: result.data };
  }

  /**
   * The Stripe id of the org's live (non-terminal) subscription row, or null when it has none.
   * `subscriptions` holds one row per org, so this is the subscription the org currently has.
   */
  function findLiveSubscriptionId(
    orgId: string,
  ): Promise<{ ok: true; stripeSubscriptionId: string | null } | Err> {
    return findSubscriptionId(orgId, LIVE_STATUS_FILTERS);
  }

  /**
   * The subscription the org holds right now, regardless of status. `subscriptions` has at most
   * one row per org; this is used to detect stale events when the live subscription itself is
   * in a terminal state (so `findLiveSubscriptionId` would return `null`).
   */
  function findCurrentSubscriptionId(
    orgId: string,
  ): Promise<{ ok: true; stripeSubscriptionId: string | null } | Err> {
    return findSubscriptionId(orgId, []);
  }

  /** The Stripe id on the org's one `subscriptions` row, narrowed by `statusFilters`; null when none matches. */
  async function findSubscriptionId(
    orgId: string,
    statusFilters: typeof LIVE_STATUS_FILTERS,
  ): Promise<{ ok: true; stripeSubscriptionId: string | null } | Err> {
    const result = await sb.query<{ stripe_subscription_id: string }>('subscriptions', {
      select: 'stripe_subscription_id',
      filters: [{ column: 'organization_id', operator: 'eq', value: orgId }, ...statusFilters],
      limit: 1,
      single: true,
    });
    if (!result.ok) return { ok: false, error: result.error };
    return { ok: true, stripeSubscriptionId: result.data?.stripe_subscription_id ?? null };
  }

  /**
   * The billing state of every org whose `column` is in `values`, read in chunks so the
   * `in` list stays inside a URL.
   */
  async function findOrgBillingBy(
    column: 'id' | 'stripe_customer_id',
    values: readonly string[],
  ): Promise<{ ok: true; orgs: OrgBillingRow[] } | Err> {
    const orgs: OrgBillingRow[] = [];
    for (let i = 0; i < values.length; i += ORG_IN_LIST_CHUNK) {
      const result = await sb.query<OrgBillingRow>('organizations', {
        select: 'id, stripe_customer_id, billing_status, current_plan',
        filters: [{ column, operator: 'in', value: values.slice(i, i + ORG_IN_LIST_CHUNK) }],
      });
      if (!result.ok) return { ok: false, error: result.error };
      orgs.push(...result.data);
    }
    return { ok: true, orgs };
  }

  /** The Stripe price backing `plan`, or null when its `plans` row is missing or has none. */
  async function loadPlanPriceId(plan: ApiKeyTier): Promise<{ ok: true; priceId: string | null } | Err> {
    const result = await sb.query<{ stripe_price_id: string | null }>('plans', {
      select: 'stripe_price_id',
      filters: [{ column: 'key', operator: 'eq', value: plan }],
      limit: 1,
      single: true,
    });
    if (!result.ok) return { ok: false, error: result.error };
    return { ok: true, priceId: result.data?.stripe_price_id ?? null };
  }

  /**
   * Orgs on the starter plan that Stripe does not know: no customer, so no checkout was
   * ever opened for them, and `inactive`, which is all an org without a customer can be
   * (`organizations_billing_status_requires_customer`). Created within the given bounds,
   * oldest first, at most `limit`.
   */
  async function listStarterOrgsWithoutCustomer(
    createdFrom: string,
    createdUntil: string,
    limit: number,
  ): Promise<{ ok: true; orgIds: string[] } | Err> {
    const result = await sb.query<{ id: string }>('organizations', {
      select: 'id',
      filters: [
        { column: 'stripe_customer_id', operator: 'is', value: null },
        { column: 'billing_status', operator: 'eq', value: 'inactive' },
        { column: 'current_plan', operator: 'in', value: STARTER_PLAN_VALUES },
        { column: 'type', operator: 'in', value: BILLABLE_ORG_TYPES },
        { column: 'created_at', operator: 'gte', value: createdFrom },
        { column: 'created_at', operator: 'lte', value: createdUntil },
      ],
      order: { column: 'created_at', ascending: true },
      limit,
    });
    if (!result.ok) return { ok: false, error: result.error };
    return { ok: true, orgIds: result.data.map((org) => org.id) };
  }

  return {
    linkStripeCustomerIfUnlinked,
    upsertSubscription,
    updateOrgBillingStatus,
    findOrgByStripeCustomerId,
    loadPriceToPlan,
    loadPlanPriceId,
    listStarterOrgsWithoutCustomer,
    isEventProcessed,
    claimEvent,
    addDeadLetter,
    fetchPendingDeadLetters,
    resolveDeadLetter,
    failDeadLetter,
    abandonDeadLetter,
    listLiveSubscriptionRows,
    findLiveSubscriptionId,
    findCurrentSubscriptionId,
    findOrgBillingBy,
  };
}

export type SupabaseAdmin = ReturnType<typeof createSupabaseAdmin>;
