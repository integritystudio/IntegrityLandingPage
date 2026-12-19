import { describe, it, expect, vi } from 'vitest';
import {
  createStarterBillingWriter,
  createSubscriptionLister,
  createSubscriptionReader,
  MAX_SUBSCRIPTION_LIST_PAGES,
  STARTER_SUBSCRIPTION_SOURCE,
  STRIPE_API_VERSION,
} from './stripe-api';
import { orgCustomerIdempotencyKey } from '../../lib/billing';

const SUBSCRIPTION = { id: 'sub_1', customer: 'cus_1', status: 'active', items: { data: [{ price: { id: 'price_1' } }] } };

describe('createSubscriptionReader', () => {
  it('reads the subscription with the secret key at the endpoint\'s API version', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(Response.json(SUBSCRIPTION));
    const read = createSubscriptionReader('sk_test_1', fetchImpl);
    const result = await read('sub_1');
    expect(result).toEqual({ ok: true, subscription: SUBSCRIPTION });
    expect(fetchImpl).toHaveBeenCalledWith('https://api.stripe.com/v1/subscriptions/sub_1', {
      headers: { authorization: 'Bearer sk_test_1', 'stripe-version': STRIPE_API_VERSION },
    });
  });

  it('encodes the id into the path', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(Response.json(SUBSCRIPTION));
    await createSubscriptionReader('sk_test_1', fetchImpl)('sub_1/../x');
    expect(fetchImpl.mock.calls[0][0]).toBe('https://api.stripe.com/v1/subscriptions/sub_1%2F..%2Fx');
  });

  it('returns an error for a non-2xx answer', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 404 }));
    expect(await createSubscriptionReader('sk', fetchImpl)('sub_1')).toEqual({ ok: false, error: 'Stripe read of sub_1 failed: HTTP 404' });
  });

  it('returns an error when the request throws', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('network down'));
    expect(await createSubscriptionReader('sk', fetchImpl)('sub_1')).toEqual({ ok: false, error: 'Stripe read of sub_1 failed: network down' });
  });

  it('returns an error for a body that is not a subscription', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(Response.json({ id: 'sub_1' }));
    const result = await createSubscriptionReader('sk', fetchImpl)('sub_1');
    expect(result.ok).toBe(false);
  });
});

describe('createSubscriptionLister', () => {
  const sub = (id: string) => ({ ...SUBSCRIPTION, id });

  it('follows has_more with starting_after until the last page', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(Response.json({ data: [sub('sub_1'), sub('sub_2')], has_more: true }))
      .mockResolvedValueOnce(Response.json({ data: [sub('sub_3')], has_more: false }));

    const result = await createSubscriptionLister('sk_test_1', fetchImpl)();

    expect(result.ok && result.subscriptions.map((s) => s.id)).toEqual(['sub_1', 'sub_2', 'sub_3']);
    expect(fetchImpl.mock.calls[0][0]).toBe('https://api.stripe.com/v1/subscriptions?limit=100');
    expect(fetchImpl.mock.calls[1][0]).toBe('https://api.stripe.com/v1/subscriptions?limit=100&starting_after=sub_2');
    expect(fetchImpl.mock.calls[0][1]).toEqual({ headers: { authorization: 'Bearer sk_test_1', 'stripe-version': STRIPE_API_VERSION } });
  });

  it('returns an error for a non-2xx page', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 403 }));
    expect(await createSubscriptionLister('sk', fetchImpl)()).toEqual({ ok: false, error: 'Stripe subscription list failed: HTTP 403' });
  });

  it('returns an error for an item that is not a subscription', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(Response.json({ data: [{ id: 'sub_1' }], has_more: false }));
    expect((await createSubscriptionLister('sk', fetchImpl)()).ok).toBe(false);
  });

  it('gives up rather than page without end', async () => {
    let n = 0;
    const fetchImpl = vi.fn().mockImplementation(async () => Response.json({ data: [sub(`sub_${n++}`)], has_more: true }));
    const result = await createSubscriptionLister('sk', fetchImpl)();
    expect(result).toEqual({ ok: false, error: `Stripe subscription list exceeded ${MAX_SUBSCRIPTION_LIST_PAGES} pages` });
  });
});

describe('createStarterBillingWriter', () => {
  const ORG = '11111111-1111-4111-8111-111111111111';
  const sentParams = (init: unknown) => Object.fromEntries(new URLSearchParams((init as { body: string }).body));

  it('creates the customer with the body and idempotency key api-gateway\'s checkout sends', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(Response.json({ id: 'cus_1', object: 'customer' }));

    expect(await createStarterBillingWriter('sk_test_1', fetchImpl).createCustomer(ORG)).toEqual({ ok: true, customerId: 'cus_1' });

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.stripe.com/v1/customers');
    expect(init).toMatchObject({
      method: 'POST',
      headers: {
        authorization: 'Bearer sk_test_1',
        'stripe-version': STRIPE_API_VERSION,
        'content-type': 'application/x-www-form-urlencoded',
        'idempotency-key': orgCustomerIdempotencyKey(ORG),
      },
    });
    // Exactly this: Stripe refuses a repeated idempotency key whose parameters differ.
    expect(sentParams(init)).toEqual({ 'metadata[org_id]': ORG });
  });

  it('creates the subscription on the given price, naming the org and refusing an unpaid start', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(Response.json({ ...SUBSCRIPTION, metadata: { org_id: ORG } }));

    const result = await createStarterBillingWriter('sk_test_1', fetchImpl).createSubscription(ORG, 'cus_1', 'price_starter');

    expect(result).toMatchObject({ ok: true, subscription: { id: 'sub_1', status: 'active' } });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.stripe.com/v1/subscriptions');
    expect(init.headers['idempotency-key']).toBe(`org-starter-subscription:${ORG}`);
    expect(sentParams(init)).toEqual({
      customer: 'cus_1',
      'items[0][price]': 'price_starter',
      'metadata[org_id]': ORG,
      'metadata[source]': STARTER_SUBSCRIPTION_SOURCE,
      payment_behavior: 'error_if_incomplete',
    });
  });

  it('reports Stripe\'s own error code and message for a refused write', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      Response.json({ error: { type: 'invalid_request_error', code: 'resource_missing', message: 'No such price' } }, { status: 400 }),
    );
    expect(await createStarterBillingWriter('sk', fetchImpl).createSubscription(ORG, 'cus_1', 'price_gone')).toEqual({
      ok: false,
      error: `Stripe subscription creation for org ${ORG} failed: HTTP 400 (resource_missing: No such price)`,
    });
  });

  it('reports the status alone when the error body is not Stripe\'s', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('bad gateway', { status: 502 }));
    expect(await createStarterBillingWriter('sk', fetchImpl).createCustomer(ORG)).toEqual({
      ok: false,
      error: `Stripe customer creation for org ${ORG} failed: HTTP 502`,
    });
  });

  it('returns an error when the request throws', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('network down'));
    expect(await createStarterBillingWriter('sk', fetchImpl).createCustomer(ORG)).toEqual({
      ok: false,
      error: `Stripe customer creation for org ${ORG} failed: network down`,
    });
  });

  it('returns an error for a 2xx body with no customer id or that is not a subscription', async () => {
    const fetchImpl = vi.fn().mockImplementation(async () => Response.json({ object: 'list' }));
    const writer = createStarterBillingWriter('sk', fetchImpl);
    expect(await writer.createCustomer(ORG)).toEqual({ ok: false, error: `Stripe customer creation for org ${ORG} returned no customer id` });
    expect((await writer.createSubscription(ORG, 'cus_1', 'price_starter')).ok).toBe(false);
  });
});
