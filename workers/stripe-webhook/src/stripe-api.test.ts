import { describe, it, expect, vi } from 'vitest';
import { createSubscriptionReader, STRIPE_API_VERSION } from './stripe-api';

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
