import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { handleSubscriptionUpdated, handleSubscriptionDeleted, subscriptionPeriod } from './subscription';
import type { StripeEvent } from '../../../lib/types';
import type { SupabaseAdmin } from '../supabase';
import { STRIPE_SUBSCRIPTION_STATUSES } from '../../../lib/billing';

const { captureMessage } = vi.hoisted(() => ({ captureMessage: vi.fn() }));
// An ESM namespace cannot be spied on, so captureMessage is replaced at the module; every other
// export stays real, so a handler that starts using one does not meet `undefined`.
vi.mock('@sentry/cloudflare', async (importOriginal) => ({
  ...await importOriginal<typeof import('@sentry/cloudflare')>(),
  captureMessage,
}));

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

function makeSubEvent(object: Record<string, unknown>): StripeEvent {
  return { id: 'evt_1', type: 'customer.subscription.updated', created: 0, data: { object } };
}

/** A price map holding VALID_SUBSCRIPTION's price, for tests not about mapping. */
const MAPPED = { price_abc: 'growth' } as const;

const VALID_SUBSCRIPTION = {
  id: 'sub_1',
  customer: 'cus_1',
  status: 'active',
  items: { data: [{ price: { id: 'price_abc' } }] },
};

// Epoch seconds, as Stripe sends them; the item-level fields are where API 2025-03-31+
// puts the period (the subscription-level ones arrive null).
const PERIOD_START_S = 1_788_158_217;
const PERIOD_END_S = 1_790_750_217;
const PERIOD_START_ISO = '2026-08-31T06:36:57.000Z';
const PERIOD_END_ISO = '2026-09-30T06:36:57.000Z';
const PERIOD_ITEM = {
  price: { id: 'price_abc' },
  current_period_start: PERIOD_START_S,
  current_period_end: PERIOD_END_S,
};
const SUBSCRIPTION_WITH_PERIOD = { ...VALID_SUBSCRIPTION, items: { data: [PERIOD_ITEM] } };

describe('subscriptionPeriod', () => {
  it('is undefined when there is no item', () => {
    expect(subscriptionPeriod(undefined)).toBeUndefined();
  });

  it('is undefined when the item carries no period', () => {
    expect(subscriptionPeriod({ price: { id: 'price_abc' } })).toBeUndefined();
  });

  it.each([
    ['start only', { price: { id: 'price_abc' }, current_period_start: PERIOD_START_S }],
    ['end only', { price: { id: 'price_abc' }, current_period_end: PERIOD_END_S }],
  ])('is undefined for a half-open period (%s) rather than persisting one bound', (_label, item) => {
    expect(subscriptionPeriod(item)).toBeUndefined();
  });

  it('converts epoch seconds to ISO timestamps', () => {
    expect(subscriptionPeriod(PERIOD_ITEM)).toEqual({ start: PERIOD_START_ISO, end: PERIOD_END_ISO });
  });
});

describe('handleSubscriptionUpdated', () => {
  it('returns { ok: false } when payload fails schema validation', async () => {
    // id is required — omit it
    const event = makeSubEvent({ customer: 'cus_1', status: 'active' });
    const db = makeDb();
    const result = await handleSubscriptionUpdated(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/Invalid subscription payload/);
  });

  it('returns { ok: false } when customer field is absent', async () => {
    // customer is required by SubscriptionSchema
    const event = makeSubEvent({ id: 'sub_1', status: 'active' });
    const db = makeDb();
    const result = await handleSubscriptionUpdated(event, db);
    expect(result.ok).toBe(false);
  });

  it('returns { ok: false } when findOrgByStripeCustomerId fails', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const db = makeDb({ findOrgByStripeCustomerId: vi.fn().mockResolvedValue({ ok: false, error: 'HTTP 500: Connection timeout' }) });
    const result = await handleSubscriptionUpdated(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Failed to find org');
  });

  it('returns { ok: false } when no org found for customer (retryable, will dead-letter)', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const db = makeDb({ findOrgByStripeCustomerId: vi.fn().mockResolvedValue({ ok: true, orgId: null }) });
    const result = await handleSubscriptionUpdated(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('No org found for Stripe customer cus_1');
    expect(db.upsertSubscription).not.toHaveBeenCalled();
    expect(db.updateOrgBillingStatus).not.toHaveBeenCalled();
  });

  it('links an unlinked customer from metadata.org_id, then writes to that org', async () => {
    const orgId = '550e8400-e29b-41d4-a716-446655440000';
    const event = makeSubEvent({ ...VALID_SUBSCRIPTION, metadata: { org_id: orgId } });
    const db = makeDb({ findOrgByStripeCustomerId: vi.fn().mockResolvedValue({ ok: true, orgId: null }) });

    const result = await handleSubscriptionUpdated(event, db, { price_abc: 'growth' });

    expect(result).toEqual({ ok: true });
    expect(db.linkStripeCustomerIfUnlinked).toHaveBeenCalledWith(orgId, 'cus_1');
    expect(db.upsertSubscription).toHaveBeenCalledWith(orgId, 'sub_1', 'price_abc', 'active', undefined);
    expect(db.updateOrgBillingStatus).toHaveBeenCalledWith(orgId, 'active', 'growth', true);
  });

  it('does not link a customer that already has an org', async () => {
    const event = makeSubEvent({ ...VALID_SUBSCRIPTION, metadata: { org_id: '550e8400-e29b-41d4-a716-446655440000' } });
    const db = makeDb();

    await handleSubscriptionUpdated(event, db, {});

    expect(db.linkStripeCustomerIfUnlinked).not.toHaveBeenCalled();
  });

  it('calls upsertSubscription with price and status when items present', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const db = makeDb();
    await handleSubscriptionUpdated(event, db, {});
    expect(db.upsertSubscription).toHaveBeenCalledWith('org-1', 'sub_1', 'price_abc', 'active', undefined);
  });

  // The column sat null for every row the webhook wrote, because it read the period from
  // the subscription object, where Stripe no longer puts it.
  it("passes the first item's billing period through as ISO timestamps", async () => {
    const event = makeSubEvent(SUBSCRIPTION_WITH_PERIOD);
    const db = makeDb();
    await handleSubscriptionUpdated(event, db, {});
    expect(db.upsertSubscription).toHaveBeenCalledWith('org-1', 'sub_1', 'price_abc', 'active', {
      start: PERIOD_START_ISO,
      end: PERIOD_END_ISO,
    });
  });

  it('skips upsertSubscription when items is absent', async () => {
    const event = makeSubEvent({ id: 'sub_1', customer: 'cus_1', status: 'active' });
    const db = makeDb();
    const result = await handleSubscriptionUpdated(event, db, {});
    expect(result.ok).toBe(true);
    expect(db.upsertSubscription).not.toHaveBeenCalled();
  });

  it('returns { ok: false } when upsertSubscription fails', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const db = makeDb({ upsertSubscription: vi.fn().mockResolvedValue({ ok: false, error: 'HTTP 409: Duplicate key violation' }) });
    const result = await handleSubscriptionUpdated(event, db, {});
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Failed to upsert subscription');
  });

  it('maps price to plan key when priceToPlan contains the price', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const db = makeDb();
    await handleSubscriptionUpdated(event, db, { price_abc: 'growth' });
    expect(db.updateOrgBillingStatus).toHaveBeenCalledWith('org-1', 'active', 'growth', true);
  });

  // S7: an unmapped price used to keep the previous plan, so an enterprise org moved to
  // a price `plans` lacks stayed enterprise while paying less.
  describe('an unmapped price (S7)', () => {
    let error: ReturnType<typeof vi.spyOn>;
    beforeEach(() => { captureMessage.mockClear(); error = vi.spyOn(console, 'error').mockImplementation(() => {}); });
    afterEach(() => { error.mockRestore(); });

    it.each(['active', 'trialing'])('writes UNPAID_PLAN, alerts and fails a %s subscription so it is dead-lettered', async (status) => {
      const event = makeSubEvent({ ...VALID_SUBSCRIPTION, status });
      const db = makeDb();
      const result = await handleSubscriptionUpdated(event, db, { price_other: 'enterprise' });
      expect(db.updateOrgBillingStatus).toHaveBeenCalledWith('org-1', status, 'starter', true);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('price_abc');
      expect(error).toHaveBeenCalledWith(expect.stringMatching(/^ALERT stripe_unmapped_price .*"priceId":"price_abc"/));
      expect(captureMessage).toHaveBeenCalledWith(
        expect.stringContaining('price_abc'),
        expect.objectContaining({ level: 'error', fingerprint: ['stripe_unmapped_price', 'price_abc'], extra: expect.objectContaining({ orgId: 'org-1' }) }),
      );
    });

    it.each(['past_due', 'unpaid', 'paused', 'canceled', 'incomplete'])('writes UNPAID_PLAN without failing an unentitled (%s) subscription', async (status) => {
      const event = makeSubEvent({ ...VALID_SUBSCRIPTION, status });
      const db = makeDb();
      const result = await handleSubscriptionUpdated(event, db, {});
      expect(db.updateOrgBillingStatus).toHaveBeenCalledWith('org-1', status, 'starter', true);
      expect(result.ok).toBe(true);
      expect(error).not.toHaveBeenCalled();
      // No ALERT, but Sentry still hears that the plan was replaced.
      expect(captureMessage).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ level: 'error' }));
    });

    it('leaves the plan as it is for a subscription with no item (a Checkout stub)', async () => {
      const event = makeSubEvent({ ...VALID_SUBSCRIPTION, items: { data: [] } });
      const db = makeDb();
      const result = await handleSubscriptionUpdated(event, db, {});
      expect(db.updateOrgBillingStatus).toHaveBeenCalledWith('org-1', 'active', undefined, true);
      expect(result.ok).toBe(true);
      expect(captureMessage).not.toHaveBeenCalled();
    });

    it('reports nothing to Sentry for a mapped price', async () => {
      await handleSubscriptionUpdated(makeSubEvent(VALID_SUBSCRIPTION), makeDb(), MAPPED);
      expect(captureMessage).not.toHaveBeenCalled();
    });
  });

  // billing_status now mirrors Stripe's vocabulary, so every status is stored verbatim.
  //
  // This replaces a test that asserted `trialing` -> 'inactive' as intended behaviour.
  // It passed for four months because no real subscription had ever reached the Worker,
  // so the test documented the defect rather than catching it. The exhaustive list is
  // kept here — not just in billing.test.ts — because this is where a regression would
  // actually surface: what the handler writes to the org row (CR27).
  it.each(STRIPE_SUBSCRIPTION_STATUSES)('stores Stripe status %s verbatim', async (status) => {
    const event = makeSubEvent({ ...VALID_SUBSCRIPTION, status });
    const db = makeDb();
    await handleSubscriptionUpdated(event, db, MAPPED);
    expect(db.updateOrgBillingStatus).toHaveBeenCalledWith('org-1', status, 'growth', true);
  });

  it('falls back to inactive and warns on a status Stripe has not defined yet', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const event = makeSubEvent({ ...VALID_SUBSCRIPTION, status: 'some_future_status' });
    const db = makeDb();
    await handleSubscriptionUpdated(event, db, MAPPED);
    // Safe by default — an unknown state must not grant entitlement...
    expect(db.updateOrgBillingStatus).toHaveBeenCalledWith('org-1', 'inactive', 'growth', true);
    // ...but visible, which the old silent fallthrough was not.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('some_future_status'));
    warn.mockRestore();
  });

  // The row written to `subscriptions` and the org's billing_status must agree; they are
  // written by two different calls from the same handler and could drift apart.
  it('writes the same status to the subscriptions row and the org', async () => {
    const event = makeSubEvent({ ...VALID_SUBSCRIPTION, status: 'trialing' });
    const db = makeDb();
    await handleSubscriptionUpdated(event, db, MAPPED);
    expect(db.upsertSubscription).toHaveBeenCalledWith('org-1', 'sub_1', 'price_abc', 'trialing', undefined);
    expect(db.updateOrgBillingStatus).toHaveBeenCalledWith('org-1', 'trialing', 'growth', true);
  });

  it('returns { ok: false } when updateOrgBillingStatus fails', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const db = makeDb({ updateOrgBillingStatus: vi.fn().mockResolvedValue({ ok: false, error: 'HTTP 500: DB connection error' }) });
    const result = await handleSubscriptionUpdated(event, db, {});
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Failed to update org');
  });

  it('returns { ok: true } on fully successful path', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const db = makeDb();
    const result = await handleSubscriptionUpdated(event, db, { price_abc: 'enterprise' });
    expect(result.ok).toBe(true);
  });
});

describe('handleSubscriptionDeleted', () => {
  it('returns { ok: false } when payload fails schema validation', async () => {
    const event = makeSubEvent({ customer: 'cus_1', status: 'canceled' });
    const db = makeDb();
    const result = await handleSubscriptionDeleted(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/Invalid subscription payload/);
  });

  it('returns { ok: false } when customer field is absent', async () => {
    const event = makeSubEvent({ id: 'sub_1', status: 'canceled' });
    const db = makeDb();
    const result = await handleSubscriptionDeleted(event, db);
    expect(result.ok).toBe(false);
  });

  it('returns { ok: false } when findOrgByStripeCustomerId fails', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const db = makeDb({ findOrgByStripeCustomerId: vi.fn().mockResolvedValue({ ok: false, error: 'HTTP 500: Connection timeout' }) });
    const result = await handleSubscriptionDeleted(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Failed to find org');
  });

  it('returns { ok: false } when no org found for customer (retryable, will dead-letter)', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const db = makeDb({ findOrgByStripeCustomerId: vi.fn().mockResolvedValue({ ok: true, orgId: null }) });
    const result = await handleSubscriptionDeleted(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('No org found for Stripe customer cus_1');
    expect(db.upsertSubscription).not.toHaveBeenCalled();
    expect(db.updateOrgBillingStatus).not.toHaveBeenCalled();
  });

  it('calls upsertSubscription with canceled status when items present', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const db = makeDb();
    await handleSubscriptionDeleted(event, db);
    expect(db.upsertSubscription).toHaveBeenCalledWith('org-1', 'sub_1', 'price_abc', 'canceled', undefined);
  });

  it('keeps the final billing period on the canceled row', async () => {
    const event = makeSubEvent(SUBSCRIPTION_WITH_PERIOD);
    const db = makeDb();
    await handleSubscriptionDeleted(event, db);
    expect(db.upsertSubscription).toHaveBeenCalledWith('org-1', 'sub_1', 'price_abc', 'canceled', {
      start: PERIOD_START_ISO,
      end: PERIOD_END_ISO,
    });
  });

  it('skips upsertSubscription when items is absent', async () => {
    const event = makeSubEvent({ id: 'sub_1', customer: 'cus_1', status: 'canceled' });
    const db = makeDb();
    const result = await handleSubscriptionDeleted(event, db);
    expect(result.ok).toBe(true);
    expect(db.upsertSubscription).not.toHaveBeenCalled();
  });

  it('returns { ok: false } when upsertSubscription fails', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const db = makeDb({ upsertSubscription: vi.fn().mockResolvedValue({ ok: false, error: 'HTTP 409: Duplicate key violation' }) });
    const result = await handleSubscriptionDeleted(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Failed to mark subscription canceled');
  });

  it('downgrades org to starter plan with canceled billing status', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const db = makeDb();
    await handleSubscriptionDeleted(event, db);
    expect(db.updateOrgBillingStatus).toHaveBeenCalledWith('org-1', 'canceled', 'starter', true);
  });

  it('returns { ok: false } when updateOrgBillingStatus fails', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const db = makeDb({ updateOrgBillingStatus: vi.fn().mockResolvedValue({ ok: false, error: 'HTTP 500: DB connection error' }) });
    const result = await handleSubscriptionDeleted(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Failed to downgrade org');
  });

  it('returns { ok: true } on fully successful path', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const db = makeDb();
    const result = await handleSubscriptionDeleted(event, db);
    expect(result.ok).toBe(true);
  });
});

// Sign-up review S3: an event's own copy can be stale (out-of-order delivery, or a dead
// letter replayed after later events). With a reader bound, what Stripe holds now is
// written instead.
describe('handleSubscriptionUpdated with a Stripe reader (S3)', () => {
  const current = (status: string, price = 'price_growth') => ({
    ok: true as const,
    subscription: { id: 'sub_1', customer: 'cus_1', status, items: { data: [{ price: { id: price } }] } },
  });

  it('writes the current state, not a stale replayed one', async () => {
    const db = makeDb();
    // The replayed event says active on growth; Stripe now says canceled.
    const read = vi.fn().mockResolvedValue(current('canceled'));
    const result = await handleSubscriptionUpdated(
      makeSubEvent({ ...VALID_SUBSCRIPTION, status: 'active', items: { data: [{ price: { id: 'price_growth' } }] } }),
      db,
      { price_growth: 'growth' },
      read,
    );
    expect(result.ok).toBe(true);
    expect(read).toHaveBeenCalledWith('sub_1');
    expect(db.updateOrgBillingStatus).toHaveBeenCalledWith('org-1', 'canceled', 'growth', true);
    expect(db.updateOrgBillingStatus).not.toHaveBeenCalledWith('org-1', 'active', expect.anything(), expect.anything());
  });

  it('writes the current state when an older event lands after a newer one', async () => {
    const db = makeDb();
    // subscription.created(incomplete) processed after the payment went through.
    const read = vi.fn().mockResolvedValue(current('active'));
    await handleSubscriptionUpdated(makeSubEvent({ ...VALID_SUBSCRIPTION, status: 'incomplete' }), db, { price_growth: 'growth' }, read);
    expect(db.updateOrgBillingStatus).toHaveBeenCalledWith('org-1', 'active', 'growth', true);
  });

  it('fails the event when Stripe cannot be read, so it is retried', async () => {
    const db = makeDb();
    const read = vi.fn().mockResolvedValue({ ok: false, error: 'Stripe read of sub_1 failed: HTTP 503' });
    const result = await handleSubscriptionUpdated(makeSubEvent(VALID_SUBSCRIPTION), db, {}, read);
    expect(result).toEqual({ ok: false, error: 'Stripe read of sub_1 failed: HTTP 503' });
    expect(db.updateOrgBillingStatus).not.toHaveBeenCalled();
  });

  it('writes the event\'s copy, and warns, while no reader is bound', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = makeDb();
    const result = await handleSubscriptionUpdated(makeSubEvent(VALID_SUBSCRIPTION), db, { price_abc: 'growth' });
    expect(result.ok).toBe(true);
    expect(db.updateOrgBillingStatus).toHaveBeenCalledWith('org-1', 'active', 'growth', true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('STRIPE_SECRET_KEY unbound'));
  });
});
