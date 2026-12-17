import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { handleChargeDispute, handleChargeRefunded, handleCheckoutSessionUnpaid, handleCustomerDeleted } from './lifecycle';
import type { StripeEvent } from '../../../lib/types';
import { createSubscriptionReader } from '../stripe-api';
import { ORG_ID, billingWrite, httpError, okRows, stateWrites, world } from '../test-support';

// A real `createSupabaseAdmin` over a stubbed transport (see test-support.ts). The default org
// for any customer is `ORG_ID`.

function makeEvent(type: string, object: Record<string, unknown>): StripeEvent {
  return { id: 'evt_1', type, created: 0, data: { object } };
}

/** No lifecycle handler may write subscription state (S6): it alerts instead. */
function expectNoWrites(w: ReturnType<typeof world>) {
  expect(stateWrites(w)).toEqual([]);
}

const CHARGE = { id: 'ch_1', customer: 'cus_1', amount: 4900, amount_refunded: 4900, refunded: true, currency: 'usd' };
const DISPUTE = { id: 'dp_1', charge: 'ch_1', amount: 4900, currency: 'usd', reason: 'fraudulent', status: 'needs_response' };

let error: ReturnType<typeof vi.spyOn>;
let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  error = vi.spyOn(console, 'error').mockImplementation(() => {});
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  error.mockRestore();
  log.mockRestore();
  vi.unstubAllGlobals();
});

describe('handleChargeRefunded', () => {
  it('alerts on a full refund, naming the org, and writes nothing', async () => {
    const w = world();
    const result = await handleChargeRefunded(makeEvent('charge.refunded', CHARGE), w.db);
    expect(result.ok).toBe(true);
    expect(w.supabase.find('GET', 'organizations')!.url.searchParams.get('stripe_customer_id')).toBe('eq.cus_1');
    expect(error).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^ALERT stripe_charge_refunded .*"orgId":"${ORG_ID}"`)));
    expectNoWrites(w);
  });

  it('logs a partial refund without alerting', async () => {
    const w = world();
    const result = await handleChargeRefunded(makeEvent('charge.refunded', { ...CHARGE, amount_refunded: 100, refunded: false }), w.db);
    expect(result.ok).toBe(true);
    expect(error).not.toHaveBeenCalled();
    expect(w.supabase.requests).toEqual([]);
  });

  it('alerts with orgId null for a charge with no customer', async () => {
    const w = world();
    await handleChargeRefunded(makeEvent('charge.refunded', { ...CHARGE, customer: null }), w.db);
    expect(w.supabase.requests).toEqual([]);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/^ALERT stripe_charge_refunded .*"orgId":null/));
  });

  it('fails on a database error, so the event is retried', async () => {
    const w = world({ 'GET organizations': httpError(500, 'DB down') });
    const result = await handleChargeRefunded(makeEvent('charge.refunded', CHARGE), w.db);
    expect(result).toEqual({ ok: false, error: 'Failed to find org: HTTP 500: DB down' });
    expect(error).not.toHaveBeenCalled();
  });

  it('fails on an invalid payload', async () => {
    const result = await handleChargeRefunded(makeEvent('charge.refunded', { id: 'ch_1' }), world().db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Invalid charge payload');
  });
});

describe('handleChargeDispute', () => {
  it('alerts when a dispute opens', async () => {
    const result = await handleChargeDispute(makeEvent('charge.dispute.created', DISPUTE));
    expect(result.ok).toBe(true);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/^ALERT stripe_dispute_opened .*"chargeId":"ch_1"/));
  });

  it('alerts when a dispute is lost', async () => {
    await handleChargeDispute(makeEvent('charge.dispute.closed', { ...DISPUTE, status: 'lost' }));
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/^ALERT stripe_dispute_lost /));
  });

  it.each(['won', 'warning_closed'])('logs a dispute closed as %s without alerting', async (status) => {
    const result = await handleChargeDispute(makeEvent('charge.dispute.closed', { ...DISPUTE, status }));
    expect(result.ok).toBe(true);
    expect(error).not.toHaveBeenCalled();
  });

  it('fails on an invalid payload', async () => {
    const result = await handleChargeDispute(makeEvent('charge.dispute.created', { id: 'dp_1' }));
    expect(result.ok).toBe(false);
  });
});

describe('handleCustomerDeleted', () => {
  it('alerts when the customer is linked to an org, and writes nothing', async () => {
    const w = world();
    const result = await handleCustomerDeleted(makeEvent('customer.deleted', { id: 'cus_1' }), w.db);
    expect(result.ok).toBe(true);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^ALERT stripe_customer_deleted .*"orgId":"${ORG_ID}"`)));
    expectNoWrites(w);
  });

  it('logs a customer linked to no org', async () => {
    const w = world({ 'GET organizations': okRows([]) });
    const result = await handleCustomerDeleted(makeEvent('customer.deleted', { id: 'cus_1' }), w.db);
    expect(result.ok).toBe(true);
    expect(error).not.toHaveBeenCalled();
  });
});

describe('handleCheckoutSessionUnpaid', () => {
  /** The real reader over a Stripe that answers with an incomplete subscription. */
  const read = () => {
    const stripe = vi.fn(async () => Response.json({
      id: 'sub_1', customer: 'cus_1', status: 'incomplete', items: { data: [{ price: { id: 'price_growth' } }] },
    }));
    return { stripe, reader: createSubscriptionReader('sk_test_1', stripe as unknown as typeof fetch) };
  };

  it('with a reader, writes the session subscription as Stripe holds it', async () => {
    const w = world();
    const { stripe, reader } = read();
    const result = await handleCheckoutSessionUnpaid(
      makeEvent('checkout.session.async_payment_failed', { customer: 'cus_1', subscription: 'sub_1' }),
      w.db,
      { price_growth: 'growth' },
      reader,
    );
    expect(result.ok).toBe(true);
    expect(stripe).toHaveBeenCalledWith('https://api.stripe.com/v1/subscriptions/sub_1', expect.anything());
    expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'incomplete', current_plan: 'growth' });
  });

  it('an expired session with no subscription writes nothing', async () => {
    const w = world();
    const { stripe, reader } = read();
    const result = await handleCheckoutSessionUnpaid(makeEvent('checkout.session.expired', { customer: 'cus_1' }), w.db, {}, reader);
    expect(result.ok).toBe(true);
    expect(stripe).not.toHaveBeenCalled();
    expectNoWrites(w);
  });

  it('without a reader writes nothing', async () => {
    const w = world();
    const result = await handleCheckoutSessionUnpaid(
      makeEvent('checkout.session.async_payment_failed', { customer: 'cus_1', subscription: 'sub_1' }),
      w.db,
      {},
      undefined,
    );
    expect(result.ok).toBe(true);
    expectNoWrites(w);
  });
});
