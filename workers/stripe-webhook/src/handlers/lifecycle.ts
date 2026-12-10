import { z } from 'zod';
import type { SupabaseAdmin } from '../supabase';
import type { ApiKeyTier, HandlerResult, StripeEvent } from '../../../lib/types';
import type { SubscriptionReader } from '../stripe-api';
import { CheckoutSessionSchema } from '../stripe-schemas';
import { alert } from '../alert';
import { syncSubscription } from './subscription';

/**
 * Money and lifecycle events that no subscription event follows (sign-up review S6).
 *
 * A refund or a lost dispute does not change the subscription: Stripe keeps it `active`
 * and keeps billing, so the org stays on its paid plan. Downgrading the org here would
 * not stick, because the next subscription or invoice event writes the subscription's
 * state as Stripe holds it (S3) and re-grants the plan. The durable remedy is to cancel
 * the subscription in Stripe, which the Worker's read-only key cannot do and which is an
 * operator's call (a refund may be goodwill, a dispute may be won). So these handlers
 * raise an `ALERT` (SIGNAL 7) and write nothing; cancelling in Stripe then sends
 * `customer.subscription.deleted`, which downgrades the org.
 */

const ChargeSchema = z.object({
  id: z.string(),
  customer: z.string().nullable().optional(),
  amount: z.number().int(),
  amount_refunded: z.number().int(),
  refunded: z.boolean(),
  currency: z.string().optional(),
}).passthrough();

const DisputeSchema = z.object({
  id: z.string(),
  charge: z.string(),
  amount: z.number().int(),
  currency: z.string().optional(),
  reason: z.string().optional(),
  status: z.string(),
}).passthrough();

const CustomerSchema = z.object({ id: z.string() }).passthrough();

function invalid(kind: string, error: z.ZodError): HandlerResult {
  return { ok: false, error: `Invalid ${kind} payload: ${error.issues.map((i) => i.message).join('; ')}` };
}

/** The org linked to a customer, or null. A database error fails the event (retried). */
async function orgOf(customerId: string | null | undefined, db: SupabaseAdmin): Promise<{ ok: true; orgId: string | null } | { ok: false; error: string }> {
  if (!customerId) return { ok: true, orgId: null };
  const found = await db.findOrgByStripeCustomerId(customerId);
  if (!found.ok) return { ok: false, error: `Failed to find org: ${found.error}` };
  return found;
}

/**
 * charge.refunded: alert on a full refund, the case that leaves a paid plan with no money
 * behind it. A partial refund (a proration, a goodwill credit) is only logged.
 */
export async function handleChargeRefunded(event: StripeEvent, db: SupabaseAdmin): Promise<HandlerResult> {
  const parsed = ChargeSchema.safeParse(event.data.object);
  if (!parsed.success) return invalid('charge', parsed.error);
  const charge = parsed.data;
  if (!charge.refunded) {
    console.log(`charge.refunded ${event.id}: partial refund of ${charge.amount_refunded}/${charge.amount} on ${charge.id}; no alert`);
    return { ok: true };
  }
  const org = await orgOf(charge.customer, db);
  if (!org.ok) return org;
  alert('stripe_charge_refunded', {
    eventId: event.id,
    chargeId: charge.id,
    customerId: charge.customer ?? null,
    orgId: org.orgId,
    amountRefunded: charge.amount_refunded,
    currency: charge.currency ?? null,
    action: 'The subscription is still billed and the org keeps its plan; cancel the subscription in Stripe if the refund ends the service',
  });
  return { ok: true };
}

/**
 * charge.dispute.created and charge.dispute.closed: alert when a dispute opens (the money
 * is withdrawn while it runs) and when one is lost. A won or withdrawn dispute is logged.
 * The dispute names only its charge; the operator looks the customer up in Stripe.
 */
export async function handleChargeDispute(event: StripeEvent): Promise<HandlerResult> {
  const parsed = DisputeSchema.safeParse(event.data.object);
  if (!parsed.success) return invalid('dispute', parsed.error);
  const dispute = parsed.data;
  const detail = {
    eventId: event.id,
    disputeId: dispute.id,
    chargeId: dispute.charge,
    amount: dispute.amount,
    currency: dispute.currency ?? null,
    reason: dispute.reason ?? null,
    status: dispute.status,
  };
  if (event.type === 'charge.dispute.created') {
    alert('stripe_dispute_opened', { ...detail, action: 'Respond in Stripe before the evidence deadline' });
    return { ok: true };
  }
  if (dispute.status === 'lost') {
    alert('stripe_dispute_lost', { ...detail, action: 'The subscription is still billed and the org keeps its plan; cancel the subscription in Stripe' });
    return { ok: true };
  }
  console.log(`${event.type} ${event.id}: dispute ${dispute.id} closed as ${dispute.status}; no alert`);
  return { ok: true };
}

/**
 * customer.deleted: Stripe cancels the customer's subscriptions and sends
 * `customer.subscription.deleted` for each, which downgrades the org. The org still
 * holds the deleted customer's id, so its next checkout reuses a customer that no
 * longer exists; an operator unlinks it.
 */
export async function handleCustomerDeleted(event: StripeEvent, db: SupabaseAdmin): Promise<HandlerResult> {
  const parsed = CustomerSchema.safeParse(event.data.object);
  if (!parsed.success) return invalid('customer', parsed.error);
  const org = await orgOf(parsed.data.id, db);
  if (!org.ok) return org;
  if (!org.orgId) {
    console.log(`customer.deleted ${event.id}: ${parsed.data.id} is linked to no org`);
    return { ok: true };
  }
  alert('stripe_customer_deleted', {
    eventId: event.id,
    customerId: parsed.data.id,
    orgId: org.orgId,
    action: "Clear the org's stripe_customer_id so its next checkout creates a customer",
  });
  return { ok: true };
}

/**
 * checkout.session.expired and checkout.session.async_payment_failed. Neither entitles
 * anything: an expired session was never paid (api-gateway already reuses the org's
 * customer for the next one, S2), and a failed async payment leaves the subscription
 * `incomplete`. With a Stripe reader the session's subscription is written as Stripe
 * holds it, so the org records that state; without one the event is only logged and the
 * `customer.subscription.*` events carry the change.
 */
export async function handleCheckoutSessionUnpaid(
  event: StripeEvent,
  db: SupabaseAdmin,
  priceToPlan: Record<string, ApiKeyTier>,
  readSubscription: SubscriptionReader | undefined,
): Promise<HandlerResult> {
  const parsed = CheckoutSessionSchema.safeParse(event.data.object);
  if (!parsed.success) return invalid('checkout session', parsed.error);
  const subscriptionId = parsed.data.subscription;
  if (!subscriptionId || !readSubscription) {
    console.log(`${event.type} ${event.id}: nothing to write`);
    return { ok: true };
  }
  return syncSubscription(subscriptionId, db, priceToPlan, readSubscription);
}
