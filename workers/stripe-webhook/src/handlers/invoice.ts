import type { SupabaseAdmin } from '../supabase';
import type { ApiKeyTier, BillingStatus, HandlerResult, StripeEvent } from '../../../lib/types';
import type { SubscriptionReader } from '../stripe-api';
import { syncSubscription } from './subscription';
import { InvoiceSchema, getInvoiceOrgId, getInvoiceSubscriptionId } from '../stripe-schemas';
import { resolveOrgId } from './resolve-org';

async function setBillingStatus(
  orgId: string,
  status: BillingStatus,
  db: SupabaseAdmin,
): Promise<HandlerResult> {
  const updateResult = await db.updateOrgBillingStatus(
    orgId,
    status,
    undefined,
    true, // bump quota version
  );
  if (!updateResult.ok) {
    return { ok: false, error: `Failed to update org: ${updateResult.error}` };
  }
  return { ok: true };
}

/**
 * An invoice with no subscription (a one-off charge, a setup intent) says nothing about any
 * subscription, so no handler may change an org's state for it. It is a skip, not a failure:
 * failing it dead-lettered the event, burned its retries and ended in an abandoned-dead-letter
 * alert for something nothing was wrong with. The line carries the event id because the same
 * shape is what a Stripe payload change looks like (CR27) — see `getInvoiceSubscriptionId`.
 */
function skipNoSubscription(event: StripeEvent): HandlerResult {
  console.log(`${event.type} ${event.id} has no subscription; no org state to change`);
  return { ok: true };
}

/**
 * With a Stripe reader bound, an invoice event writes its subscription's current state:
 * Stripe has already moved the subscription (to active on payment, to past_due or unpaid
 * on failure, per the account's retry settings), and reading it means a late
 * `invoice.paid` cannot re-entitle an org whose subscription has since lapsed (S3). An
 * invoice with no subscription (a one-off charge) changes no org.
 */
async function syncInvoiceSubscription(
  event: StripeEvent,
  db: SupabaseAdmin,
  priceToPlan: Record<string, ApiKeyTier>,
  readSubscription: SubscriptionReader,
): Promise<HandlerResult> {
  const parseResult = InvoiceSchema.safeParse(event.data.object);
  if (!parseResult.success) {
    return { ok: false, error: `Invalid invoice payload: ${parseResult.error.issues.map((i) => i.message).join('; ')}` };
  }
  const subscriptionId = getInvoiceSubscriptionId(parseResult.data);
  if (!subscriptionId) return skipNoSubscription(event);
  return syncSubscription(subscriptionId, db, priceToPlan, readSubscription);
}

/**
 * Handle invoice.paid event. With a Stripe reader, writes the subscription's current
 * state; without one, sets the org's billing status to active, as before.
 */
export async function handleInvoicePaid(
  event: StripeEvent,
  db: SupabaseAdmin,
  priceToPlan: Record<string, ApiKeyTier> = {},
  readSubscription?: SubscriptionReader,
): Promise<HandlerResult> {
  if (readSubscription) return syncInvoiceSubscription(event, db, priceToPlan, readSubscription);

  const parseResult = InvoiceSchema.safeParse(event.data.object);
  if (!parseResult.success) {
    return { ok: false, error: `Invalid invoice payload: ${parseResult.error.issues.map((i) => i.message).join('; ')}` };
  }
  const invoice = parseResult.data;

  if (!getInvoiceSubscriptionId(invoice)) return skipNoSubscription(event);

  const resolved = await resolveOrgId(invoice.customer, db, getInvoiceOrgId(invoice));
  if (!resolved.ok) return resolved;

  return setBillingStatus(resolved.orgId, 'active', db);
}

/**
 * Handle invoice.payment_action_required (3-D Secure and the like, sign-up review S6).
 * Stripe holds the subscription `incomplete` or `past_due` until the customer acts, so
 * with a Stripe reader this writes that state. Without one it writes nothing: unlike
 * `payment_failed`, the payment may still succeed, and `invoice.paid` or
 * `customer.subscription.updated` follows either way.
 */
export async function handleInvoicePaymentActionRequired(
  event: StripeEvent,
  db: SupabaseAdmin,
  priceToPlan: Record<string, ApiKeyTier> = {},
  readSubscription?: SubscriptionReader,
): Promise<HandlerResult> {
  if (readSubscription) return syncInvoiceSubscription(event, db, priceToPlan, readSubscription);
  console.warn(`STRIPE_SECRET_KEY unbound: ${event.type} ${event.id} writes nothing; the subscription events carry the change`);
  return { ok: true };
}

/**
 * Handle invoice.payment_failed event. With a Stripe reader, writes the subscription's
 * current state; without one, sets the org's billing status to past_due, as before.
 */
export async function handleInvoicePaymentFailed(
  event: StripeEvent,
  db: SupabaseAdmin,
  priceToPlan: Record<string, ApiKeyTier> = {},
  readSubscription?: SubscriptionReader,
): Promise<HandlerResult> {
  if (readSubscription) return syncInvoiceSubscription(event, db, priceToPlan, readSubscription);

  const parseResult = InvoiceSchema.safeParse(event.data.object);
  if (!parseResult.success) {
    return { ok: false, error: `Invalid invoice payload: ${parseResult.error.issues.map((i) => i.message).join('; ')}` };
  }
  const invoice = parseResult.data;

  if (!getInvoiceSubscriptionId(invoice)) return skipNoSubscription(event);

  const resolved = await resolveOrgId(invoice.customer, db, getInvoiceOrgId(invoice));
  if (!resolved.ok) return resolved;

  return setBillingStatus(resolved.orgId, 'past_due', db);
}
