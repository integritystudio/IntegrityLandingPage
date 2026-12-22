import type { ApiKeyTier, BillingStatus } from './types/index';

/**
 * Stripe's subscription lifecycle, verbatim and in Stripe's own order.
 *
 * @see https://docs.stripe.com/api/subscriptions/object#subscription_object-status
 *
 * `inactive` is deliberately absent: it is our own value for "no Stripe subscription
 * exists", which Stripe cannot express because a status presupposes a subscription
 * object. This list is therefore the set of values `toBillingStatus` will pass through.
 */
export const STRIPE_SUBSCRIPTION_STATUSES = [
  'incomplete',
  'incomplete_expired',
  'trialing',
  'active',
  'past_due',
  'canceled',
  'unpaid',
  'paused',
] as const;

export type StripeSubscriptionStatus = (typeof STRIPE_SUBSCRIPTION_STATUSES)[number];

const KNOWN_STATUSES: ReadonlySet<string> = new Set(STRIPE_SUBSCRIPTION_STATUSES);

/**
 * Store a Stripe subscription status as our `billing_status`.
 *
 * `BillingStatus` mirrors Stripe's vocabulary, so this is a pass-through rather than a
 * mapping. That is the point: the lossy mapping this replaces collapsed everything except
 * `active` and `past_due` into `inactive`, which filed `trialing` as unentitled and made
 * `unpaid`, `canceled` and `paused` indistinguishable from never having subscribed. It
 * went unnoticed for four months because no real subscription reached the Worker (CR27).
 *
 * An unrecognised status still falls back to `inactive` — safe by default, since an
 * unknown state must not grant access — but warns rather than defaulting silently, which
 * is what allowed the original mis-mapping to hide.
 */
export function toBillingStatus(stripeStatus: string): BillingStatus {
  if (KNOWN_STATUSES.has(stripeStatus)) {
    return stripeStatus as BillingStatus;
  }
  console.warn(
    `Unrecognized Stripe subscription status '${stripeStatus}'; storing 'inactive'. ` +
      'If Stripe has added a status, add it to STRIPE_SUBSCRIPTION_STATUSES and to ' +
      'BillingStatus/BillingStatusSchema rather than leaving it to this fallback.',
  );
  return 'inactive';
}

/**
 * Whether a billing status grants access to paid functionality.
 *
 * Stripe treats `trialing` and `active` as its two good-standing states — a trial is a
 * *granted* entitlement, not a pending one, which is the whole purpose of
 * `trial_period_days`. Both therefore grant access.
 *
 * **Use this instead of comparing to `'active'`.** That comparison reads as obviously
 * correct and silently locks out every trial user; keeping the rule in one place is what
 * stops it being re-derived incorrectly at each call site.
 */
export function isEntitled(status: BillingStatus): boolean {
  return status === 'active' || status === 'trialing';
}

/** Seats a checkout opens at when the plan sets no minimum. */
export const DEFAULT_CHECKOUT_SEATS = 1;

/**
 * The fewest seats a plan can be bought with. Enterprise is $50 per user per month with a
 * 6-user minimum (live price `price_1UKTwYAwEfePbhfkAS5HUuqk`, 2026-09-27).
 *
 * The Stripe price enforces the charge by itself: graduated tiers, a flat fee for the first
 * six users and then a per-user amount. The live Customer Portal allows quantity changes, so
 * a quantity cut below the minimum there still bills the minimum. Checkout opens at this
 * count so the recorded seat quantity matches what is billed. Mirrors the price's first
 * tier; keep the two in step.
 */
export const PLAN_MIN_SEATS: Partial<Record<ApiKeyTier, number>> = { enterprise: 6 };

/** The plan an org is held to when its stored plan is not paid for. */
export const UNPAID_PLAN: ApiKeyTier = 'starter';

/**
 * The Stripe idempotency key for creating an org's customer. Two Workers create one:
 * api-gateway before a checkout, and stripe-webhook for an org that starts on the starter
 * plan. Both send this key, so whichever asks second within Stripe's 24 hours gets the
 * first one's customer instead of a second customer for the org.
 *
 * Stripe refuses a repeated key whose parameters differ, so both must also send the same
 * body: `metadata.org_id` and nothing else. Change the two call sites together.
 */
export function orgCustomerIdempotencyKey(orgId: string): string {
  return `org-customer:${orgId}`;
}

/**
 * The plan an org's quota and entitlements follow: its `current_plan` while the org is
 * entitled, otherwise `UNPAID_PLAN`.
 *
 * `current_plan` alone is not evidence of payment (CR37). Until 2026-09-27 two
 * unauthenticated paths let the caller choose it, and the rows they wrote persist; a
 * contract-billed enterprise org is entitled only because an operator set its
 * `billing_status` too. Enforcement reads this; display surfaces keep the raw column.
 */
export function effectivePlan(
  currentPlan: ApiKeyTier | null | undefined,
  billingStatus: BillingStatus | null | undefined,
): ApiKeyTier {
  if (!currentPlan || !billingStatus || !isEntitled(billingStatus)) return UNPAID_PLAN;
  return currentPlan;
}

/**
 * Whether a subscription has reached a state it can never leave.
 *
 * Used to decide when `organizations.active_subscription_id` should be cleared. Note this
 * is deliberately *not* the inverse of `isEntitled`: `past_due`, `unpaid`, `paused` and
 * `incomplete` are all unentitled but still describe a live subscription the org owns, so
 * the org should keep pointing at it. Only `canceled` and `incomplete_expired` are
 * terminal — Stripe never transitions out of either.
 *
 * Keeping this beside `isEntitled` for the same reason that one exists: the tempting
 * shorthand (`!isEntitled(status)`) reads as obviously correct and would orphan the
 * pointer the moment a payment failed.
 */
export const TERMINAL_SUBSCRIPTION_STATUSES = ['canceled', 'incomplete_expired'] as const;

export function isTerminalSubscriptionStatus(status: string): boolean {
  return (TERMINAL_SUBSCRIPTION_STATUSES as readonly string[]).includes(status);
}

/** The parts of a Stripe subscription that say when it ends. Dates are epoch seconds. */
interface SubscriptionEnd {
  cancel_at_period_end?: boolean | null;
  cancel_at?: number | null;
  items?: { data: ReadonlyArray<{ current_period_end?: number }> };
}

/**
 * Whether a subscription ends with its current period instead of renewing, or `undefined`
 * when the payload does not say. Stripe expresses it two ways: `cancel_at_period_end`, or a
 * `cancel_at` date with the flag left false. A date after the period's end is not this
 * period's cancellation: the subscription renews at least once more first.
 */
export function cancelsAtPeriodEnd(subscription: SubscriptionEnd): boolean | undefined {
  if (subscription.cancel_at_period_end) return true;
  const periodEnd = subscription.items?.data[0]?.current_period_end;
  if (subscription.cancel_at != null && periodEnd !== undefined && subscription.cancel_at <= periodEnd) return true;
  return subscription.cancel_at_period_end ?? undefined;
}
