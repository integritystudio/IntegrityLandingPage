import * as Sentry from '@sentry/cloudflare';
import type { SubscriptionPeriod, SupabaseAdmin } from '../supabase';
import type { HandlerResult, ApiKeyTier, StripeEvent } from '../../../lib/types';
import { MS_PER_SECOND } from '../../../lib/constants';
import { UNPAID_PLAN, cancelsAtPeriodEnd, isEntitled, isTerminalSubscriptionStatus, toBillingStatus } from '../../../lib/billing';
import { alert } from '../alert';
import { SubscriptionSchema, type Subscription, type SubscriptionItem } from '../stripe-schemas';
import type { SubscriptionReader } from '../stripe-api';
import { resolveOrgId } from './resolve-org';

/**
 * Billing period of a subscription item as ISO timestamps, or `undefined` when the
 * item carries neither bound. Stripe sends epoch seconds; the column is timestamptz.
 * Both bounds or nothing — a half-open period would be a Stripe payload bug, not a
 * state worth persisting.
 */
export function subscriptionPeriod(item: SubscriptionItem | undefined): SubscriptionPeriod | undefined {
  if (item?.current_period_start === undefined || item.current_period_end === undefined) return undefined;
  return {
    start: new Date(item.current_period_start * MS_PER_SECOND).toISOString(),
    end: new Date(item.current_period_end * MS_PER_SECOND).toISOString(),
  };
}


/**
 * Whether writing `subscriptionId` would clobber the org's current subscription. Stripe does
 * not order its events, and a dead-lettered one is replayed by the cron after the customer has
 * resubscribed, so an event for the subscription they replaced can arrive after the new one is
 * live. `subscriptions` holds one row per org: writing the old one cancels the live row, clears
 * `active_subscription_id` and downgrades an org that is still paying.
 *
 * Stale means the org holds a different subscription (live or terminal). The org's own current
 * subscription, or no subscription row at all, is never stale.
 */
async function staleForOrg(
  db: SupabaseAdmin,
  orgId: string,
  subscriptionId: string,
): Promise<{ ok: true; stale: boolean } | { ok: false; error: string }> {
  const live = await db.findLiveSubscriptionId(orgId);
  if (!live.ok) return { ok: false, error: `Failed to read the org's subscription: ${live.error}` };
  if (live.stripeSubscriptionId === subscriptionId) return { ok: true, stale: false };
  if (live.stripeSubscriptionId !== null) {
    console.warn(`Ignoring a terminal write for ${subscriptionId}: org ${orgId} now holds live ${live.stripeSubscriptionId}`);
    return { ok: true, stale: true };
  }
  // No live row: the org's current subscription may itself be terminal. Check all statuses so a
  // replayed event for a replaced subscription is caught even after the new one was also cancelled.
  const current = await db.findCurrentSubscriptionId(orgId);
  if (!current.ok) return { ok: false, error: `Failed to read the org's current subscription: ${current.error}` };
  if (current.stripeSubscriptionId === null || current.stripeSubscriptionId === subscriptionId) return { ok: true, stale: false };
  console.warn(`Ignoring a terminal write for ${subscriptionId}: org ${orgId} now holds ${current.stripeSubscriptionId}`);
  return { ok: true, stale: true };
}

// Status handling lives in `workers/lib/billing.ts`. `BillingStatus` mirrors Stripe's
// vocabulary, so storing a status needs no mapping here — `toBillingStatus` is a
// validated pass-through, and `isEntitled` holds the only policy decision.

/**
 * Write a subscription's state to its subscription row and its org: billing status, and
 * the plan its price maps to.
 *
 * A price in no `plans` row (sign-up review S7) never keeps the previous plan: until
 * 2026-12-10 it did, so an enterprise org that moved to a legacy or cheaper price the
 * table lacked stayed enterprise while paying less. Now the org gets `UNPAID_PLAN`, and
 * if the subscription is entitled the event fails after the write: it is dead-lettered,
 * an `ALERT stripe_unmapped_price` names the price, and a retry after an operator adds
 * the price to `plans` writes the right plan. A paying customer is under-served until
 * then, never over-served. Every unmapped write, entitled or not, is also reported to
 * Sentry as an error. A subscription with no item (a Checkout stub) has no price to
 * judge and leaves the plan as it is.
 */
export async function writeSubscriptionState(
  subscription: Subscription,
  db: SupabaseAdmin,
  priceToPlan: Record<string, ApiKeyTier>,
): Promise<HandlerResult> {
  const findResult = await resolveOrgId(subscription.customer, db, subscription.metadata?.org_id);
  if (!findResult.ok) return findResult;

  // Only a terminal write can clobber: a new live subscription replacing the old one is the
  // upgrade path and goes through. Checked on the state being written, which is Stripe's own
  // when a reader is bound, so a replayed "active" event for a subscription Stripe now says is
  // canceled is caught too.
  if (isTerminalSubscriptionStatus(subscription.status)) {
    const stale = await staleForOrg(db, findResult.orgId, subscription.id);
    if (!stale.ok) return stale;
    if (stale.stale) return { ok: true };
  }

  const firstItem = subscription.items?.data?.[0];
  if (firstItem) {
    const priceId: string = firstItem.price.id;
    const upsertResult = await db.upsertSubscription(
      findResult.orgId,
      subscription.id,
      priceId,
      subscription.status,
      subscriptionPeriod(firstItem),
      cancelsAtPeriodEnd(subscription),
    );
    if (!upsertResult.ok) {
      return { ok: false, error: `Failed to upsert subscription: ${upsertResult.error}` };
    }
  }

  const priceId = firstItem?.price.id;
  const mappedPlan = priceId ? priceToPlan[priceId] : undefined;
  const unmapped = priceId !== undefined && mappedPlan === undefined;
  const billingStatus = toBillingStatus(subscription.status);

  const updateResult = await db.updateOrgBillingStatus(
    findResult.orgId,
    billingStatus,
    unmapped ? UNPAID_PLAN : mappedPlan,
    true, // bump quota version to notify clients
  );

  if (!updateResult.ok) {
    return { ok: false, error: `Failed to update org: ${updateResult.error}` };
  }

  if (unmapped) {
    // Every unmapped write, entitled or not: the org's plan was just replaced with
    // UNPAID_PLAN. One Sentry issue per price; a no-op while SENTRY_DSN is unbound.
    Sentry.captureMessage(`Stripe price ${priceId} maps to no plan; org set to ${UNPAID_PLAN}`, {
      level: 'error',
      fingerprint: ['stripe_unmapped_price', priceId],
      tags: { alert: 'stripe_unmapped_price', billing_status: billingStatus },
      extra: { orgId: findResult.orgId, subscriptionId: subscription.id, priceId, wrotePlan: UNPAID_PLAN },
    });
  }

  if (unmapped && isEntitled(billingStatus)) {
    alert('stripe_unmapped_price', {
      orgId: findResult.orgId,
      subscriptionId: subscription.id,
      priceId,
      wrotePlan: UNPAID_PLAN,
      action: 'Add the price to plans (or remove it from the Customer Portal); the dead letter retries and writes the right plan',
    });
    return { ok: false, error: `Price ${priceId} of subscription ${subscription.id} maps to no plan; org ${findResult.orgId} set to ${UNPAID_PLAN}` };
  }

  return { ok: true };
}

/**
 * Write the subscription as Stripe holds it now, read through `readSubscription` (S3).
 * With no reader bound (STRIPE_SECRET_KEY unset) it writes `fallback`, the event's own
 * copy, as before — order-sensitive, and logged so the gap stays visible.
 */
export async function syncSubscription(
  subscriptionId: string,
  db: SupabaseAdmin,
  priceToPlan: Record<string, ApiKeyTier>,
  readSubscription: SubscriptionReader | undefined,
  fallback?: Subscription,
): Promise<HandlerResult> {
  if (!readSubscription) {
    if (!fallback) return { ok: false, error: `No Stripe reader bound to read subscription ${subscriptionId}` };
    console.warn(`STRIPE_SECRET_KEY unbound: writing the event's copy of ${subscriptionId}, which a stale or replayed event can regress (S3)`);
    return writeSubscriptionState(fallback, db, priceToPlan);
  }
  const read = await readSubscription(subscriptionId);
  if (!read.ok) return read;
  return writeSubscriptionState(read.subscription, db, priceToPlan);
}

/**
 * Handle customer.subscription.created and .updated: write the subscription's current
 * state (see syncSubscription), so a late or replayed event cannot regress it.
 */
export async function handleSubscriptionUpdated(
  event: StripeEvent,
  db: SupabaseAdmin,
  priceToPlan: Record<string, ApiKeyTier> = {},
  readSubscription?: SubscriptionReader,
): Promise<HandlerResult> {
  const parseResult = SubscriptionSchema.safeParse(event.data.object);
  if (!parseResult.success) {
    return { ok: false, error: `Invalid subscription payload: ${parseResult.error.issues.map((i) => i.message).join('; ')}` };
  }
  return syncSubscription(parseResult.data.id, db, priceToPlan, readSubscription, parseResult.data);
}

/**
 * Handle customer.subscription.deleted event.
 * Downgrades org to free plan and cancels billing.
 */
export async function handleSubscriptionDeleted(
  event: StripeEvent,
  db: SupabaseAdmin,
  // Deletion always downgrades to 'starter'; price mapping is unused here.
  _priceToPlan: Record<string, ApiKeyTier> = {},
): Promise<HandlerResult> {
  const parseResult = SubscriptionSchema.safeParse(event.data.object);
  if (!parseResult.success) {
    return { ok: false, error: `Invalid subscription payload: ${parseResult.error.issues.map((i) => i.message).join('; ')}` };
  }
  const subscription = parseResult.data;

  // The same resolution as the update path, so an unlinked customer is linked from
  // `metadata.org_id` instead of the event dead-lettering until someone links it.
  const findResult = await resolveOrgId(subscription.customer, db, subscription.metadata?.org_id);
  if (!findResult.ok) return findResult;

  // A delete is always terminal, so it is stale when the org holds a different live subscription.
  const stale = await staleForOrg(db, findResult.orgId, subscription.id);
  if (!stale.ok) return stale;
  if (stale.stale) return { ok: true };

  const firstItem = subscription.items?.data?.[0];
  if (firstItem) {
    const upsertResult = await db.upsertSubscription(
      findResult.orgId,
      subscription.id,
      firstItem.price.id,
      'canceled',
      subscriptionPeriod(firstItem),
      cancelsAtPeriodEnd(subscription),
    );
    if (!upsertResult.ok) {
      return { ok: false, error: `Failed to mark subscription canceled: ${upsertResult.error}` };
    }
  }

  const updateResult = await db.updateOrgBillingStatus(
    findResult.orgId,
    'canceled',
    'starter',
    true, // bump quota version
  );

  if (!updateResult.ok) {
    return { ok: false, error: `Failed to downgrade org: ${updateResult.error}` };
  }

  return { ok: true };
}
