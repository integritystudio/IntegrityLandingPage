import { isEntitled, isTerminalSubscriptionStatus, toBillingStatus } from '../../lib/billing';
import type { SubscriptionLister } from './stripe-api';
import type { OrgBillingRow, SupabaseAdmin } from './supabase';

/**
 * One way the database disagrees with Stripe.
 *
 * - `stripe_subscription_without_org`: Stripe bills a customer no org is linked to — the
 *   orphan of a duplicate checkout (S2), or a link that never landed.
 * - `multiple_live_subscriptions`: one customer, several live subscriptions; the org can
 *   only follow one (S17).
 * - `status_mismatch`: the org's `billing_status` is not the subscription's status —
 *   a lost or out-of-order `customer.subscription.*` or invoice event.
 * - `plan_mismatch`: an entitled subscription's price maps to a plan the org is not on.
 * - `unmapped_price`: an entitled subscription's price is in no `plans` row (S7).
 * - `subscription_not_live_in_stripe`: a subscription row the database treats as live
 *   that Stripe has canceled or no longer lists — a lost `customer.subscription.deleted`,
 *   which keeps a paid plan until someone notices.
 */
export type Drift =
  | { kind: 'stripe_subscription_without_org'; subscriptionId: string; customerId: string; status: string }
  | { kind: 'multiple_live_subscriptions'; orgId: string; customerId: string; subscriptionIds: string[] }
  | { kind: 'status_mismatch'; orgId: string; subscriptionId: string; stripeStatus: string; billingStatus: string | null }
  | { kind: 'plan_mismatch'; orgId: string; subscriptionId: string; priceId: string; stripePlan: string; currentPlan: string | null }
  | { kind: 'unmapped_price'; orgId: string; subscriptionId: string; priceId: string }
  | { kind: 'subscription_not_live_in_stripe'; orgId: string; subscriptionId: string; rowStatus: string; billingStatus: string | null };

export type ReconcileReport =
  | { ok: true; drifts: Drift[]; checkedSubscriptions: number; checkedOrgs: number }
  | { ok: false; error: string };

/**
 * Compare Stripe's live subscriptions with `organizations` and `subscriptions` (sign-up
 * review S5): the webhook can only apply the events it receives, and nothing else checked
 * that the result matches what Stripe bills.
 *
 * Reports only; it writes nothing. A drift is money and entitlement disagreeing, and the
 * right repair depends on which side is wrong (a duplicate subscription is refunded, not
 * linked), so an operator decides. Orgs billed by contract hold no subscription row and
 * no Stripe subscription, and so are never compared.
 */
export async function reconcileWithStripe(list: SubscriptionLister, db: SupabaseAdmin): Promise<ReconcileReport> {
  const listing = await list();
  if (!listing.ok) return listing;
  const live = listing.subscriptions.filter((s) => !isTerminalSubscriptionStatus(s.status));

  const plans = await db.loadPriceToPlan();
  if (!plans.ok) return { ok: false, error: `Failed to load plans: ${plans.error}` };
  const rows = await db.listLiveSubscriptionRows();
  if (!rows.ok) return { ok: false, error: `Failed to list subscriptions: ${rows.error}` };

  const customerIds = [...new Set(live.map((s) => s.customer))];
  const byCustomer = await db.findOrgBillingBy('stripe_customer_id', customerIds);
  if (!byCustomer.ok) return { ok: false, error: `Failed to read orgs by customer: ${byCustomer.error}` };
  const rowOrgIds = [...new Set(rows.rows.map((r) => r.organization_id))];
  const byId = await db.findOrgBillingBy('id', rowOrgIds);
  if (!byId.ok) return { ok: false, error: `Failed to read orgs by id: ${byId.error}` };

  const orgByCustomer = new Map<string, OrgBillingRow>();
  for (const org of byCustomer.orgs) if (org.stripe_customer_id) orgByCustomer.set(org.stripe_customer_id, org);
  const orgById = new Map<string, OrgBillingRow>();
  for (const org of [...byCustomer.orgs, ...byId.orgs]) orgById.set(org.id, org);

  const drifts: Drift[] = [];
  const subsByCustomer = new Map<string, typeof live>();
  for (const sub of live) subsByCustomer.set(sub.customer, [...(subsByCustomer.get(sub.customer) ?? []), sub]);

  for (const [customerId, subs] of subsByCustomer) {
    const org = orgByCustomer.get(customerId);
    if (!org) {
      for (const sub of subs) {
        drifts.push({ kind: 'stripe_subscription_without_org', subscriptionId: sub.id, customerId, status: sub.status });
      }
      continue;
    }
    if (subs.length > 1) {
      drifts.push({ kind: 'multiple_live_subscriptions', orgId: org.id, customerId, subscriptionIds: subs.map((s) => s.id) });
      continue;
    }
    const sub = subs[0];
    const stripeStatus = toBillingStatus(sub.status);
    if (org.billing_status !== stripeStatus) {
      drifts.push({ kind: 'status_mismatch', orgId: org.id, subscriptionId: sub.id, stripeStatus, billingStatus: org.billing_status });
    }
    const priceId = sub.items?.data?.[0]?.price.id;
    if (priceId && isEntitled(stripeStatus)) {
      const stripePlan = plans.priceToPlan[priceId];
      if (!stripePlan) {
        drifts.push({ kind: 'unmapped_price', orgId: org.id, subscriptionId: sub.id, priceId });
      } else if (org.current_plan !== stripePlan) {
        drifts.push({ kind: 'plan_mismatch', orgId: org.id, subscriptionId: sub.id, priceId, stripePlan, currentPlan: org.current_plan });
      }
    }
  }

  const liveIds = new Set(live.map((s) => s.id));
  for (const row of rows.rows) {
    if (liveIds.has(row.stripe_subscription_id)) continue;
    drifts.push({
      kind: 'subscription_not_live_in_stripe',
      orgId: row.organization_id,
      subscriptionId: row.stripe_subscription_id,
      rowStatus: row.status,
      billingStatus: orgById.get(row.organization_id)?.billing_status ?? null,
    });
  }

  return { ok: true, drifts, checkedSubscriptions: live.length, checkedOrgs: orgById.size };
}
