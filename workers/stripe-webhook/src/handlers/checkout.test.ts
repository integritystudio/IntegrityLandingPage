import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { handleCheckoutSessionCompleted } from './checkout';
import type { StripeEvent } from '../../../lib/types';
import { createSubscriptionReader } from '../stripe-api';
import { billingWrite, firstRow, httpError, okRows, stateWrites, updatedRows, world } from '../test-support';

// A real `createSupabaseAdmin` over a stubbed transport (see test-support.ts), so each assertion
// below reads the request the handler's database calls actually produce.
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeEvent(object: Record<string, unknown>): StripeEvent {
  return { id: 'evt_1', type: 'checkout.session.completed', created: 0, data: { object } };
}

describe('handleCheckoutSessionCompleted', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('returns { ok: false } when payload fails schema validation', async () => {
    // Provide an invalid payload — e.g. customer is a number (schema expects string)
    const event = makeEvent({ customer: 123 });
    const { db } = world();
    const result = await handleCheckoutSessionCompleted(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/Invalid checkout session payload/);
  });

  it('returns { ok: false } when customer is absent', async () => {
    const event = makeEvent({ subscription: 'sub_1' });
    const { db } = world();
    const result = await handleCheckoutSessionCompleted(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Missing customer or subscription');
  });

  it('returns { ok: false } when subscription is absent', async () => {
    const event = makeEvent({ customer: 'cus_1' });
    const { db } = world();
    const result = await handleCheckoutSessionCompleted(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Missing customer or subscription');
  });

  it('returns { ok: true } silently when org_id is absent from metadata and client_reference_id', async () => {
    const event = makeEvent({ customer: 'cus_1', subscription: 'sub_1' });
    const w = world();
    const result = await handleCheckoutSessionCompleted(event, w.db);
    expect(result.ok).toBe(true);
    expect(w.supabase.requests).toEqual([]);
    expect(consoleSpy).toHaveBeenCalled();
  });

  it('uses metadata.org_id when present, linking the customer and writing a stub subscription row', async () => {
    const event = makeEvent({
      customer: 'cus_1',
      subscription: 'sub_1',
      metadata: { org_id: 'org-meta' },
    });
    const w = world();
    const result = await handleCheckoutSessionCompleted(event, w.db);
    expect(result.ok).toBe(true);

    const link = w.supabase.findAll('PATCH', 'organizations').find((r) => r.url.searchParams.get('stripe_customer_id') === 'is.null')!;
    expect(link.url.searchParams.get('id')).toBe('eq.org-meta');
    expect(firstRow(link)).toEqual({ stripe_customer_id: 'cus_1' });
    expect(firstRow(w.supabase.find('POST', 'subscriptions'))).toMatchObject({
      organization_id: 'org-meta',
      stripe_subscription_id: 'sub_1',
      stripe_price_id: null,
      status: 'active',
    });
  });

  it('falls back to client_reference_id when metadata.org_id is absent', async () => {
    const event = makeEvent({
      customer: 'cus_1',
      subscription: 'sub_1',
      client_reference_id: 'org-ref',
    });
    const w = world();
    const result = await handleCheckoutSessionCompleted(event, w.db);
    expect(result.ok).toBe(true);
    const link = w.supabase.findAll('PATCH', 'organizations').find((r) => r.url.searchParams.get('stripe_customer_id') === 'is.null')!;
    expect(link.url.searchParams.get('id')).toBe('eq.org-ref');
    expect(firstRow(link)).toEqual({ stripe_customer_id: 'cus_1' });
  });

  it('returns { ok: false } when the link fails', async () => {
    const event = makeEvent({ customer: 'cus_1', subscription: 'sub_1', metadata: { org_id: 'org-1' } });
    const w = world({ 'PATCH organizations': httpError(500, 'Connection timeout') });
    const result = await handleCheckoutSessionCompleted(event, w.db);
    expect(result).toEqual({ ok: false, error: 'Failed to link Stripe customer: HTTP 500: Connection timeout' });
    expect(w.supabase.find('POST', 'subscriptions')).toBeUndefined();
  });

  it('returns { ok: false } when the subscription upsert fails', async () => {
    const event = makeEvent({ customer: 'cus_1', subscription: 'sub_1', metadata: { org_id: 'org-1' } });
    const w = world({ 'POST subscriptions': httpError(409, 'Duplicate key violation') });
    const result = await handleCheckoutSessionCompleted(event, w.db);
    expect(result).toEqual({ ok: false, error: 'Failed to upsert subscription: HTTP 409: Duplicate key violation' });
  });

  // S2: api-gateway links the customer before Checkout opens, so the usual case is an org
  // already linked to this very customer.
  it('accepts an org already linked to the session\'s own customer', async () => {
    const event = makeEvent({ customer: 'cus_1', subscription: 'sub_1', metadata: { org_id: 'org-1' } });
    // The guarded link matches no row (the org already has a customer) and the customer's owner is this org.
    const w = world({ 'PATCH organizations': updatedRows([]), 'GET organizations': okRows([{ id: 'org-1' }]) });
    const result = await handleCheckoutSessionCompleted(event, w.db);
    expect(result.ok).toBe(true);
    expect(firstRow(w.supabase.find('POST', 'subscriptions'))).toMatchObject({ organization_id: 'org-1', stripe_subscription_id: 'sub_1', stripe_price_id: null, status: 'active' });
  });

  // S2: a second paid checkout must not repoint the org and orphan its first subscription.
  it('refuses, and logs CRITICAL, a checkout for an org linked to another customer', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const event = makeEvent({ customer: 'cus_2', subscription: 'sub_2', metadata: { org_id: 'org-1' } });
    // The guarded link matches no row, and no org holds cus_2.
    const w = world({ 'PATCH organizations': updatedRows([]), 'GET organizations': okRows([]) });
    const result = await handleCheckoutSessionCompleted(event, w.db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Cancel and refund it in Stripe');
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('CRITICAL: duplicate checkout'));
    expect(stateWrites(w)).toEqual(['PATCH organizations']); // the refused link attempt, nothing after it
    expect(billingWrite(w.supabase)).toBeUndefined();
  });

  // S3: with a reader bound, the subscription Stripe holds now is written, not a stub.
  it('writes the subscription read from Stripe when a reader is bound', async () => {
    const event = makeEvent({ customer: 'cus_1', subscription: 'sub_1', metadata: { org_id: 'org-1' } });
    const w = world({ 'GET organizations': okRows([{ id: 'org-1' }]) });
    const stripe = vi.fn(async () => Response.json({
      id: 'sub_1', customer: 'cus_1', status: 'active', metadata: { org_id: 'org-1' },
      items: { data: [{ price: { id: 'price_growth' } }] },
    }));
    const read = createSubscriptionReader('sk_test_1', stripe as unknown as typeof fetch);

    const result = await handleCheckoutSessionCompleted(event, w.db, { price_growth: 'growth' }, read);

    expect(result.ok).toBe(true);
    expect(stripe).toHaveBeenCalledWith('https://api.stripe.com/v1/subscriptions/sub_1', expect.anything());
    expect(firstRow(w.supabase.find('POST', 'subscriptions'))).toMatchObject({ organization_id: 'org-1', stripe_subscription_id: 'sub_1', stripe_price_id: 'price_growth', status: 'active' });
    expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'active', current_plan: 'growth', quota_version: expect.any(Number) });
  });

  it('returns { ok: true } on fully successful path', async () => {
    const event = makeEvent({ customer: 'cus_1', subscription: 'sub_1', metadata: { org_id: 'org-1' } });
    const w = world();
    const result = await handleCheckoutSessionCompleted(event, w.db);
    expect(result.ok).toBe(true);
    expect(w.supabase.unexpected).toEqual([]);
  });
});
