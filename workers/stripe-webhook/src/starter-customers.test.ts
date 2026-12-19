import { describe, it, expect, afterEach, vi } from 'vitest';
import { STARTER_CUSTOMER_BATCH, STARTER_CUSTOMER_GRACE_MS, syncStarterCustomers } from './starter-customers';
import { STARTER_SUBSCRIPTION_SOURCE, createStarterBillingWriter } from './stripe-api';
import { firstRow, httpError, okRows, takeUnexpected, updatedRows, world, type World } from './test-support';
import type { RouteResponder } from '../../lib/test-helpers/supabase-fetch-stub';

afterEach(() => {
  expect(takeUnexpected()).toEqual([]);
  vi.unstubAllGlobals();
});

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const STARTER_PRICE = 'price_starter';
const SINCE = new Date('2026-12-19T00:00:00.000Z');
const NOW = new Date('2026-12-20T12:00:00.000Z');

const customerOf = (orgId: string) => `cus_${orgId.slice(0, 4)}`;
const subscriptionOf = (orgId: string) => `sub_${orgId.slice(0, 4)}`;

interface StripeCall {
  path: string;
  idempotencyKey: string | undefined;
  params: Record<string, string>;
}

/** What a recorded call to the Stripe fake sent. */
function stripeCalls(w: World): StripeCall[] {
  return w.stripeFetch.mock.calls.map(([input, init]) => {
    const request = init as { headers: Record<string, string>; body: string };
    return {
      path: new URL(String(input)).pathname,
      idempotencyKey: request.headers['idempotency-key'],
      params: Object.fromEntries(new URLSearchParams(request.body)),
    };
  });
}

/** Stripe as it answers the two creates: a customer and an active subscription per org. */
function stripeFake(fail: Partial<Record<'customers' | 'subscriptions', Response>> = {}) {
  return async (...args: unknown[]): Promise<Response> => {
    const [input, init] = args as [string, { body: string }];
    const params = new URLSearchParams(init.body);
    const orgId = params.get('metadata[org_id]') ?? '';
    if (String(input).endsWith('/customers')) {
      return fail.customers?.clone() ?? Response.json({ id: customerOf(orgId) });
    }
    return (
      fail.subscriptions?.clone() ??
      Response.json({
        id: subscriptionOf(orgId),
        customer: params.get('customer'),
        status: 'active',
        items: { data: [{ price: { id: params.get('items[0][price]') } }] },
        metadata: { org_id: orgId },
      })
    );
  };
}

/**
 * `organizations` reads: the run's own list (`stripe_customer_id=is.null`) answers
 * `candidates`; the lookup of a customer's org (`stripe_customer_id=eq.<id>`) answers
 * from `owners`.
 */
function organizations(candidates: string[], owners: Record<string, string> = {}): RouteResponder {
  return (request) => {
    const customer = request.url.searchParams.get('stripe_customer_id') ?? '';
    if (customer === 'is.null') return Response.json(candidates.map((id) => ({ id })));
    const owner = owners[customer.replace(/^eq\./, '')];
    return Response.json(owner ? [{ id: owner }] : []);
  };
}

function starterWorld(
  candidates: string[],
  overrides: Record<string, RouteResponder> = {},
  stripe = stripeFake(),
): World {
  return world(
    {
      'GET plans': okRows([{ stripe_price_id: STARTER_PRICE }]),
      'GET organizations': organizations(candidates),
      'PATCH organizations': updatedRows([{ id: 'linked' }]),
      ...overrides,
    },
    stripe,
  );
}

const run = (w: World) => syncStarterCustomers(createStarterBillingWriter('sk_test_1'), w.db, SINCE, NOW);

describe('syncStarterCustomers', () => {
  it('creates a customer and a starter subscription for each org, then links the customer', async () => {
    const w = starterWorld([ORG_A, ORG_B]);

    expect(await run(w)).toEqual({ candidates: 2, created: 2 });

    expect(stripeCalls(w)).toEqual([
      { path: '/v1/customers', idempotencyKey: `org-customer:${ORG_A}`, params: { 'metadata[org_id]': ORG_A } },
      {
        path: '/v1/subscriptions',
        idempotencyKey: `org-starter-subscription:${ORG_A}`,
        params: {
          customer: customerOf(ORG_A),
          'items[0][price]': STARTER_PRICE,
          'metadata[org_id]': ORG_A,
          'metadata[source]': STARTER_SUBSCRIPTION_SOURCE,
          payment_behavior: 'error_if_incomplete',
        },
      },
      { path: '/v1/customers', idempotencyKey: `org-customer:${ORG_B}`, params: { 'metadata[org_id]': ORG_B } },
      expect.objectContaining({ path: '/v1/subscriptions', idempotencyKey: `org-starter-subscription:${ORG_B}` }),
    ]);

    const links = w.supabase.findAll('PATCH', 'organizations');
    expect(links.map(firstRow)).toEqual([{ stripe_customer_id: customerOf(ORG_A) }, { stripe_customer_id: customerOf(ORG_B) }]);
    // The link fills an empty column only, and writes no billing state: the subscription's event does.
    expect(links[0].url.searchParams.get('id')).toBe(`eq.${ORG_A}`);
    expect(links[0].url.searchParams.get('stripe_customer_id')).toBe('is.null');
    expect(w.trail()).toEqual(['GET plans', 'GET organizations', 'PATCH organizations', 'PATCH organizations']);
  });

  it('reads the starter price from the plans table', async () => {
    const w = starterWorld([]);

    await run(w);

    const plans = w.supabase.find('GET', 'plans')!.url.searchParams;
    expect(plans.get('key')).toBe('eq.starter');
    expect(plans.get('select')).toBe('stripe_price_id');
  });

  it('asks only for unlinked, inactive starter orgs that hold billing, inside the time bounds, oldest first', async () => {
    const w = starterWorld([]);

    expect(await run(w)).toEqual({ candidates: 0, created: 0 });

    const query = w.supabase.find('GET', 'organizations')!.url.searchParams;
    expect(query.get('stripe_customer_id')).toBe('is.null');
    expect(query.get('billing_status')).toBe('eq.inactive');
    expect(query.get('current_plan')).toBe('in.("starter","free")');
    expect(query.get('type')).toBe('in.("personal","team")');
    expect(query.getAll('created_at')).toEqual([
      `gte.${SINCE.toISOString()}`,
      `lte.${new Date(NOW.getTime() - STARTER_CUSTOMER_GRACE_MS).toISOString()}`,
    ]);
    expect(query.get('order')).toBe('created_at.asc');
    expect(query.get('limit')).toBe(String(STARTER_CUSTOMER_BATCH));
    expect(w.stripeFetch).not.toHaveBeenCalled();
  });

  it('fails without touching Stripe when the starter plan has no price', async () => {
    const w = starterWorld([ORG_A], { 'GET plans': okRows([{ stripe_price_id: null }]) });

    expect(await run(w)).toEqual({
      candidates: 0,
      created: 0,
      failure: { step: 'plan_price', error: 'plans has no stripe_price_id for starter' },
    });
    expect(w.trail()).toEqual(['GET plans']);
    expect(w.stripeFetch).not.toHaveBeenCalled();
  });

  it('fails when the plans table cannot be read', async () => {
    const w = starterWorld([ORG_A], { 'GET plans': httpError(500) });

    expect((await run(w)).failure).toMatchObject({ step: 'plan_price', error: expect.stringContaining('HTTP 500') });
    expect(w.stripeFetch).not.toHaveBeenCalled();
  });

  it('fails when the orgs cannot be listed', async () => {
    const w = starterWorld([ORG_A], { 'GET organizations': httpError(503) });

    expect((await run(w)).failure).toMatchObject({ step: 'list_orgs', error: expect.stringContaining('HTTP 503') });
    expect(w.stripeFetch).not.toHaveBeenCalled();
  });

  it('stops at a failed customer creation and leaves the org as it was', async () => {
    const refused = Response.json({ error: { type: 'invalid_request_error', message: 'The provided key does not have the required permissions' } }, { status: 403 });
    const w = starterWorld([ORG_A, ORG_B], {}, stripeFake({ customers: refused }));

    expect(await run(w)).toEqual({
      candidates: 2,
      created: 0,
      failure: {
        step: 'create_customer',
        orgId: ORG_A,
        error: `Stripe customer creation for org ${ORG_A} failed: HTTP 403 (invalid_request_error: The provided key does not have the required permissions)`,
      },
    });
    // One call: no subscription for ORG_A, and ORG_B was not attempted.
    expect(stripeCalls(w).map((call) => call.path)).toEqual(['/v1/customers']);
    expect(w.supabase.find('PATCH', 'organizations')).toBeUndefined();
  });

  it('does not link the customer when the subscription cannot be created, so the next run retries the org', async () => {
    const w = starterWorld([ORG_A, ORG_B], {}, stripeFake({ subscriptions: new Response('{}', { status: 402 }) }));

    expect(await run(w)).toEqual({
      candidates: 2,
      created: 0,
      failure: {
        step: 'create_subscription',
        orgId: ORG_A,
        customerId: customerOf(ORG_A),
        error: `Stripe subscription creation for org ${ORG_A} failed: HTTP 402`,
      },
    });
    expect(w.supabase.find('PATCH', 'organizations')).toBeUndefined();
    expect(stripeCalls(w).map((call) => call.path)).toEqual(['/v1/customers', '/v1/subscriptions']);
  });

  it('counts an org as done when the link matched no row because it already holds this customer', async () => {
    // The subscription's own event linked the customer first, from metadata.org_id.
    const w = starterWorld([ORG_A], {
      'GET organizations': organizations([ORG_A], { [customerOf(ORG_A)]: ORG_A }),
      'PATCH organizations': updatedRows([]),
    });

    expect(await run(w)).toEqual({ candidates: 1, created: 1 });
  });

  it('reports the subscription to cancel when the org turns out to be linked to another customer', async () => {
    const w = starterWorld([ORG_A, ORG_B], { 'PATCH organizations': updatedRows([]) });

    expect(await run(w)).toEqual({
      candidates: 2,
      created: 0,
      failure: {
        step: 'link_customer',
        orgId: ORG_A,
        customerId: customerOf(ORG_A),
        subscriptionId: subscriptionOf(ORG_A),
        error: `Org ${ORG_A} is gone or linked to another Stripe customer; cancel the subscription in Stripe`,
      },
    });
  });

  it('fails when the link cannot be written', async () => {
    const w = starterWorld([ORG_A], { 'PATCH organizations': httpError(500) });

    expect((await run(w)).failure).toMatchObject({
      step: 'link_customer',
      orgId: ORG_A,
      subscriptionId: subscriptionOf(ORG_A),
      error: expect.stringContaining('HTTP 500'),
    });
  });
});
