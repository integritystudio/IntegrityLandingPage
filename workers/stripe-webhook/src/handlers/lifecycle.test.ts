import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { handleChargeDispute, handleChargeRefunded, handleCheckoutSessionUnpaid, handleCustomerDeleted } from './lifecycle';
import type { StripeEvent } from '../../../lib/types';
import type { SupabaseAdmin } from '../supabase';

function makeDb(overrides: Partial<SupabaseAdmin> = {}): SupabaseAdmin {
  return {
    linkStripeCustomerIfUnlinked: vi.fn().mockResolvedValue({ ok: true, linked: true }),
    upsertSubscription: vi.fn().mockResolvedValue({ ok: true }),
    updateOrgBillingStatus: vi.fn().mockResolvedValue({ ok: true }),
    findOrgByStripeCustomerId: vi.fn().mockResolvedValue({ ok: true, orgId: 'org-1' }),
    loadPriceToPlan: vi.fn().mockResolvedValue({ ok: true, priceToPlan: {} }),
    isEventProcessed: vi.fn().mockResolvedValue({ ok: true, processed: false }),
    claimEvent: vi.fn().mockResolvedValue({ ok: true, claimed: true }),
    addDeadLetter: vi.fn().mockResolvedValue({ ok: true }),
    fetchPendingDeadLetters: vi.fn().mockResolvedValue([]),
    resolveDeadLetter: vi.fn().mockResolvedValue({ ok: true }),
    failDeadLetter: vi.fn().mockResolvedValue({ ok: true }),
    abandonDeadLetter: vi.fn().mockResolvedValue({ ok: true }),
    listLiveSubscriptionRows: vi.fn().mockResolvedValue({ ok: true, rows: [] }),
    findOrgBillingBy: vi.fn().mockResolvedValue({ ok: true, orgs: [] }),
    ...overrides,
  };
}

function makeEvent(type: string, object: Record<string, unknown>): StripeEvent {
  return { id: 'evt_1', type, created: 0, data: { object } };
}

/** No lifecycle handler may write subscription state (S6): it alerts instead. */
function expectNoWrites(db: SupabaseAdmin) {
  expect(db.updateOrgBillingStatus).not.toHaveBeenCalled();
  expect(db.upsertSubscription).not.toHaveBeenCalled();
  expect(db.linkStripeCustomerIfUnlinked).not.toHaveBeenCalled();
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
});

describe('handleChargeRefunded', () => {
  it('alerts on a full refund, naming the org, and writes nothing', async () => {
    const db = makeDb();
    const result = await handleChargeRefunded(makeEvent('charge.refunded', CHARGE), db);
    expect(result.ok).toBe(true);
    expect(db.findOrgByStripeCustomerId).toHaveBeenCalledWith('cus_1');
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/^ALERT stripe_charge_refunded .*"orgId":"org-1"/));
    expectNoWrites(db);
  });

  it('logs a partial refund without alerting', async () => {
    const db = makeDb();
    const result = await handleChargeRefunded(makeEvent('charge.refunded', { ...CHARGE, amount_refunded: 100, refunded: false }), db);
    expect(result.ok).toBe(true);
    expect(error).not.toHaveBeenCalled();
    expect(db.findOrgByStripeCustomerId).not.toHaveBeenCalled();
  });

  it('alerts with orgId null for a charge with no customer', async () => {
    const db = makeDb();
    await handleChargeRefunded(makeEvent('charge.refunded', { ...CHARGE, customer: null }), db);
    expect(db.findOrgByStripeCustomerId).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/^ALERT stripe_charge_refunded .*"orgId":null/));
  });

  it('fails on a database error, so the event is retried', async () => {
    const db = makeDb({ findOrgByStripeCustomerId: vi.fn().mockResolvedValue({ ok: false, error: 'DB down' }) });
    const result = await handleChargeRefunded(makeEvent('charge.refunded', CHARGE), db);
    expect(result.ok).toBe(false);
    expect(error).not.toHaveBeenCalled();
  });

  it('fails on an invalid payload', async () => {
    const result = await handleChargeRefunded(makeEvent('charge.refunded', { id: 'ch_1' }), makeDb());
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
    const db = makeDb();
    const result = await handleCustomerDeleted(makeEvent('customer.deleted', { id: 'cus_1' }), db);
    expect(result.ok).toBe(true);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/^ALERT stripe_customer_deleted .*"orgId":"org-1"/));
    expectNoWrites(db);
  });

  it('logs a customer linked to no org', async () => {
    const db = makeDb({ findOrgByStripeCustomerId: vi.fn().mockResolvedValue({ ok: true, orgId: null }) });
    const result = await handleCustomerDeleted(makeEvent('customer.deleted', { id: 'cus_1' }), db);
    expect(result.ok).toBe(true);
    expect(error).not.toHaveBeenCalled();
  });
});

describe('handleCheckoutSessionUnpaid', () => {
  const read = () => vi.fn().mockResolvedValue({
    ok: true,
    subscription: { id: 'sub_1', customer: 'cus_1', status: 'incomplete', items: { data: [{ price: { id: 'price_growth' } }] } },
  });

  it('with a reader, writes the session subscription as Stripe holds it', async () => {
    const db = makeDb();
    const reader = read();
    const result = await handleCheckoutSessionUnpaid(
      makeEvent('checkout.session.async_payment_failed', { customer: 'cus_1', subscription: 'sub_1' }),
      db,
      { price_growth: 'growth' },
      reader,
    );
    expect(result.ok).toBe(true);
    expect(reader).toHaveBeenCalledWith('sub_1');
    expect(db.updateOrgBillingStatus).toHaveBeenCalledWith('org-1', 'incomplete', 'growth', true);
  });

  it('an expired session with no subscription writes nothing', async () => {
    const db = makeDb();
    const reader = read();
    const result = await handleCheckoutSessionUnpaid(makeEvent('checkout.session.expired', { customer: 'cus_1' }), db, {}, reader);
    expect(result.ok).toBe(true);
    expect(reader).not.toHaveBeenCalled();
    expectNoWrites(db);
  });

  it('without a reader writes nothing', async () => {
    const db = makeDb();
    const result = await handleCheckoutSessionUnpaid(
      makeEvent('checkout.session.async_payment_failed', { customer: 'cus_1', subscription: 'sub_1' }),
      db,
      {},
      undefined,
    );
    expect(result.ok).toBe(true);
    expectNoWrites(db);
  });
});
