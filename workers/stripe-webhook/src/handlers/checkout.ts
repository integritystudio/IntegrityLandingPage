import type { SupabaseAdmin } from '../supabase';
import type { ApiKeyTier, StripeEvent, HandlerResult } from '../../../lib/types';
import { CheckoutSessionSchema } from '../stripe-schemas';
import type { SubscriptionReader } from '../stripe-api';
import { syncSubscription } from './subscription';

/**
 * Handle checkout.session.completed: link the session's Stripe customer to its org, then
 * record the subscription.
 *
 * The link never overwrites (sign-up review S2). api-gateway links the org's customer
 * before Checkout opens, so the normal case is an org already linked to this very
 * customer. An org linked to a *different* customer means a second checkout was paid for
 * an org that already has one: overwriting `stripe_customer_id` would orphan the first
 * subscription, which would keep charging with no org reaching it. That case fails the
 * event, so it is dead-lettered and logged CRITICAL for an operator to cancel and refund
 * the duplicate; the org keeps its first customer.
 *
 * With a Stripe reader bound the subscription's current state is written (S3). Without
 * one a stub row is written, as before, and `customer.subscription.*` fills it in.
 */
export async function handleCheckoutSessionCompleted(
  event: StripeEvent,
  db: SupabaseAdmin,
  priceToPlan: Record<string, ApiKeyTier> = {},
  readSubscription?: SubscriptionReader,
): Promise<HandlerResult> {
  const parseResult = CheckoutSessionSchema.safeParse(event.data.object);
  if (!parseResult.success) {
    return { ok: false, error: `Invalid checkout session payload: ${parseResult.error.issues.map((i) => i.message).join('; ')}` };
  }
  const session = parseResult.data;

  if (!session.customer || !session.subscription) {
    return { ok: false, error: 'Missing customer or subscription in checkout session' };
  }

  // org_id must be set during checkout creation via metadata or client_reference_id
  const orgId = session.metadata?.org_id || session.client_reference_id;
  if (!orgId) {
    console.warn('Checkout session missing org_id in metadata or client_reference_id');
    return { ok: true };
  }

  const linkResult = await db.linkStripeCustomerIfUnlinked(orgId, session.customer);
  if (!linkResult.ok) {
    return { ok: false, error: `Failed to link Stripe customer: ${linkResult.error}` };
  }
  if (!linkResult.linked) {
    const owner = await db.findOrgByStripeCustomerId(session.customer);
    if (!owner.ok) {
      return { ok: false, error: `Failed to find org for Stripe customer: ${owner.error}` };
    }
    if (owner.orgId !== orgId) {
      const error =
        `Org ${orgId} is missing or already linked to another Stripe customer; checkout ` +
        `${event.id} paid as ${session.customer} for subscription ${session.subscription}, ` +
        'which no org reaches. Cancel and refund it in Stripe.';
      console.error(`CRITICAL: duplicate checkout. ${error}`);
      return { ok: false, error };
    }
  }

  if (readSubscription) {
    return syncSubscription(session.subscription, db, priceToPlan, readSubscription);
  }

  // Create a stub subscription row so invoice.paid queries don't miss it.
  // stripe_price_id starts null; customer.subscription.updated fires next and populates it.
  const upsertResult = await db.upsertSubscription(orgId, session.subscription, null, 'active');
  if (!upsertResult.ok) {
    return { ok: false, error: `Failed to upsert subscription: ${upsertResult.error}` };
  }

  return { ok: true };
}
