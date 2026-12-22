import { describe, it, expect, vi, afterEach, beforeAll } from 'vitest';
import Stripe from 'stripe';
import { describePrice, handleAdminChangePlan, handleAdminOrgPlan } from './admin-plan';
import {
  createSupabaseFetchStub, createdRows, httpError, okRows,
  TEST_SERVICE_ROLE_KEY, TEST_SUPABASE_URL, type RouteResponder,
} from '../../../lib/test-helpers/supabase-fetch-stub';
import { createAuth0JwtFixture, TEST_AUTH0_OPTS, type Auth0JwtFixture } from '../../../lib/test-helpers/auth0-jwt-stub';
import { resetIdentityRateLimit } from '../lib/rate-limit';
import { resetAdminViewAudit } from '../lib/admin-view-audit';
import { GATEWAY_ERROR_CODE } from '../error-codes';

const ORG_ID = 'org-id-1';
const HOME_ORG_ID = 'org-home';
const STAFF = { sub: 'auth0|staff', id: 'user-staff' };
const OWNER = { sub: 'auth0|owner', id: 'user-owner' };
const CUSTOMER = 'cus_123';
const SUBSCRIPTION = 'sub_123';
const PERIOD_END = '2027-01-15T00:00:00+00:00';

const planRow = (key: string, priceId: string | null) => ({
  key, display_name: key.toUpperCase(), monthly_units: 10, requests_per_minute: 5, data_retention_days: 30, stripe_price_id: priceId,
});
// Out of tier order on purpose: the route sorts them.
const PLANS = [planRow('enterprise', 'price_enterprise'), planRow('starter', 'price_starter'), planRow('growth', 'price_growth')];
const LIVE = { stripe_subscription_id: SUBSCRIPTION, status: 'active', current_period_end: PERIOD_END, cancel_at_period_end: false };

const stripeSubscription = (overrides: Record<string, unknown> = {}) => ({
  id: SUBSCRIPTION,
  status: 'active',
  schedule: null,
  collection_method: 'charge_automatically',
  default_payment_method: 'pm_1',
  customer: { id: CUSTOMER, invoice_settings: {} },
  items: { data: [{ id: 'si_1', price: { id: 'price_growth' }, quantity: 1 }] },
  ...overrides,
});

function fakeStripe(subscription = stripeSubscription()) {
  return {
    prices: { retrieve: vi.fn(async (id: string) => ({ id, billing_scheme: 'per_unit', unit_amount: 7900, currency: 'usd', recurring: { interval: 'month' } })) },
    subscriptions: { retrieve: vi.fn(async () => subscription), update: vi.fn(async (): Promise<unknown> => subscription) },
  };
}

let jwt: Auth0JwtFixture;
beforeAll(async () => { jwt = await createAuth0JwtFixture(); });
afterEach(() => {
  resetIdentityRateLimit();
  resetAdminViewAudit();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setup({ stripe = fakeStripe(), routes = {} }: { stripe?: ReturnType<typeof fakeStripe>; routes?: Record<string, RouteResponder> } = {}) {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const db = createSupabaseFetchStub({
    'GET users': (req) => Response.json([STAFF, OWNER].filter((u) => req.url.searchParams.get('auth0_id') === `eq.${u.sub}`).map(({ id }) => ({ id }))),
    // Staff own the home org; the other caller owns only the org being changed.
    'GET organization_memberships': (req) => Response.json([[STAFF.id, HOME_ORG_ID], [OWNER.id, ORG_ID]]
      .filter(([user, org]) => req.url.searchParams.get('user_id') === `eq.${user}` && req.url.searchParams.get('organization_id') === `eq.${org}`)
      .map(() => ({ role: 'owner' }))),
    'GET organizations': okRows([{ id: ORG_ID, billing_status: 'active', current_plan: 'growth', stripe_customer_id: CUSTOMER }]),
    'GET plans': okRows(PLANS),
    'GET subscriptions': okRows([LIVE]),
    'POST audit_log': createdRows([]),
    ...routes,
  });
  vi.stubGlobal('fetch', jwt.wrap(db.fetch));
  const opts = {
    ...TEST_AUTH0_OPTS, supabaseUrl: TEST_SUPABASE_URL, serviceRoleKey: TEST_SERVICE_ROLE_KEY,
    homeOrgId: HOME_ORG_ID, stripeSecretKey: 'sk_test_x', _stripeOverride: stripe as unknown as Stripe,
  };
  const request = async (method: string, body?: unknown, sub = STAFF.sub) => new Request(`https://api.test/v1/admin/orgs/${ORG_ID}/plan`, {
    method,
    headers: { authorization: `Bearer ${await jwt.sign({ sub })}`, 'content-type': 'application/json' },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  return {
    db,
    stripe,
    read: async (sub?: string) => handleAdminOrgPlan(await request('GET', undefined, sub), ORG_ID, opts),
    change: async (plan: string, sub?: string) => handleAdminChangePlan(await request('POST', { plan }, sub), ORG_ID, opts),
  };
}

const refusal = async (res: Response) => ({ status: res.status, code: (await res.json() as { error: { code: string } }).error.code });

describe('GET /v1/admin/orgs/:id/plan', () => {
  it('returns the subscription and the plans in tier order, priced by Stripe, with no Stripe ids', async () => {
    const text = await (await setup().read()).text();
    const body = JSON.parse(text) as { plans: Array<{ key: string; price: unknown }> };
    expect(body).toMatchObject({
      org_id: ORG_ID, current_plan: 'growth', can_change_plan: true,
      subscription: { status: 'active', current_period_end: PERIOD_END, cancel_at_period_end: false },
    });
    expect(body.plans.map((p) => p.key)).toEqual(['starter', 'growth', 'enterprise']);
    expect(body.plans[1].price).toEqual({ currency: 'usd', interval: 'month', amount: 7900, seats: 1, extra_seat_amount: null });
    expect(text).not.toMatch(/price_|sub_|cus_/);
  });

  it.each([
    ['no subscription', []],
    ['an ended one', [{ ...LIVE, status: 'canceled' }]],
  ])('says the plan cannot be changed with %s', async (_label, subscriptions) => {
    const res = await setup({ routes: { 'GET subscriptions': okRows(subscriptions) } }).read();
    expect(await res.json()).toMatchObject({ subscription: null, can_change_plan: false });
  });

  it('keeps a past_due subscription visible but not changeable', async () => {
    const res = await setup({ routes: { 'GET subscriptions': okRows([{ ...LIVE, status: 'past_due' }]) } }).read();
    expect(await res.json()).toMatchObject({ subscription: { status: 'past_due' }, can_change_plan: false });
  });

  it('still answers when Stripe cannot price the plans', async () => {
    const stripe = fakeStripe();
    stripe.prices.retrieve.mockRejectedValue(new Error('down'));
    const body = await (await setup({ stripe }).read()).json() as { plans: Array<{ price: unknown }> };
    expect(body.plans.map((p) => p.price)).toEqual([null, null, null]);
  });
});

describe('POST /v1/admin/orgs/:id/plan', () => {
  it('replaces the one item with the new price at its seat minimum, and leaves the plan to the webhook', async () => {
    const t = setup();
    const res = await t.change('enterprise');

    expect(await res.json()).toEqual({ org_id: ORG_ID, requested_plan: 'enterprise' });
    expect(t.stripe.subscriptions.update).toHaveBeenCalledExactlyOnceWith(SUBSCRIPTION, {
      items: [{ id: 'si_1', price: 'price_enterprise', quantity: 6 }],
      proration_behavior: 'always_invoice',
      payment_behavior: 'error_if_incomplete',
    });
    expect(t.db.requests.filter((r) => r.method !== 'GET').map((r) => r.table)).toEqual(['audit_log']);
  });

  it('does not carry enterprise seats onto a flat plan', async () => {
    const stripe = fakeStripe(stripeSubscription({ items: { data: [{ id: 'si_1', price: { id: 'price_enterprise' }, quantity: 9 }] } }));
    await setup({ stripe }).change('growth');
    expect(stripe.subscriptions.update).toHaveBeenCalledWith(SUBSCRIPTION, expect.objectContaining({ items: [{ id: 'si_1', price: 'price_growth', quantity: 1 }] }));
  });

  it('records who changed which org from what to what', async () => {
    const t = setup();
    await t.change('starter');
    expect(t.db.find('POST', 'audit_log')!.body).toEqual([expect.objectContaining({
      organization_id: ORG_ID, actor_user_id: STAFF.id, action: 'admin.plan_change_requested', new_values: { plan: 'starter' },
      metadata: expect.objectContaining({ previous_plan: 'growth', previous_price_id: 'price_growth', price_id: 'price_starter' }),
    })]);
  });

  it('refuses an org owner who is not staff before touching Stripe', async () => {
    const t = setup();
    expect(await refusal(await t.change('enterprise', OWNER.sub))).toEqual({ status: 403, code: GATEWAY_ERROR_CODE.STAFF_ONLY });
    expect(t.stripe.subscriptions.retrieve).not.toHaveBeenCalled();
  });

  const NO_METHOD = { default_payment_method: null };
  it.each([
    ['it is already on the plan', 'growth', {}, 409, GATEWAY_ERROR_CODE.PLAN_UNCHANGED],
    ['Stripe says it is past_due', 'enterprise', { status: 'past_due' }, 409, GATEWAY_ERROR_CODE.SUBSCRIPTION_NOT_CHANGEABLE],
    ['a schedule controls it', 'enterprise', { schedule: 'sub_sched_1' }, 409, GATEWAY_ERROR_CODE.SUBSCRIPTION_NOT_CHANGEABLE],
    ['it has two items', 'enterprise', { items: { data: [{ id: 'a', price: { id: 'x' } }, { id: 'b', price: { id: 'y' } }] } }, 409, GATEWAY_ERROR_CODE.SUBSCRIPTION_NOT_CHANGEABLE],
    ['a paid plan has nothing to charge', 'enterprise', NO_METHOD, 409, GATEWAY_ERROR_CODE.PLAN_PAYMENT_REQUIRED],
    ['it belongs to another customer', 'enterprise', { customer: { id: 'cus_other' } }, 500, GATEWAY_ERROR_CODE.BILLING_ACCOUNT_INVALID],
  ])('changes nothing when %s', async (_label, plan, overrides, status, code) => {
    const t = setup({ stripe: fakeStripe(stripeSubscription(overrides)) });
    expect(await refusal(await t.change(plan))).toEqual({ status, code });
    expect(t.stripe.subscriptions.update).not.toHaveBeenCalled();
    expect(t.db.find('POST', 'audit_log')).toBeUndefined();
  });

  it.each([
    ['the free plan needs none', 'starter', NO_METHOD],
    ['the customer has a default', 'enterprise', { ...NO_METHOD, customer: { id: CUSTOMER, invoice_settings: { default_payment_method: 'pm_2' } } }],
    ['the customer pays by invoice', 'enterprise', { ...NO_METHOD, collection_method: 'send_invoice' }],
  ])('goes ahead without a payment method on the subscription when %s', async (_label, plan, overrides) => {
    const t = setup({ stripe: fakeStripe(stripeSubscription(overrides)) });
    expect((await t.change(plan)).status).toBe(200);
  });

  it('reports a declined payment as one, with no audit row', async () => {
    const t = setup();
    t.stripe.subscriptions.update.mockRejectedValue(Object.assign(new Stripe.errors.StripeCardError({ type: 'card_error', message: 'declined' }), { statusCode: 402 }));
    expect(await refusal(await t.change('enterprise'))).toEqual({ status: 409, code: GATEWAY_ERROR_CODE.PLAN_PAYMENT_REQUIRED });
    expect(t.db.find('POST', 'audit_log')).toBeUndefined();
  });

  it('answers 503 when the subscription cannot be read', async () => {
    const t = setup({ routes: { 'GET subscriptions': httpError(500) } });
    expect((await t.change('enterprise')).status).toBe(503);
  });
});

describe('describePrice', () => {
  const base = { currency: 'usd', recurring: { interval: 'month' } };
  const tiered = (...tiers: unknown[]) => ({ ...base, billing_scheme: 'tiered', unit_amount: null, tiers }) as unknown as Stripe.Price;

  it('reads the live enterprise shape: a flat fee for six seats, then per seat', () => {
    expect(describePrice(tiered({ up_to: 6, flat_amount: 30000, unit_amount: 0 }, { up_to: null, flat_amount: null, unit_amount: 5000 }), 6))
      .toEqual({ currency: 'usd', interval: 'month', amount: 30000, seats: 6, extra_seat_amount: 5000 });
  });

  it.each([
    ['tiers that were not returned', tiered()],
    ['a first tier smaller than the seats', tiered({ up_to: 2, flat_amount: 100, unit_amount: 0 })],
    ['a price with no unit amount', { ...base, billing_scheme: 'per_unit', unit_amount: null } as unknown as Stripe.Price],
  ])('is null for %s', (_label, price) => {
    expect(describePrice(price, 6)).toBeNull();
  });
});
