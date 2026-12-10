import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleCheckoutSessionCompleted } from './checkout';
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
    const db = makeDb();
    const result = await handleCheckoutSessionCompleted(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/Invalid checkout session payload/);
  });

  it('returns { ok: false } when customer is absent', async () => {
    const event = makeEvent({ subscription: 'sub_1' });
    const db = makeDb();
    const result = await handleCheckoutSessionCompleted(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Missing customer or subscription');
  });

  it('returns { ok: false } when subscription is absent', async () => {
    const event = makeEvent({ customer: 'cus_1' });
    const db = makeDb();
    const result = await handleCheckoutSessionCompleted(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Missing customer or subscription');
  });

  it('returns { ok: true } silently when org_id is absent from metadata and client_reference_id', async () => {
    const event = makeEvent({ customer: 'cus_1', subscription: 'sub_1' });
    const db = makeDb();
    const result = await handleCheckoutSessionCompleted(event, db);
    expect(result.ok).toBe(true);
    expect(db.linkStripeCustomerIfUnlinked).not.toHaveBeenCalled();
    expect(consoleSpy).toHaveBeenCalled();
  });

  it('uses metadata.org_id when present', async () => {
    const event = makeEvent({
      customer: 'cus_1',
      subscription: 'sub_1',
      metadata: { org_id: 'org-meta' },
    });
    const db = makeDb();
    const result = await handleCheckoutSessionCompleted(event, db);
    expect(result.ok).toBe(true);
    expect(db.linkStripeCustomerIfUnlinked).toHaveBeenCalledWith('org-meta', 'cus_1');
    expect(db.upsertSubscription).toHaveBeenCalledWith('org-meta', 'sub_1', null, 'active');
  });

  it('falls back to client_reference_id when metadata.org_id is absent', async () => {
    const event = makeEvent({
      customer: 'cus_1',
      subscription: 'sub_1',
      client_reference_id: 'org-ref',
    });
    const db = makeDb();
    const result = await handleCheckoutSessionCompleted(event, db);
    expect(result.ok).toBe(true);
    expect(db.linkStripeCustomerIfUnlinked).toHaveBeenCalledWith('org-ref', 'cus_1');
  });

  it('returns { ok: false } when the link fails', async () => {
    const event = makeEvent({ customer: 'cus_1', subscription: 'sub_1', metadata: { org_id: 'org-1' } });
    const db = makeDb({ linkStripeCustomerIfUnlinked: vi.fn().mockResolvedValue({ ok: false, error: 'HTTP 500: Connection timeout' }) });
    const result = await handleCheckoutSessionCompleted(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Failed to link Stripe customer');
  });

  it('returns { ok: false } when upsertSubscription fails', async () => {
    const event = makeEvent({ customer: 'cus_1', subscription: 'sub_1', metadata: { org_id: 'org-1' } });
    const db = makeDb({ upsertSubscription: vi.fn().mockResolvedValue({ ok: false, error: 'HTTP 409: Duplicate key violation' }) });
    const result = await handleCheckoutSessionCompleted(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Failed to upsert subscription');
  });

  // S2: api-gateway links the customer before Checkout opens, so the usual case is an org
  // already linked to this very customer.
  it('accepts an org already linked to the session\'s own customer', async () => {
    const event = makeEvent({ customer: 'cus_1', subscription: 'sub_1', metadata: { org_id: 'org-1' } });
    const db = makeDb({
      linkStripeCustomerIfUnlinked: vi.fn().mockResolvedValue({ ok: true, linked: false }),
      findOrgByStripeCustomerId: vi.fn().mockResolvedValue({ ok: true, orgId: 'org-1' }),
    });
    const result = await handleCheckoutSessionCompleted(event, db);
    expect(result.ok).toBe(true);
    expect(db.upsertSubscription).toHaveBeenCalledWith('org-1', 'sub_1', null, 'active');
  });

  // S2: a second paid checkout must not repoint the org and orphan its first subscription.
  it('refuses, and logs CRITICAL, a checkout for an org linked to another customer', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const event = makeEvent({ customer: 'cus_2', subscription: 'sub_2', metadata: { org_id: 'org-1' } });
    const db = makeDb({
      linkStripeCustomerIfUnlinked: vi.fn().mockResolvedValue({ ok: true, linked: false }),
      findOrgByStripeCustomerId: vi.fn().mockResolvedValue({ ok: true, orgId: null }),
    });
    const result = await handleCheckoutSessionCompleted(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Cancel and refund it in Stripe');
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('CRITICAL: duplicate checkout'));
    expect(db.upsertSubscription).not.toHaveBeenCalled();
    expect(db.updateOrgBillingStatus).not.toHaveBeenCalled();
  });

  // S3: with a reader bound, the subscription Stripe holds now is written, not a stub.
  it('writes the subscription read from Stripe when a reader is bound', async () => {
    const event = makeEvent({ customer: 'cus_1', subscription: 'sub_1', metadata: { org_id: 'org-1' } });
    const db = makeDb();
    const read = vi.fn().mockResolvedValue({
      ok: true,
      subscription: {
        id: 'sub_1', customer: 'cus_1', status: 'active', metadata: { org_id: 'org-1' },
        items: { data: [{ price: { id: 'price_growth' } }] },
      },
    });
    const result = await handleCheckoutSessionCompleted(event, db, { price_growth: 'growth' }, read);
    expect(result.ok).toBe(true);
    expect(read).toHaveBeenCalledWith('sub_1');
    expect(db.upsertSubscription).toHaveBeenCalledWith('org-1', 'sub_1', 'price_growth', 'active', undefined);
    expect(db.updateOrgBillingStatus).toHaveBeenCalledWith('org-1', 'active', 'growth', true);
  });

  it('returns { ok: true } on fully successful path', async () => {
    const event = makeEvent({ customer: 'cus_1', subscription: 'sub_1', metadata: { org_id: 'org-1' } });
    const db = makeDb();
    const result = await handleCheckoutSessionCompleted(event, db);
    expect(result.ok).toBe(true);
  });
});
