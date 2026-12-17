import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { handleSubscriptionUpdated, handleSubscriptionDeleted, subscriptionPeriod } from './subscription';
import type { StripeEvent } from '../../../lib/types';
import { STRIPE_SUBSCRIPTION_STATUSES } from '../../../lib/billing';
import { createSubscriptionReader } from '../stripe-api';
import { ORG_ID, billingRequest, billingWrite, firstRow, httpError, okRows, stateWrites, takeUnexpected, world } from '../test-support';

const { captureMessage } = vi.hoisted(() => ({ captureMessage: vi.fn() }));
// An ESM namespace cannot be spied on, so captureMessage is replaced at the module; every other
// export stays real, so a handler that starts using one does not meet `undefined`.
vi.mock('@sentry/cloudflare', async (importOriginal) => ({
  ...await importOriginal<typeof import('@sentry/cloudflare')>(),
  captureMessage,
}));

// A real `createSupabaseAdmin` over a stubbed transport (see test-support.ts): each assertion
// reads the request the handler's database calls produce, so filters, `Prefer` headers and the
// shape each layer hands the next are the production ones. The default org is `ORG_ID`.
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  // Every test, not just the two that used to say so: a request to a route the test did not
  // describe was answered 501 and would otherwise only surface through whatever it broke.
  expect(takeUnexpected()).toEqual([]);
});

function makeSubEvent(object: Record<string, unknown>): StripeEvent {
  return { id: 'evt_1', type: 'customer.subscription.updated', created: 0, data: { object } };
}

/** The `subscriptions` row the handler upserted. */
const subscriptionRow = (w: ReturnType<typeof world>) => firstRow(w.supabase.find('POST', 'subscriptions'));

/**
 * `organizations` answering every write except the billing one with success: the handler's other
 * org updates (the link, the pointer at the subscription row) go through, and only the write
 * under test fails.
 */
const billingWriteFails = (message = 'DB connection error') => (request: { body: unknown }) =>
  'billing_status' in firstRow(request as never)
    ? new Response(message, { status: 500 })
    : Response.json([{ id: ORG_ID }]);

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


describe('handleSubscriptionUpdated', () => {
  it('returns { ok: false } when payload fails schema validation', async () => {
    // id is required — omit it
    const event = makeSubEvent({ customer: 'cus_1', status: 'active' });
    const w = world();
    const result = await handleSubscriptionUpdated(event, w.db);
    expect(result.ok).toBe(false);
    expect(w.supabase.requests).toEqual([]);
    if (!result.ok) expect(result.error).toMatch(/Invalid subscription payload/);
  });

  it('returns { ok: false } when customer field is absent', async () => {
    // customer is required by SubscriptionSchema
    const event = makeSubEvent({ id: 'sub_1', status: 'active' });
    const w = world();
    const result = await handleSubscriptionUpdated(event, w.db);
    expect(result.ok).toBe(false);
    expect(w.supabase.requests).toEqual([]);
  });

  it('returns { ok: false } when the org lookup fails', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const w = world({ 'GET organizations': httpError(500, 'Connection timeout') });
    const result = await handleSubscriptionUpdated(event, w.db);
    expect(result).toEqual({ ok: false, error: 'Failed to find org: HTTP 500: Connection timeout' });
  });

  it('returns { ok: false } when no org found for customer (retryable, will dead-letter)', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const w = world({ 'GET organizations': okRows([]) });
    const result = await handleSubscriptionUpdated(event, w.db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('No org found for Stripe customer cus_1');
    expect(stateWrites(w)).toEqual([]);
  });

  it('links an unlinked customer from metadata.org_id, then writes to that org', async () => {
    const orgId = '550e8400-e29b-41d4-a716-446655440000';
    const event = makeSubEvent({ ...VALID_SUBSCRIPTION, metadata: { org_id: orgId } });
    const w = world({ 'GET organizations': okRows([]) });

    const result = await handleSubscriptionUpdated(event, w.db, MAPPED);

    expect(result).toEqual({ ok: true });
    const link = w.supabase.findAll('PATCH', 'organizations').find((r) => r.url.searchParams.get('stripe_customer_id') === 'is.null')!;
    expect(link.url.searchParams.get('id')).toBe(`eq.${orgId}`);
    expect(link.body).toEqual({ stripe_customer_id: 'cus_1' });
    expect(subscriptionRow(w)).toMatchObject({ organization_id: orgId, stripe_subscription_id: 'sub_1', stripe_price_id: 'price_abc', status: 'active' });
    expect(billingRequest(w.supabase)!.url.searchParams.get('id')).toBe(`eq.${orgId}`);
    expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'active', current_plan: 'growth', quota_version: expect.any(Number) });
  });

  it('does not link a customer that already has an org', async () => {
    const event = makeSubEvent({ ...VALID_SUBSCRIPTION, metadata: { org_id: '550e8400-e29b-41d4-a716-446655440000' } });
    const w = world();

    const result = await handleSubscriptionUpdated(event, w.db, MAPPED);

    expect(result).toEqual({ ok: true });
    const links = w.supabase.findAll('PATCH', 'organizations').filter((r) => r.url.searchParams.get('stripe_customer_id') === 'is.null');
    expect(links).toEqual([]);
  });

  it('upserts the subscription with its price and status when items are present', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const w = world();
    expect(await handleSubscriptionUpdated(event, w.db, MAPPED)).toEqual({ ok: true });
    const row = subscriptionRow(w);
    expect(row).toMatchObject({ organization_id: ORG_ID, stripe_subscription_id: 'sub_1', stripe_price_id: 'price_abc', status: 'active' });
    expect(row).not.toHaveProperty('current_period_start');
    // One subscription row per org: the upsert conflicts on the org, not on the Stripe id.
    expect(w.supabase.find('POST', 'subscriptions')!.url.searchParams.get('on_conflict')).toBe('organization_id');
  });

  // The column sat null for every row the webhook wrote, because it read the period from
  // the subscription object, where Stripe no longer puts it.
  it("passes the first item's billing period through as ISO timestamps", async () => {
    const event = makeSubEvent(SUBSCRIPTION_WITH_PERIOD);
    const w = world();
    expect(await handleSubscriptionUpdated(event, w.db, MAPPED)).toEqual({ ok: true });
    expect(subscriptionRow(w)).toMatchObject({
      stripe_price_id: 'price_abc',
      current_period_start: PERIOD_START_ISO,
      current_period_end: PERIOD_END_ISO,
    });
  });

  it('skips the subscription upsert when items is absent', async () => {
    const event = makeSubEvent({ id: 'sub_1', customer: 'cus_1', status: 'active' });
    const w = world();
    const result = await handleSubscriptionUpdated(event, w.db, {});
    expect(result.ok).toBe(true);
    expect(w.supabase.find('POST', 'subscriptions')).toBeUndefined();
  });

  it('returns { ok: false } when the subscription upsert fails', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const w = world({ 'POST subscriptions': httpError(409, 'Duplicate key violation') });
    const result = await handleSubscriptionUpdated(event, w.db, MAPPED);
    expect(result).toEqual({ ok: false, error: 'Failed to upsert subscription: HTTP 409: Duplicate key violation' });
  });

  it('maps price to plan key when priceToPlan contains the price', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const w = world();
    await handleSubscriptionUpdated(event, w.db, MAPPED);
    expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'active', current_plan: 'growth', quota_version: expect.any(Number) });
    expect(billingRequest(w.supabase)!.url.searchParams.get('id')).toBe(`eq.${ORG_ID}`);
  });

  // S7: an unmapped price used to keep the previous plan, so an enterprise org moved to
  // a price `plans` lacks stayed enterprise while paying less.
  describe('an unmapped price (S7)', () => {
    let error: ReturnType<typeof vi.spyOn>;
    beforeEach(() => { captureMessage.mockClear(); error = vi.spyOn(console, 'error').mockImplementation(() => {}); });

    it.each(['active', 'trialing'])('writes UNPAID_PLAN, alerts and fails a %s subscription so it is dead-lettered', async (status) => {
      const event = makeSubEvent({ ...VALID_SUBSCRIPTION, status });
      const w = world();
      const result = await handleSubscriptionUpdated(event, w.db, { price_other: 'enterprise' });
      expect(billingWrite(w.supabase)).toMatchObject({ billing_status: status, current_plan: 'starter' });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('price_abc');
      expect(error).toHaveBeenCalledWith(expect.stringMatching(/^ALERT stripe_unmapped_price .*"priceId":"price_abc"/));
      expect(captureMessage).toHaveBeenCalledWith(
        expect.stringContaining('price_abc'),
        expect.objectContaining({ level: 'error', fingerprint: ['stripe_unmapped_price', 'price_abc'], extra: expect.objectContaining({ orgId: ORG_ID }) }),
      );
    });

    it.each(['past_due', 'unpaid', 'paused', 'canceled', 'incomplete'])('writes UNPAID_PLAN without failing an unentitled (%s) subscription', async (status) => {
      const event = makeSubEvent({ ...VALID_SUBSCRIPTION, status });
      const w = world();
      const result = await handleSubscriptionUpdated(event, w.db, {});
      expect(billingWrite(w.supabase)).toMatchObject({ billing_status: status, current_plan: 'starter' });
      expect(result.ok).toBe(true);
      expect(error).not.toHaveBeenCalled();
      // No ALERT, but Sentry still hears that the plan was replaced.
      expect(captureMessage).toHaveBeenCalledWith(
        expect.stringContaining('price_abc'),
        expect.objectContaining({ level: 'error', fingerprint: ['stripe_unmapped_price', 'price_abc'] }),
      );
    });

    it('leaves the plan as it is for a subscription with no item (a Checkout stub)', async () => {
      const event = makeSubEvent({ ...VALID_SUBSCRIPTION, items: { data: [] } });
      const w = world();
      const result = await handleSubscriptionUpdated(event, w.db, {});
      expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'active' });
      expect(billingWrite(w.supabase)).not.toHaveProperty('current_plan');
      expect(result.ok).toBe(true);
      expect(captureMessage).not.toHaveBeenCalled();
    });

    it('reports nothing to Sentry for a mapped price', async () => {
      await handleSubscriptionUpdated(makeSubEvent(VALID_SUBSCRIPTION), world().db, MAPPED);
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
    const w = world();
    await handleSubscriptionUpdated(event, w.db, MAPPED);
    expect(billingWrite(w.supabase)).toMatchObject({ billing_status: status, current_plan: 'growth' });
  });

  it('falls back to inactive and warns on a status Stripe has not defined yet', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const event = makeSubEvent({ ...VALID_SUBSCRIPTION, status: 'some_future_status' });
    const w = world();
    await handleSubscriptionUpdated(event, w.db, MAPPED);
    // Safe by default — an unknown state must not grant entitlement...
    expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'inactive', current_plan: 'growth' });
    // ...but visible, which the old silent fallthrough was not.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('some_future_status'));
  });

  // The row written to `subscriptions` and the org's billing_status must agree; they are
  // written by two different calls from the same handler and could drift apart.
  it('writes the same status to the subscriptions row and the org', async () => {
    const event = makeSubEvent({ ...VALID_SUBSCRIPTION, status: 'trialing' });
    const w = world();
    await handleSubscriptionUpdated(event, w.db, MAPPED);
    expect(subscriptionRow(w)).toMatchObject({ stripe_price_id: 'price_abc', status: 'trialing' });
    expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'trialing', current_plan: 'growth' });
  });

  it('points the org at the subscription row it just wrote', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const w = world();
    await handleSubscriptionUpdated(event, w.db, MAPPED);
    const pointer = w.supabase.findAll('PATCH', 'organizations').map(firstRow).find((row) => 'active_subscription_id' in row);
    expect(pointer).toEqual({ active_subscription_id: 'subrow-1' });
  });

  it('returns { ok: false } when the billing update fails', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const w = world({ 'PATCH organizations': billingWriteFails() });
    const result = await handleSubscriptionUpdated(event, w.db, MAPPED);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('Failed to update org: HTTP 500: DB connection error');
  });

  it('returns { ok: true } on fully successful path', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const w = world();
    const result = await handleSubscriptionUpdated(event, w.db, { price_abc: 'enterprise' });
    expect(result.ok).toBe(true);
  });
});

describe('handleSubscriptionDeleted', () => {
  it('returns { ok: false } when payload fails schema validation', async () => {
    const event = makeSubEvent({ customer: 'cus_1', status: 'canceled' });
    const w = world();
    const result = await handleSubscriptionDeleted(event, w.db);
    expect(result.ok).toBe(false);
    expect(w.supabase.requests).toEqual([]);
    if (!result.ok) expect(result.error).toMatch(/Invalid subscription payload/);
  });

  it('returns { ok: false } when customer field is absent', async () => {
    const event = makeSubEvent({ id: 'sub_1', status: 'canceled' });
    const w = world();
    const result = await handleSubscriptionDeleted(event, w.db);
    expect(result.ok).toBe(false);
    expect(w.supabase.requests).toEqual([]);
  });

  it('returns { ok: false } when the org lookup fails', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const w = world({ 'GET organizations': httpError(500, 'Connection timeout') });
    const result = await handleSubscriptionDeleted(event, w.db);
    expect(result).toEqual({ ok: false, error: 'Failed to find org: HTTP 500: Connection timeout' });
  });

  it('returns { ok: false } when no org found for customer (retryable, will dead-letter)', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const w = world({ 'GET organizations': okRows([]) });
    const result = await handleSubscriptionDeleted(event, w.db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('No org found for Stripe customer cus_1');
    expect(stateWrites(w)).toEqual([]);
  });

  // The update path resolves the org through `resolveOrgId`, which links an unlinked customer
  // from `metadata.org_id`; the delete path looked the customer up alone, so a delete for a
  // subscription created outside Checkout, before the link existed, dead-lettered.
  it('links an unlinked customer from metadata.org_id, then applies the delete to that org', async () => {
    const orgId = '550e8400-e29b-41d4-a716-446655440000';
    const w = world({ 'GET organizations': okRows([]) });

    const result = await handleSubscriptionDeleted(makeSubEvent({ ...VALID_SUBSCRIPTION, metadata: { org_id: orgId } }), w.db);

    expect(result).toEqual({ ok: true });
    const link = w.supabase.findAll('PATCH', 'organizations').find((r) => r.url.searchParams.get('stripe_customer_id') === 'is.null')!;
    expect(link.url.searchParams.get('id')).toBe(`eq.${orgId}`);
    expect(link.body).toEqual({ stripe_customer_id: 'cus_1' });
    expect(billingRequest(w.supabase)!.url.searchParams.get('id')).toBe(`eq.${orgId}`);
    expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'canceled', current_plan: 'starter' });
  });

  it('does not link on a metadata.org_id that is not a UUID', async () => {
    const w = world({ 'GET organizations': okRows([]) });

    const result = await handleSubscriptionDeleted(makeSubEvent({ ...VALID_SUBSCRIPTION, metadata: { org_id: 'not-a-uuid' } }), w.db);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('metadata.org_id is not a UUID');
    expect(stateWrites(w)).toEqual([]);
  });

  it('upserts the subscription as canceled when items are present, and clears the org\'s pointer to it', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const w = world();
    await handleSubscriptionDeleted(event, w.db);
    expect(subscriptionRow(w)).toMatchObject({ organization_id: ORG_ID, stripe_subscription_id: 'sub_1', stripe_price_id: 'price_abc', status: 'canceled' });
    // A terminal status clears the pointer rather than setting it.
    const pointer = w.supabase.findAll('PATCH', 'organizations').map(firstRow).find((row) => 'active_subscription_id' in row);
    expect(pointer).toEqual({ active_subscription_id: null });
  });

  it('keeps the final billing period on the canceled row', async () => {
    const event = makeSubEvent(SUBSCRIPTION_WITH_PERIOD);
    const w = world();
    await handleSubscriptionDeleted(event, w.db);
    expect(subscriptionRow(w)).toMatchObject({
      status: 'canceled',
      current_period_start: PERIOD_START_ISO,
      current_period_end: PERIOD_END_ISO,
    });
  });

  it('skips the subscription upsert when items is absent', async () => {
    const event = makeSubEvent({ id: 'sub_1', customer: 'cus_1', status: 'canceled' });
    const w = world();
    const result = await handleSubscriptionDeleted(event, w.db);
    expect(result.ok).toBe(true);
    expect(w.supabase.find('POST', 'subscriptions')).toBeUndefined();
  });

  it('returns { ok: false } when the subscription upsert fails', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const w = world({ 'POST subscriptions': httpError(409, 'Duplicate key violation') });
    const result = await handleSubscriptionDeleted(event, w.db);
    expect(result).toEqual({ ok: false, error: 'Failed to mark subscription canceled: HTTP 409: Duplicate key violation' });
  });

  it('downgrades org to starter plan with canceled billing status', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const w = world();
    await handleSubscriptionDeleted(event, w.db);
    expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'canceled', current_plan: 'starter', quota_version: expect.any(Number) });
    expect(billingRequest(w.supabase)!.url.searchParams.get('id')).toBe(`eq.${ORG_ID}`);
  });

  it('returns { ok: false } when the downgrade fails', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const w = world({ 'PATCH organizations': billingWriteFails() });
    const result = await handleSubscriptionDeleted(event, w.db);
    expect(result).toEqual({ ok: false, error: 'Failed to downgrade org: HTTP 500: DB connection error' });
  });

  it('returns { ok: true } on fully successful path', async () => {
    const event = makeSubEvent(VALID_SUBSCRIPTION);
    const w = world();
    const result = await handleSubscriptionDeleted(event, w.db);
    expect(result.ok).toBe(true);
  });

  // A delete for a subscription the org no longer holds is stale: Stripe does not order
  // events, and a dead-lettered delete is replayed by the cron after the customer has
  // resubscribed. Applying it cancelled the live subscription's row, cleared the pointer and
  // downgraded an org that was still paying.
  describe('a delete for a subscription the org no longer holds', () => {
    const LIVE_ROW = (id: string, status = 'active') => okRows([{ stripe_subscription_id: id, status }]);

    it('changes nothing when the org holds a different live subscription', async () => {
      const w = world({ 'GET subscriptions': LIVE_ROW('sub_new') });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const result = await handleSubscriptionDeleted(makeSubEvent({ ...VALID_SUBSCRIPTION, id: 'sub_old' }), w.db);

      expect(result).toEqual({ ok: true });
      expect(stateWrites(w)).toEqual([]);
      expect(w.supabase.find('GET', 'subscriptions')!.url.searchParams.get('organization_id')).toBe(`eq.${ORG_ID}`);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('sub_old'));
    });

    // The positive control: the guard must not swallow the delete it exists to let through.
    it('still downgrades when the live subscription is the one being deleted', async () => {
      const w = world({ 'GET subscriptions': LIVE_ROW('sub_1') });

      const result = await handleSubscriptionDeleted(makeSubEvent(VALID_SUBSCRIPTION), w.db);

      expect(result).toEqual({ ok: true });
      expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'canceled', current_plan: 'starter' });
      expect(subscriptionRow(w)).toMatchObject({ stripe_subscription_id: 'sub_1', status: 'canceled' });
    });

    it('fails the event, so it is retried, when the org\'s subscription cannot be read', async () => {
      const w = world({ 'GET subscriptions': httpError(500, 'Connection timeout') });

      const result = await handleSubscriptionDeleted(makeSubEvent(VALID_SUBSCRIPTION), w.db);

      expect(result).toEqual({ ok: false, error: 'Failed to read the org\'s subscription: HTTP 500: Connection timeout' });
      expect(stateWrites(w)).toEqual([]);
    });
  });
});

// The same hazard as a stale delete, through the update path: a dead-lettered event for the
// subscription the customer replaced is replayed after the new one is live. What it writes is
// terminal (the event says canceled, or Stripe, read now, does), and writing it cancelled the
// org's live row, cleared the pointer and downgraded an org that was still paying.
describe('handleSubscriptionUpdated for a subscription the org no longer holds', () => {
  const LIVE_ROW = (id: string) => okRows([{ stripe_subscription_id: id, status: 'active' }]);
  const OLD = { ...VALID_SUBSCRIPTION, id: 'sub_old' };
  const stripeSays = (status: string) => vi.fn(async () => Response.json({ ...OLD, status }));
  const readerFor = (stripe: ReturnType<typeof stripeSays>) => createSubscriptionReader('sk_test_1', stripe as unknown as typeof fetch);

  it('changes nothing when the event\'s own copy is terminal and the org holds another live subscription', async () => {
    const w = world({ 'GET subscriptions': LIVE_ROW('sub_new') });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await handleSubscriptionUpdated(makeSubEvent({ ...OLD, status: 'canceled' }), w.db, MAPPED);

    expect(result).toEqual({ ok: true });
    expect(stateWrites(w)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('sub_old'));
  });

  it('changes nothing when Stripe, read now, says the old subscription is canceled', async () => {
    const w = world({ 'GET subscriptions': LIVE_ROW('sub_new') });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // The replayed event still says active; the read is what is terminal.
    const stripe = stripeSays('canceled');

    const result = await handleSubscriptionUpdated(makeSubEvent({ ...OLD, status: 'active' }), w.db, MAPPED, readerFor(stripe));

    expect(result).toEqual({ ok: true });
    expect(stripe).toHaveBeenCalled();
    expect(stateWrites(w)).toEqual([]);
  });

  // The controls: the guard must let through what it exists not to block.
  it('still writes a terminal state for the subscription the org holds', async () => {
    const w = world({ 'GET subscriptions': LIVE_ROW('sub_old') });

    const result = await handleSubscriptionUpdated(makeSubEvent({ ...OLD, status: 'canceled' }), w.db, MAPPED);

    expect(result).toEqual({ ok: true });
    expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'canceled' });
    expect(subscriptionRow(w)).toMatchObject({ stripe_subscription_id: 'sub_old', status: 'canceled' });
  });

  it('still lets a new live subscription replace the one the org holds (the upgrade path)', async () => {
    const w = world({ 'GET subscriptions': LIVE_ROW('sub_old') });

    const result = await handleSubscriptionUpdated(makeSubEvent({ ...VALID_SUBSCRIPTION, id: 'sub_new', status: 'active' }), w.db, MAPPED);

    expect(result).toEqual({ ok: true });
    expect(subscriptionRow(w)).toMatchObject({ stripe_subscription_id: 'sub_new', status: 'active' });
    expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'active', current_plan: 'growth' });
  });

  it('fails the event, so it is retried, when the org\'s subscription cannot be read', async () => {
    const w = world({ 'GET subscriptions': httpError(500, 'Connection timeout') });

    const result = await handleSubscriptionUpdated(makeSubEvent({ ...OLD, status: 'canceled' }), w.db, MAPPED);

    expect(result).toEqual({ ok: false, error: 'Failed to read the org\'s subscription: HTTP 500: Connection timeout' });
    expect(stateWrites(w)).toEqual([]);
  });
});

// Sign-up review S3: an event's own copy can be stale (out-of-order delivery, or a dead
// letter replayed after later events). With a reader bound, what Stripe holds now is
// written instead.
describe('handleSubscriptionUpdated with a Stripe reader (S3)', () => {
  /** The real reader over a Stripe that answers with the subscription in `status` on `price`. */
  const current = (status: string, price = 'price_growth') => {
    const stripe = vi.fn(async () => Response.json({ id: 'sub_1', customer: 'cus_1', status, items: { data: [{ price: { id: price } }] } }));
    return { stripe, read: createSubscriptionReader('sk_test_1', stripe as unknown as typeof fetch) };
  };

  it('writes the current state, not a stale replayed one', async () => {
    const w = world();
    // The replayed event says active on growth; Stripe now says canceled.
    const { stripe, read } = current('canceled');
    const result = await handleSubscriptionUpdated(
      makeSubEvent({ ...VALID_SUBSCRIPTION, status: 'active', items: { data: [{ price: { id: 'price_growth' } }] } }),
      w.db,
      { price_growth: 'growth' },
      read,
    );
    expect(result.ok).toBe(true);
    expect(stripe).toHaveBeenCalledWith('https://api.stripe.com/v1/subscriptions/sub_1', expect.anything());
    expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'canceled', current_plan: 'growth' });
    expect(subscriptionRow(w)).toMatchObject({ status: 'canceled' });
  });

  it('writes the current state when an older event lands after a newer one', async () => {
    const w = world();
    // subscription.created(incomplete) processed after the payment went through.
    await handleSubscriptionUpdated(makeSubEvent({ ...VALID_SUBSCRIPTION, status: 'incomplete' }), w.db, { price_growth: 'growth' }, current('active').read);
    expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'active', current_plan: 'growth' });
  });

  it('fails the event when Stripe cannot be read, so it is retried', async () => {
    const w = world();
    const stripe = vi.fn(async () => new Response('{}', { status: 503 }));
    const read = createSubscriptionReader('sk_test_1', stripe as unknown as typeof fetch);
    const result = await handleSubscriptionUpdated(makeSubEvent(VALID_SUBSCRIPTION), w.db, {}, read);
    expect(result).toEqual({ ok: false, error: 'Stripe read of sub_1 failed: HTTP 503' });
    expect(stateWrites(w)).toEqual([]);
  });

  it('writes the event\'s copy, and warns, while no reader is bound', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const w = world();
    const result = await handleSubscriptionUpdated(makeSubEvent(VALID_SUBSCRIPTION), w.db, MAPPED);
    expect(result.ok).toBe(true);
    expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'active', current_plan: 'growth' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('STRIPE_SECRET_KEY unbound'));
  });
});
