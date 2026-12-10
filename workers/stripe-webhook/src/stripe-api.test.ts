import { describe, it, expect, vi } from 'vitest';
import { createSubscriptionLister, createSubscriptionReader, MAX_SUBSCRIPTION_LIST_PAGES, STRIPE_API_VERSION } from './stripe-api';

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
