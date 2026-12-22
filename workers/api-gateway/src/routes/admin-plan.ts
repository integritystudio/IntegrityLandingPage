/**
 * Staff plan routes for the observability dashboard's admin billing page:
 *
 * - `GET /v1/admin/orgs/:id/plan`: the org's subscription and the plans, priced by Stripe.
 * - `POST /v1/admin/orgs/:id/plan` `{ plan }`: move the org's subscription to that plan's price.
 *
 * The POST changes Stripe and nothing else. `organizations.current_plan` is written by
 * stripe-webhook when Stripe sends `customer.subscription.updated` (CR37: this Worker takes
 * no plan from a caller into the database), so the answer says the change was requested and
 * the caller re-reads billing-status until the plan moves.
 */
import Stripe from 'stripe';
import { ok, badRequest, conflict, serverError } from '../../../lib/http';
import { createSupabaseClient, type SupabaseClient } from '../../../lib/supabase';
import { DEFAULT_CHECKOUT_SEATS, isEntitled, PLAN_MIN_SEATS, toBillingStatus, UNPAID_PLAN } from '../../../lib/billing';
import { ApiKeyTierSchema } from '../../../lib/types/schemas';
import type { ApiKeyTier } from '../../../lib/types';
import { writeAuditLog, type LoadResult } from '../lib/helpers';
import { parseJsonBody, supabaseFailure } from '../lib/coded-errors';
import { loadLiveSubscription } from '../lib/org-subscription';
import { afterResponse } from '../lib/wait-until';
import { GATEWAY_ERROR_CODE } from '../error-codes';
import { authorizeOrgView, authorizeStaffForOrg, type AdminRouteOptions } from './admin';
import { stripeClient, stripeErrorResponse, stripeUnconfigured } from './orgs';

export interface AdminPlanRouteOptions extends AdminRouteOptions {
  stripeSecretKey: string;
  _stripeOverride?: Stripe;
}

interface PlanCatalogRow extends Record<string, unknown> {
  key: string;
  display_name: string;
  monthly_units: number | null;
  requests_per_minute: number | null;
  data_retention_days: number | null;
  stripe_price_id: string | null;
}

/** A plan's Stripe price. Amounts are in the currency's minor unit (cents). */
export interface PlanPrice {
  currency: string;
  interval: string | null;
  /** What the plan costs per interval at `seats`, the count a change opens it at. */
  amount: number;
  seats: number;
  /** Each seat past `seats`, for a plan sold by the seat; null for a flat one. */
  extra_seat_amount: number | null;
}

const PLAN_CATALOG_SELECT = 'key, display_name, monthly_units, requests_per_minute, data_retention_days, stripe_price_id';
const PLAN_ORDER: readonly string[] = ApiKeyTierSchema.options;
const HTTP_PAYMENT_REQUIRED = 402;

/** Seats a plan starts at: the count Checkout opens it with. */
function seatsFor(plan: string): number {
  return PLAN_MIN_SEATS[plan as ApiKeyTier] ?? DEFAULT_CHECKOUT_SEATS;
}

/** The plans this deployment knows, cheapest tier first. */
async function loadPlanCatalog(sb: SupabaseClient): Promise<LoadResult<PlanCatalogRow[]>> {
  const result = await sb.query<PlanCatalogRow>('plans', { select: PLAN_CATALOG_SELECT });
  if (!result.ok) return { ok: false, error: supabaseFailure('Plans query failed', result.error) };
  const known = result.data.filter((plan) => PLAN_ORDER.includes(plan.key));
  return { ok: true, data: known.sort((a, b) => PLAN_ORDER.indexOf(a.key) - PLAN_ORDER.indexOf(b.key)) };
}

/**
 * What `price` costs at `seats`. A tiered price is read only where its first tier covers
 * those seats, which is how enterprise is priced; any other shape is null, never a guess.
 */
export function describePrice(price: Stripe.Price, seats: number): PlanPrice | null {
  const base = { currency: price.currency, interval: price.recurring?.interval ?? null, seats };
  if (price.billing_scheme === 'per_unit') {
    return price.unit_amount === null ? null : { ...base, amount: price.unit_amount * seats, extra_seat_amount: null };
  }
  const [first, next] = price.tiers ?? [];
  if (!first || (first.up_to !== null && first.up_to < seats)) return null;
  const extra = first.up_to === seats ? next?.unit_amount ?? null : first.unit_amount;
  return { ...base, amount: (first.flat_amount ?? 0) + (first.unit_amount ?? 0) * seats, extra_seat_amount: extra };
}

/** A price is a label on the page, so a failed read is logged and shown as unknown, not a refusal. */
async function readPrice(stripe: Stripe | null, plan: PlanCatalogRow): Promise<PlanPrice | null> {
  if (!stripe || !plan.stripe_price_id) return null;
  try {
    return describePrice(await stripe.prices.retrieve(plan.stripe_price_id, { expand: ['tiers'] }), seatsFor(plan.key));
  } catch (e) {
    console.error(`[admin-plan] could not read the Stripe price of plan ${plan.key}:`, e);
    return null;
  }
}

/** `GET /v1/admin/orgs/:id/plan`. */
export async function handleAdminOrgPlan(request: Request, orgId: string, opts: AdminPlanRouteOptions): Promise<Response> {
  const sb = createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey);
  const access = await authorizeOrgView(request, orgId, 'plan', opts, sb);
  if (!access.ok) return access.error;

  const [subscription, catalog] = await Promise.all([loadLiveSubscription(sb, orgId), loadPlanCatalog(sb)]);
  if (!subscription.ok) return subscription.error;
  if (!catalog.ok) return catalog.error;

  const stripe = opts._stripeOverride || opts.stripeSecretKey ? stripeClient(opts) : null;
  const plans = await Promise.all(catalog.data.map(async (plan) => ({
    key: plan.key,
    display_name: plan.display_name,
    monthly_units: plan.monthly_units,
    requests_per_minute: plan.requests_per_minute,
    data_retention_days: plan.data_retention_days,
    /** False for a plan with no Stripe price: it is billed by contract. */
    purchasable: plan.stripe_price_id !== null,
    price: await readPrice(stripe, plan),
  })));

  const live = subscription.data;
  return ok({
    org_id: orgId,
    current_plan: access.org.org.current_plan,
    subscription: live && {
      status: live.status,
      current_period_end: live.current_period_end,
      cancel_at_period_end: live.cancel_at_period_end,
    },
    /** Whether the POST below can be tried; Stripe's own state is checked again there. */
    can_change_plan: live !== null && isEntitled(toBillingStatus(live.status)),
    plans,
  });
}

const notChangeable = (message: string): Response =>
  conflict(message, undefined, GATEWAY_ERROR_CODE.SUBSCRIPTION_NOT_CHANGEABLE);

const paymentRequired = (message: string): Response =>
  conflict(message, undefined, GATEWAY_ERROR_CODE.PLAN_PAYMENT_REQUIRED);

/** Whether Stripe has something to charge: on the subscription, else the customer's default. */
function hasPaymentMethod(subscription: Stripe.Subscription, customer: Stripe.Customer): boolean {
  return Boolean(
    subscription.default_payment_method ?? subscription.default_source ??
    customer.invoice_settings?.default_payment_method ?? customer.default_source,
  );
}

/**
 * The subscription item to reprice, or why this subscription must not be touched. Read from
 * Stripe, since the mirrored row can be behind it.
 */
function changeableItem(
  subscription: Stripe.Subscription,
  org: { orgId: string; stripeCustomerId: string | null },
  target: { plan: string; priceId: string },
): { ok: true; item: Stripe.SubscriptionItem } | { ok: false; error: Response } {
  const customer = subscription.customer;
  // Expanded by the caller, so a string or a deleted customer is not one to charge.
  if (typeof customer === 'string' || customer.deleted || customer.id !== org.stripeCustomerId) {
    console.error(`[admin-plan] subscription ${subscription.id} does not belong to the Stripe customer of org ${org.orgId}`);
    return { ok: false, error: serverError('Invalid billing account configuration', undefined, GATEWAY_ERROR_CODE.BILLING_ACCOUNT_INVALID) };
  }
  if (!isEntitled(toBillingStatus(subscription.status))) {
    return { ok: false, error: notChangeable(`The subscription is ${subscription.status}; resolve that in Stripe first`) };
  }
  if (subscription.schedule) {
    return { ok: false, error: notChangeable('A Stripe schedule already controls this subscription; change it in Stripe') };
  }
  const [item, ...others] = subscription.items.data;
  if (!item || others.length > 0) {
    return { ok: false, error: notChangeable('The subscription does not have exactly one item; change it in Stripe') };
  }
  if (item.price.id === target.priceId) {
    return { ok: false, error: conflict(`The subscription is already on ${target.plan}`, undefined, GATEWAY_ERROR_CODE.PLAN_UNCHANGED) };
  }
  if (target.plan !== UNPAID_PLAN && subscription.collection_method === 'charge_automatically' && !hasPaymentMethod(subscription, customer)) {
    return { ok: false, error: paymentRequired('This customer has no payment method on file; they must add one before moving to a paid plan') };
  }
  return { ok: true, item };
}

/** `POST /v1/admin/orgs/:id/plan`. See the file comment for what it does not write. */
export async function handleAdminChangePlan(request: Request, orgId: string, opts: AdminPlanRouteOptions): Promise<Response> {
  const sb = createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey);
  const access = await authorizeStaffForOrg(request, orgId, opts, sb);
  if (!access.ok) return access.error;
  const unconfigured = stripeUnconfigured('admin-plan', opts);
  if (unconfigured) return unconfigured;

  const body = await parseJsonBody(request);
  if (!body.ok) return body.error;
  const plan = ApiKeyTierSchema.safeParse((body.data as { plan?: unknown } | null)?.plan);
  if (!plan.success) return badRequest('Missing or unknown plan', undefined, GATEWAY_ERROR_CODE.PLAN_INVALID);

  const [mirrored, catalog] = await Promise.all([loadLiveSubscription(sb, orgId), loadPlanCatalog(sb)]);
  if (!mirrored.ok) return mirrored.error;
  if (!catalog.ok) return catalog.error;
  const target = catalog.data.find((row) => row.key === plan.data);
  if (!target) return badRequest(`Unknown plan: ${plan.data}`, undefined, GATEWAY_ERROR_CODE.PLAN_INVALID);
  if (!target.stripe_price_id) {
    return badRequest(`Plan ${plan.data} has no Stripe price; it is billed by contract`, undefined, GATEWAY_ERROR_CODE.PLAN_NOT_SELF_SERVE);
  }
  if (!mirrored.data) {
    return notChangeable('This organization has no Stripe subscription; its owner starts one through checkout');
  }

  const { org } = access.org;
  const subscriptionId = mirrored.data.stripe_subscription_id;
  let previousPriceId: string;
  try {
    const stripe = stripeClient(opts);
    const subscription = await stripe.subscriptions.retrieve(subscriptionId, { expand: ['customer'] });
    const change = changeableItem(
      subscription,
      { orgId, stripeCustomerId: org.stripe_customer_id },
      { plan: plan.data, priceId: target.stripe_price_id },
    );
    if (!change.ok) return change.error;
    previousPriceId = change.item.price.id;

    // Naming the item replaces its price; without `id` Stripe would add a second item and
    // bill both. The seat count is the new plan's: six enterprise seats carried onto a flat
    // plan would bill it six times.
    await stripe.subscriptions.update(subscriptionId, {
      items: [{ id: change.item.id, price: target.stripe_price_id, quantity: seatsFor(plan.data) }],
      // Invoice the difference now, so a payment that fails refuses the change and leaves the
      // old price in place. With 'create_prorations' Stripe raises no invoice until renewal: an
      // org with a declining card moved from free to growth and paid nothing (sandbox, 2026-12-22).
      // A downgrade's difference becomes credit on the customer's balance, not a refund.
      proration_behavior: 'always_invoice',
      payment_behavior: 'error_if_incomplete',
    });
  } catch (e) {
    if (e instanceof Stripe.errors.StripeError && e.statusCode === HTTP_PAYMENT_REQUIRED) {
      console.warn(`[admin-plan] payment failed moving org ${orgId} to ${plan.data}: ${e.code ?? e.type}`);
      return paymentRequired("The customer's payment failed; the plan was not changed");
    }
    return stripeErrorResponse('admin-plan', 'Failed to change the plan', e);
  }

  await afterResponse(writeAuditLog(sb, {
    organization_id: orgId,
    actor_user_id: access.staff.userId,
    action: 'admin.plan_change_requested',
    target_type: 'org',
    target_id: orgId,
    new_values: { plan: plan.data },
    metadata: {
      actor_auth0_id: access.staff.sub,
      previous_plan: org.current_plan,
      previous_price_id: previousPriceId,
      price_id: target.stripe_price_id,
      stripe_subscription_id: subscriptionId,
    },
  }), opts.waitUntil);

  return ok({ org_id: orgId, requested_plan: plan.data });
}
