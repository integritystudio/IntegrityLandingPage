import { describe, it, expect, vi, afterEach } from 'vitest';
import { handleInvoicePaid, handleInvoicePaymentActionRequired, handleInvoicePaymentFailed } from './invoice';
import type { StripeEvent } from '../../../lib/types';
import { createSubscriptionReader } from '../stripe-api';
import { ORG_ID, billingRequest, billingWrite, httpError, okRows, stateWrites, world } from '../test-support';

// A real `createSupabaseAdmin` over a stubbed transport (see test-support.ts): the org lookup,
// the link and the billing write are the production requests, read back from the stub.
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeEvent(object: Record<string, unknown>): StripeEvent {
  return { id: 'evt_1', type: 'invoice.paid', created: 0, data: { object } };
}

/** The billing write with the org row it addressed. */
function billingPatch(w: ReturnType<typeof world>) {
  const request = billingRequest(w.supabase);
  return request && { org: request.url.searchParams.get('id'), ...(request.body as Record<string, unknown>) };
}

describe('handleInvoicePaid', () => {
  it('returns { ok: false } when payload fails schema validation', async () => {
    // customer must be a string; pass a number to fail the schema
    const event = makeEvent({ customer: 123, subscription: 'sub_1' });
    const { db } = world();
    const result = await handleInvoicePaid(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/Invalid invoice payload/);
  });

  it('returns { ok: false } when customer field is absent', async () => {
    const event = makeEvent({ subscription: 'sub_1' });
    const { db } = world();
    // customer is required by the schema, so this should fail schema validation
    const result = await handleInvoicePaid(event, db);
    expect(result.ok).toBe(false);
  });

  // Stripe API 2025-04-30 removed the top-level `subscription` field. Reading only the
  // legacy location dead-lettered every subscription invoice on API 2025-09-30.clover
  // with "Invoice missing subscription".
  it('accepts the subscription from parent.subscription_details (API 2025-04-30+)', async () => {
    const event = makeEvent({
      customer: 'cus_1',
      parent: {
        type: 'subscription_details',
        subscription_details: { subscription: 'sub_1', metadata: {} },
      },
    });
    const w = world();
    const result = await handleInvoicePaid(event, w.db);
    expect(result.ok).toBe(true);
    expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'active', quota_version: expect.any(Number) });
  });

  it('prefers parent.subscription_details over the legacy field when both are present', async () => {
    const event = makeEvent({
      customer: 'cus_1',
      subscription: 'sub_legacy',
      parent: { subscription_details: { subscription: 'sub_new' } },
    });
    const { db } = world();
    const result = await handleInvoicePaid(event, db);
    expect(result.ok).toBe(true);
  });

  // A one-off charge is not a failure: dead-lettering it burned five retries and ended in an
  // `ALERT stripe_dead_letter_abandoned` for an event nothing was wrong with. (The guard exists
  // because of CR27, where a payload shape change made every subscription invoice look like
  // this one; the skip is logged with the event id so that would not go unseen.)
  it.each([
    ['parent carries no subscription', { customer: 'cus_1', parent: { type: 'invoice_item_details', subscription_details: null } }],
    ['the legacy field is null', { customer: 'cus_1', subscription: null }],
    ['neither location is present', { customer: 'cus_1' }],
  ])('skips a one-time invoice without writing anything (%s)', async (_label, object) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const w = world();

    const result = await handleInvoicePaid(makeEvent(object), w.db);

    expect(result).toEqual({ ok: true });
    expect(w.supabase.requests).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('evt_1'));
  });

  it('returns { ok: false } when the org lookup fails', async () => {
    const event = makeEvent({ customer: 'cus_1', subscription: 'sub_1' });
    const w = world({ 'GET organizations': httpError(500, 'Connection timeout') });
    const result = await handleInvoicePaid(event, w.db);
    expect(result).toEqual({ ok: false, error: 'Failed to find org: HTTP 500: Connection timeout' });
  });

  it('returns { ok: false } when no org found for customer (retryable, will dead-letter)', async () => {
    const event = makeEvent({ customer: 'cus_orphan', subscription: 'sub_1' });
    const w = world({ 'GET organizations': okRows([]) });
    const result = await handleInvoicePaid(event, w.db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('No org found for Stripe customer cus_orphan');
    expect(stateWrites(w)).toEqual([]);
  });

  it('links an unlinked customer from the subscription metadata on the invoice', async () => {
    const orgId = '550e8400-e29b-41d4-a716-446655440000';
    const event = makeEvent({
      customer: 'cus_orphan',
      parent: { subscription_details: { subscription: 'sub_1', metadata: { org_id: orgId } } },
    });
    const w = world({ 'GET organizations': okRows([]) });

    const result = await handleInvoicePaid(event, w.db);

    expect(result).toEqual({ ok: true });
    const [link, billing] = w.supabase.findAll('PATCH', 'organizations');
    expect(link.url.searchParams.get('id')).toBe(`eq.${orgId}`);
    expect(link.url.searchParams.get('stripe_customer_id')).toBe('is.null');
    expect(link.body).toEqual({ stripe_customer_id: 'cus_orphan' });
    expect(billing.url.searchParams.get('id')).toBe(`eq.${orgId}`);
    expect(billing.body).toMatchObject({ billing_status: 'active', quota_version: expect.any(Number) });
  });

  it('returns { ok: false } when the billing update fails', async () => {
    const event = makeEvent({ customer: 'cus_1', subscription: 'sub_1' });
    const w = world({ 'PATCH organizations': httpError(500, 'DB connection error') });
    const result = await handleInvoicePaid(event, w.db);
    expect(result).toEqual({ ok: false, error: 'Failed to update org: HTTP 500: DB connection error' });
  });

  it('sets billing_status to active on success, leaving the plan alone', async () => {
    const event = makeEvent({ customer: 'cus_1', subscription: 'sub_1' });
    const w = world();
    const result = await handleInvoicePaid(event, w.db);
    expect(result.ok).toBe(true);
    expect(billingPatch(w)).toMatchObject({ org: `eq.${ORG_ID}`, billing_status: 'active', quota_version: expect.any(Number) });
    expect(billingWrite(w.supabase)).not.toHaveProperty('current_plan');
  });
});

describe('handleInvoicePaymentFailed', () => {
  it('returns { ok: false } when payload fails schema validation', async () => {
    const event = makeEvent({ customer: 123 });
    const { db } = world();
    const result = await handleInvoicePaymentFailed(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/Invalid invoice payload/);
  });

  it('returns { ok: false } when customer field is absent', async () => {
    const event = makeEvent({ subscription: 'sub_1' });
    const { db } = world();
    const result = await handleInvoicePaymentFailed(event, db);
    expect(result.ok).toBe(false);
  });

  it('returns { ok: false } when the org lookup fails', async () => {
    const event = makeEvent({ customer: 'cus_1', subscription: 'sub_1' });
    const w = world({ 'GET organizations': httpError(500, 'Connection timeout') });
    const result = await handleInvoicePaymentFailed(event, w.db);
    expect(result).toEqual({ ok: false, error: 'Failed to find org: HTTP 500: Connection timeout' });
  });

  it('returns { ok: false } when no org found for customer (retryable, will dead-letter)', async () => {
    const event = makeEvent({ customer: 'cus_orphan', subscription: 'sub_1' });
    const w = world({ 'GET organizations': okRows([]) });
    const result = await handleInvoicePaymentFailed(event, w.db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('No org found for Stripe customer cus_orphan');
    expect(stateWrites(w)).toEqual([]);
  });

  it('returns { ok: false } when the billing update fails', async () => {
    const event = makeEvent({ customer: 'cus_1', subscription: 'sub_1' });
    const w = world({ 'PATCH organizations': httpError(500, 'DB connection error') });
    const result = await handleInvoicePaymentFailed(event, w.db);
    expect(result).toEqual({ ok: false, error: 'Failed to update org: HTTP 500: DB connection error' });
  });

  it('sets billing_status to past_due on success', async () => {
    const event = makeEvent({ customer: 'cus_1', subscription: 'sub_1' });
    const w = world();
    const result = await handleInvoicePaymentFailed(event, w.db);
    expect(result.ok).toBe(true);
    expect(billingPatch(w)).toMatchObject({ org: `eq.${ORG_ID}`, billing_status: 'past_due', quota_version: expect.any(Number) });
  });

  // A failed one-off charge says nothing about the subscription, but without a reader this
  // handler set the customer's org past_due anyway.
  it.each([
    ['parent carries no subscription', { customer: 'cus_1', parent: { type: 'invoice_item_details', subscription_details: null } }],
    ['the legacy field is null', { customer: 'cus_1', subscription: null }],
  ])('leaves the org alone for a failed one-time invoice (%s)', async (_label, object) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const w = world();

    const result = await handleInvoicePaymentFailed({ ...makeEvent(object), type: 'invoice.payment_failed' }, w.db);

    expect(result).toEqual({ ok: true });
    expect(w.supabase.requests).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('evt_1'));
  });
});

// Sign-up review S3: with a reader bound an invoice event writes its subscription's current
// state, so a late invoice.paid cannot re-entitle an org whose subscription has lapsed.
describe('invoice events with a Stripe reader (S3)', () => {
  const subscriptionInvoice = (type: string) => ({
    ...makeEvent({ customer: 'cus_1', parent: { subscription_details: { subscription: 'sub_1' } } }),
    type,
  });
  /** The real reader over a Stripe that answers with the subscription in `status`. */
  const current = (status: string) => {
    const stripe = vi.fn(async () => Response.json({
      id: 'sub_1', customer: 'cus_1', status, items: { data: [{ price: { id: 'price_growth' } }] },
    }));
    return { stripe, read: createSubscriptionReader('sk_test_1', stripe as unknown as typeof fetch) };
  };

  it('a late invoice.paid writes the lapsed state Stripe holds, not active', async () => {
    const w = world();
    const { stripe, read } = current('unpaid');
    const result = await handleInvoicePaid(subscriptionInvoice('invoice.paid'), w.db, { price_growth: 'growth' }, read);
    expect(result.ok).toBe(true);
    expect(stripe).toHaveBeenCalledWith('https://api.stripe.com/v1/subscriptions/sub_1', expect.anything());
    expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'unpaid', current_plan: 'growth', quota_version: expect.any(Number) });
  });

  it('invoice.payment_failed writes the subscription\'s current state', async () => {
    const w = world();
    await handleInvoicePaymentFailed(subscriptionInvoice('invoice.payment_failed'), w.db, { price_growth: 'growth' }, current('past_due').read);
    expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'past_due', current_plan: 'growth' });
  });

  it('invoice.payment_action_required writes the subscription\'s current state (S6)', async () => {
    const w = world();
    await handleInvoicePaymentActionRequired(subscriptionInvoice('invoice.payment_action_required'), w.db, { price_growth: 'growth' }, current('incomplete').read);
    expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'incomplete', current_plan: 'growth' });
  });

  it('invoice.payment_action_required without a reader writes nothing: the payment may still succeed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const w = world();
    const result = await handleInvoicePaymentActionRequired(subscriptionInvoice('invoice.payment_action_required'), w.db);
    expect(result.ok).toBe(true);
    expect(w.supabase.requests).toEqual([]);
  });

  it('an invoice with no subscription changes no org', async () => {
    const w = world();
    const { stripe, read } = current('active');
    const result = await handleInvoicePaymentFailed(
      { ...makeEvent({ customer: 'cus_1', subscription: null }), type: 'invoice.payment_failed' },
      w.db,
      {},
      read,
    );
    expect(result.ok).toBe(true);
    expect(stripe).not.toHaveBeenCalled();
    expect(stateWrites(w)).toEqual([]);
  });
});
