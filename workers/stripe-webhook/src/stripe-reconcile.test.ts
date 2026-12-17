import { describe, it, expect, afterEach, vi } from 'vitest';
import { reconcileWithStripe } from './stripe-reconcile';
import type { OrgBillingRow, LiveSubscriptionRow } from './supabase';
import type { Subscription } from './stripe-schemas';
import { httpError, okRows, world } from './test-support';
import type { RouteResponder } from '../../lib/test-helpers/supabase-fetch-stub';

afterEach(() => vi.unstubAllGlobals());

function sub(id: string, customer: string, status: string, price = 'price_growth'): Subscription {
  return { id, customer, status, items: { data: [{ price: { id: price } }] } };
}

function org(id: string, customer: string | null, billing_status: string | null, current_plan: string | null): OrgBillingRow {
  return { id, stripe_customer_id: customer, billing_status, current_plan };
}

/**
 * `organizations` as PostgREST answers the reconciliation's `in` lists: only the rows whose
 * `id` or `stripe_customer_id` is in the list the request sent. A real `createSupabaseAdmin`
 * builds that request, so a wrong column or list format returns nothing and fails a test here.
 */
function orgsMatching(orgs: OrgBillingRow[]): RouteResponder {
  return (request) => {
    const inList = (column: 'id' | 'stripe_customer_id'): string[] | undefined => {
      const filter = request.url.searchParams.get(column);
      if (!filter?.startsWith('in.(')) return undefined;
      return filter.slice('in.('.length, -1).split(',').map((value) => value.replace(/^"|"$/g, ''));
    };
    const ids = inList('id');
    const customers = inList('stripe_customer_id');
    const rows = orgs.filter((o) => (ids ? ids.includes(o.id) : customers?.includes(o.stripe_customer_id ?? '') ?? false));
    return Response.json(rows);
  };
}

function reconcileWorld(orgs: OrgBillingRow[], rows: LiveSubscriptionRow[], overrides: Record<string, RouteResponder> = {}) {
  return world({
    'GET plans': okRows([{ key: 'growth', stripe_price_id: 'price_growth' }]),
    'GET subscriptions': okRows(rows),
    'GET organizations': orgsMatching(orgs),
    ...overrides,
  });
}

async function drifts(subs: Subscription[], orgs: OrgBillingRow[], rows: LiveSubscriptionRow[] = []) {
  const w = reconcileWorld(orgs, rows);
  const report = await reconcileWithStripe(async () => ({ ok: true, subscriptions: subs }), w.db);
  if (!report.ok) throw new Error(report.error);
  return report.drifts;
}

describe('reconcileWithStripe', () => {
  it('reports nothing when the org matches its one live subscription', async () => {
    const rows = [{ organization_id: 'org_1', stripe_subscription_id: 'sub_1', status: 'active' }];
    expect(await drifts([sub('sub_1', 'cus_1', 'active')], [org('org_1', 'cus_1', 'active', 'growth')], rows)).toEqual([]);
  });

  it('reports a live subscription whose customer no org is linked to (S2 orphan)', async () => {
    expect(await drifts([sub('sub_9', 'cus_9', 'active')], [])).toEqual([
      { kind: 'stripe_subscription_without_org', subscriptionId: 'sub_9', customerId: 'cus_9', status: 'active' },
    ]);
  });

  it('reports a status the org does not hold — a lost subscription or invoice event', async () => {
    expect(await drifts([sub('sub_1', 'cus_1', 'past_due')], [org('org_1', 'cus_1', 'active', 'growth')])).toEqual([
      { kind: 'status_mismatch', orgId: 'org_1', subscriptionId: 'sub_1', stripeStatus: 'past_due', billingStatus: 'active' },
    ]);
  });

  it('reports a paying customer left on starter', async () => {
    const found = await drifts([sub('sub_1', 'cus_1', 'active')], [org('org_1', 'cus_1', 'active', 'starter')]);
    expect(found).toEqual([
      { kind: 'plan_mismatch', orgId: 'org_1', subscriptionId: 'sub_1', priceId: 'price_growth', stripePlan: 'growth', currentPlan: 'starter' },
    ]);
  });

  it('reports an entitled subscription on a price no plan maps', async () => {
    const found = await drifts([sub('sub_1', 'cus_1', 'active', 'price_legacy')], [org('org_1', 'cus_1', 'active', 'enterprise')]);
    expect(found).toEqual([{ kind: 'unmapped_price', orgId: 'org_1', subscriptionId: 'sub_1', priceId: 'price_legacy' }]);
  });

  it('does not compare the plan of an unentitled subscription', async () => {
    const found = await drifts([sub('sub_1', 'cus_1', 'unpaid', 'price_legacy')], [org('org_1', 'cus_1', 'unpaid', 'growth')]);
    expect(found).toEqual([]);
  });

  it('reports a subscription row Stripe no longer lists live — a lost subscription.deleted', async () => {
    const rows = [{ organization_id: 'org_1', stripe_subscription_id: 'sub_gone', status: 'active' }];
    expect(await drifts([], [org('org_1', 'cus_1', 'active', 'growth')], rows)).toEqual([
      { kind: 'subscription_not_live_in_stripe', orgId: 'org_1', subscriptionId: 'sub_gone', rowStatus: 'active', billingStatus: 'active' },
    ]);
  });

  it('treats incomplete_expired in Stripe as not live', async () => {
    const rows = [{ organization_id: 'org_1', stripe_subscription_id: 'sub_1', status: 'incomplete' }];
    const found = await drifts([sub('sub_1', 'cus_1', 'incomplete_expired')], [org('org_1', 'cus_1', 'incomplete', null)], rows);
    expect(found.map((d) => d.kind)).toEqual(['subscription_not_live_in_stripe']);
  });

  it('reports several live subscriptions on one customer once, without comparing either', async () => {
    const found = await drifts(
      [sub('sub_1', 'cus_1', 'active'), sub('sub_2', 'cus_1', 'active')],
      [org('org_1', 'cus_1', 'canceled', 'starter')],
    );
    expect(found).toEqual([{ kind: 'multiple_live_subscriptions', orgId: 'org_1', customerId: 'cus_1', subscriptionIds: ['sub_1', 'sub_2'] }]);
  });

  it('never compares a contract-billed org that has no subscription anywhere', async () => {
    expect(await drifts([], [org('org_c', 'cus_c', 'active', 'enterprise')])).toEqual([]);
  });

  it('fails rather than report on a partial read', async () => {
    const w = reconcileWorld([], [], { 'GET subscriptions': httpError(500, 'down') });
    expect(await reconcileWithStripe(async () => ({ ok: true, subscriptions: [] }), w.db)).toEqual({
      ok: false,
      error: 'Failed to list subscriptions: HTTP 500: down',
    });
  });

  it('passes a failed Stripe listing through', async () => {
    const w = reconcileWorld([], []);
    expect(await reconcileWithStripe(async () => ({ ok: false, error: 'HTTP 401' }), w.db)).toEqual({ ok: false, error: 'HTTP 401' });
    expect(w.supabase.requests).toEqual([]);
  });
});
