import { UNPAID_PLAN } from '../../lib/billing';
import type { StarterBillingWriter } from './stripe-api';
import type { SupabaseAdmin } from './supabase';

/**
 * Starter customers: an org that starts on the starter plan gets a Stripe customer
 * subscribed to the starter product (`observability-toolkit-starter`) through the free
 * price its `plans` row names.
 *
 * A starter sign-up sends Stripe nothing, so no event can trigger this; a schedule finds
 * the orgs instead (STARTER_CUSTOMER_CRON in index.ts). For each one, in this order:
 *
 * 1. Create the customer, under the idempotency key api-gateway's checkout uses, so the
 *    two never make an org two customers.
 * 2. Create the subscription, with `metadata.org_id`.
 * 3. Link the customer to the org.
 *
 * The link comes last so that a failed Stripe write leaves the org as it was and the next
 * run finds it again. If the link itself fails, the subscription's own event links the
 * customer from `metadata.org_id` (handlers/resolve-org.ts), and failing that the next run
 * repeats all three steps and Stripe returns the same two objects.
 *
 * This writes only the link. The subscription row, `billing_status` and `current_plan`
 * are written by the `customer.subscription.created` event the subscription produces,
 * the way a paid subscription's are.
 *
 * What changes for the org once that event lands: it is `active` with a customer, so
 * api-gateway's checkout answers 409 `BILLING_ACCOUNT_EXISTS` and a plan change goes
 * through the billing portal, which must offer the paid prices for an upgrade to work.
 *
 * Known gap: an org with a customer is never picked up, so one whose first checkout was
 * opened and abandoned keeps a customer with no subscription.
 */

/**
 * How long an org must have existed. A paid sign-up creates the org on starter and opens
 * Checkout seconds later, which links its customer and takes it out of this run's reach;
 * a starter subscription created in between would sit beside the paid one. The wait does
 * not cover a checkout opened from the billing page in the seconds between this run
 * picking an org and its subscription event landing: that leaves two live subscriptions,
 * which the daily comparison reports as `multiple_live_subscriptions`.
 */
export const STARTER_CUSTOMER_GRACE_MS = 10 * 60 * 1000;

/** Orgs per run. About four requests each, so a run stays under 50 subrequests. */
export const STARTER_CUSTOMER_BATCH = 10;

export type StarterCustomerStep = 'plan_price' | 'list_orgs' | 'create_customer' | 'create_subscription' | 'link_customer';

export interface StarterCustomerFailure {
  step: StarterCustomerStep;
  error: string;
  orgId?: string;
  customerId?: string;
  subscriptionId?: string;
}

export interface StarterCustomerReport {
  /** Orgs the run found, at most STARTER_CUSTOMER_BATCH. */
  candidates: number;
  /** Orgs that now have a linked customer and a starter subscription. */
  created: number;
  /** What stopped the run early, if anything did. */
  failure?: StarterCustomerFailure;
}

type LinkResult = { ok: true } | { ok: false; error: string };

/** Link the customer, counting an org already linked to this same customer as done. */
async function linkCustomer(db: SupabaseAdmin, orgId: string, customerId: string): Promise<LinkResult> {
  const link = await db.linkStripeCustomerIfUnlinked(orgId, customerId);
  if (!link.ok) return link;
  if (link.linked) return { ok: true };

  // No row matched. The subscription's event may have linked this customer already, as
  // api-gateway may have: both would link the same one.
  const owner = await db.findOrgByStripeCustomerId(customerId);
  if (!owner.ok) return owner;
  if (owner.orgId === orgId) return { ok: true };
  return { ok: false, error: `Org ${orgId} is gone or linked to another Stripe customer; cancel the subscription in Stripe` };
}

/**
 * Give every starter org created from `since` on, and at least STARTER_CUSTOMER_GRACE_MS
 * ago, a Stripe customer on the starter price. Oldest first, STARTER_CUSTOMER_BATCH a run.
 *
 * The first failure ends the run. A Stripe failure is far more likely to be the key or
 * the account than the org, so carrying on would fail the same way for each one; the next
 * run starts again from the same org.
 */
export async function syncStarterCustomers(
  stripe: StarterBillingWriter,
  db: SupabaseAdmin,
  since: Date,
  now: Date = new Date(),
): Promise<StarterCustomerReport> {
  const price = await db.loadPlanPriceId(UNPAID_PLAN);
  if (!price.ok) return { candidates: 0, created: 0, failure: { step: 'plan_price', error: price.error } };
  if (!price.priceId) {
    return { candidates: 0, created: 0, failure: { step: 'plan_price', error: `plans has no stripe_price_id for ${UNPAID_PLAN}` } };
  }

  const until = new Date(now.getTime() - STARTER_CUSTOMER_GRACE_MS);
  const orgs = await db.listStarterOrgsWithoutCustomer(since.toISOString(), until.toISOString(), STARTER_CUSTOMER_BATCH);
  if (!orgs.ok) return { candidates: 0, created: 0, failure: { step: 'list_orgs', error: orgs.error } };

  const candidates = orgs.orgIds.length;
  let created = 0;
  for (const orgId of orgs.orgIds) {
    const customer = await stripe.createCustomer(orgId);
    if (!customer.ok) return { candidates, created, failure: { step: 'create_customer', error: customer.error, orgId } };
    const { customerId } = customer;

    const subscription = await stripe.createSubscription(orgId, customerId, price.priceId);
    if (!subscription.ok) {
      return { candidates, created, failure: { step: 'create_subscription', error: subscription.error, orgId, customerId } };
    }

    const link = await linkCustomer(db, orgId, customerId);
    if (!link.ok) {
      return {
        candidates,
        created,
        failure: { step: 'link_customer', error: link.error, orgId, customerId, subscriptionId: subscription.subscription.id },
      };
    }
    created++;
  }
  return { candidates, created };
}
