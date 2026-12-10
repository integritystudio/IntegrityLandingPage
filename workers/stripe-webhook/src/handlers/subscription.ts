import type { SubscriptionPeriod, SupabaseAdmin } from '../supabase';
import type { HandlerResult, ApiKeyTier, StripeEvent } from '../../../lib/types';
import { toBillingStatus } from '../../../lib/billing';
import { SubscriptionSchema, type Subscription, type SubscriptionItem } from '../stripe-schemas';
import type { SubscriptionReader } from '../stripe-api';
import { resolveOrgId } from './resolve-org';

const MS_PER_SECOND = 1_000;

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


// Status handling lives in `workers/lib/billing.ts`. `BillingStatus` mirrors Stripe's
// vocabulary, so storing a status needs no mapping here — `toBillingStatus` is a
// validated pass-through, and `isEntitled` holds the only policy decision.

/**
 * Write a subscription's state to its subscription row and its org: billing status, and
 * the plan its price maps to (an unmapped price leaves `current_plan` as it is).
 */
export async function writeSubscriptionState(
  subscription: Subscription,
  db: SupabaseAdmin,
  priceToPlan: Record<string, ApiKeyTier>,
): Promise<HandlerResult> {
  const findResult = await resolveOrgId(subscription.customer, db, subscription.metadata?.org_id);
  if (!findResult.ok) return findResult;

  const firstItem = subscription.items?.data?.[0];
  if (firstItem) {
    const priceId: string = firstItem.price.id;
    const upsertResult = await db.upsertSubscription(
      findResult.orgId,
      subscription.id,
      priceId,
      subscription.status,
      subscriptionPeriod(firstItem),
    );
    if (!upsertResult.ok) {
      return { ok: false, error: `Failed to upsert subscription: ${upsertResult.error}` };
    }
  }

  const planKey = firstItem ? priceToPlan[firstItem.price.id] : undefined;
  const billingStatus = toBillingStatus(subscription.status);

  const updateResult = await db.updateOrgBillingStatus(
    findResult.orgId,
    billingStatus,
    planKey,
    true, // bump quota version to notify clients
  );

  if (!updateResult.ok) {
    return { ok: false, error: `Failed to update org: ${updateResult.error}` };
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

  const findResult = await db.findOrgByStripeCustomerId(subscription.customer);
  if (!findResult.ok) {
    return { ok: false, error: `Failed to find org: ${findResult.error}` };
  }

  if (!findResult.orgId) {
    return { ok: false, error: `No org found for Stripe customer ${subscription.customer}` };
  }

  const firstItem = subscription.items?.data?.[0];
  if (firstItem) {
    const upsertResult = await db.upsertSubscription(
      findResult.orgId,
      subscription.id,
      firstItem.price.id,
      'canceled',
      subscriptionPeriod(firstItem),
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
