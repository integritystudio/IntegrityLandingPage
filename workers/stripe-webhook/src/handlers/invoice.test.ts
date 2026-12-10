import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleInvoicePaid, handleInvoicePaymentActionRequired, handleInvoicePaymentFailed } from './invoice';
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
  return { id: 'evt_1', type: 'invoice.paid', created: 0, data: { object } };
}

describe('handleInvoicePaid', () => {
  it('returns { ok: false } when payload fails schema validation', async () => {
    // customer must be a string; pass a number to fail the schema
    const event = makeEvent({ customer: 123, subscription: 'sub_1' });
    const db = makeDb();
    const result = await handleInvoicePaid(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/Invalid invoice payload/);
  });

  it('returns { ok: false } when subscription field is absent', async () => {
    const event = makeEvent({ customer: 'cus_1' });
    const db = makeDb();
    const result = await handleInvoicePaid(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Invoice missing subscription');
  });

  it('returns { ok: false } when customer field is absent', async () => {
    const event = makeEvent({ subscription: 'sub_1' });
    const db = makeDb();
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
    const db = makeDb();
    const result = await handleInvoicePaid(event, db);
    expect(result.ok).toBe(true);
    expect(db.updateOrgBillingStatus).toHaveBeenCalledWith('org-1', 'active', undefined, true);
  });

  it('prefers parent.subscription_details over the legacy field when both are present', async () => {
    const event = makeEvent({
      customer: 'cus_1',
      subscription: 'sub_legacy',
      parent: { subscription_details: { subscription: 'sub_new' } },
    });
    const db = makeDb();
    const result = await handleInvoicePaid(event, db);
    expect(result.ok).toBe(true);
  });

  it('returns { ok: false } when parent carries no subscription (one-time invoice)', async () => {
    const event = makeEvent({
      customer: 'cus_1',
      parent: { type: 'invoice_item_details', subscription_details: null },
    });
    const db = makeDb();
    const result = await handleInvoicePaid(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Invoice missing subscription');
    expect(db.updateOrgBillingStatus).not.toHaveBeenCalled();
  });

  it('returns { ok: false } when findOrgByStripeCustomerId fails', async () => {
    const event = makeEvent({ customer: 'cus_1', subscription: 'sub_1' });
    const db = makeDb({ findOrgByStripeCustomerId: vi.fn().mockResolvedValue({ ok: false, error: 'HTTP 500: Connection timeout' }) });
    const result = await handleInvoicePaid(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Failed to find org');
  });

  it('returns { ok: false } when no org found for customer (retryable, will dead-letter)', async () => {
    const event = makeEvent({ customer: 'cus_orphan', subscription: 'sub_1' });
    const db = makeDb({ findOrgByStripeCustomerId: vi.fn().mockResolvedValue({ ok: true, orgId: null }) });
    const result = await handleInvoicePaid(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('No org found for Stripe customer cus_orphan');
    expect(db.updateOrgBillingStatus).not.toHaveBeenCalled();
  });

  it('links an unlinked customer from the subscription metadata on the invoice', async () => {
    const orgId = '550e8400-e29b-41d4-a716-446655440000';
    const event = makeEvent({
      customer: 'cus_orphan',
      parent: { subscription_details: { subscription: 'sub_1', metadata: { org_id: orgId } } },
    });
    const db = makeDb({ findOrgByStripeCustomerId: vi.fn().mockResolvedValue({ ok: true, orgId: null }) });

    const result = await handleInvoicePaid(event, db);

    expect(result).toEqual({ ok: true });
    expect(db.linkStripeCustomerIfUnlinked).toHaveBeenCalledWith(orgId, 'cus_orphan');
    expect(db.updateOrgBillingStatus).toHaveBeenCalledWith(orgId, 'active', undefined, true);
  });

  it('returns { ok: false } when updateOrgBillingStatus fails', async () => {
    const event = makeEvent({ customer: 'cus_1', subscription: 'sub_1' });
    const db = makeDb({ updateOrgBillingStatus: vi.fn().mockResolvedValue({ ok: false, error: 'HTTP 500: DB connection error' }) });
    const result = await handleInvoicePaid(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Failed to update org');
  });

  it('sets billing_status to active on success', async () => {
    const event = makeEvent({ customer: 'cus_1', subscription: 'sub_1' });
    const db = makeDb();
    const result = await handleInvoicePaid(event, db);
    expect(result.ok).toBe(true);
    expect(db.updateOrgBillingStatus).toHaveBeenCalledWith('org-1', 'active', undefined, true);
  });
});

describe('handleInvoicePaymentFailed', () => {
  it('returns { ok: false } when payload fails schema validation', async () => {
    const event = makeEvent({ customer: 123 });
    const db = makeDb();
    const result = await handleInvoicePaymentFailed(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/Invalid invoice payload/);
  });

  it('returns { ok: false } when customer field is absent', async () => {
    const event = makeEvent({ subscription: 'sub_1' });
    const db = makeDb();
    const result = await handleInvoicePaymentFailed(event, db);
    expect(result.ok).toBe(false);
  });

  it('returns { ok: false } when findOrgByStripeCustomerId fails', async () => {
    const event = makeEvent({ customer: 'cus_1' });
    const db = makeDb({ findOrgByStripeCustomerId: vi.fn().mockResolvedValue({ ok: false, error: 'HTTP 500: Connection timeout' }) });
    const result = await handleInvoicePaymentFailed(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Failed to find org');
  });

  it('returns { ok: false } when no org found for customer (retryable, will dead-letter)', async () => {
    const event = makeEvent({ customer: 'cus_orphan' });
    const db = makeDb({ findOrgByStripeCustomerId: vi.fn().mockResolvedValue({ ok: true, orgId: null }) });
    const result = await handleInvoicePaymentFailed(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('No org found for Stripe customer cus_orphan');
    expect(db.updateOrgBillingStatus).not.toHaveBeenCalled();
  });

  it('returns { ok: false } when updateOrgBillingStatus fails', async () => {
    const event = makeEvent({ customer: 'cus_1' });
    const db = makeDb({ updateOrgBillingStatus: vi.fn().mockResolvedValue({ ok: false, error: 'HTTP 500: DB connection error' }) });
    const result = await handleInvoicePaymentFailed(event, db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Failed to update org');
  });

  it('sets billing_status to past_due on success', async () => {
    const event = makeEvent({ customer: 'cus_1' });
    const db = makeDb();
    const result = await handleInvoicePaymentFailed(event, db);
    expect(result.ok).toBe(true);
    expect(db.updateOrgBillingStatus).toHaveBeenCalledWith('org-1', 'past_due', undefined, true);
  });
});

// Sign-up review S3: with a reader bound an invoice event writes its subscription's current
// state, so a late invoice.paid cannot re-entitle an org whose subscription has lapsed.
describe('invoice events with a Stripe reader (S3)', () => {
  const subscriptionInvoice = (type: string) => ({
    ...makeEvent({ customer: 'cus_1', parent: { subscription_details: { subscription: 'sub_1' } } }),
    type,
  });
  const current = (status: string) => vi.fn().mockResolvedValue({
    ok: true,
    subscription: { id: 'sub_1', customer: 'cus_1', status, items: { data: [{ price: { id: 'price_growth' } }] } },
  });

  it('a late invoice.paid writes the lapsed state Stripe holds, not active', async () => {
    const db = makeDb();
    const read = current('unpaid');
    const result = await handleInvoicePaid(subscriptionInvoice('invoice.paid'), db, { price_growth: 'growth' }, read);
    expect(result.ok).toBe(true);
    expect(read).toHaveBeenCalledWith('sub_1');
    expect(db.updateOrgBillingStatus).toHaveBeenCalledWith('org-1', 'unpaid', 'growth', true);
  });

  it('invoice.payment_failed writes the subscription\'s current state', async () => {
    const db = makeDb();
    await handleInvoicePaymentFailed(subscriptionInvoice('invoice.payment_failed'), db, { price_growth: 'growth' }, current('past_due'));
    expect(db.updateOrgBillingStatus).toHaveBeenCalledWith('org-1', 'past_due', 'growth', true);
  });

  it('invoice.payment_action_required writes the subscription\'s current state (S6)', async () => {
    const db = makeDb();
    await handleInvoicePaymentActionRequired(subscriptionInvoice('invoice.payment_action_required'), db, { price_growth: 'growth' }, current('incomplete'));
    expect(db.updateOrgBillingStatus).toHaveBeenCalledWith('org-1', 'incomplete', 'growth', true);
  });

  it('invoice.payment_action_required without a reader writes nothing: the payment may still succeed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = makeDb();
    const result = await handleInvoicePaymentActionRequired(subscriptionInvoice('invoice.payment_action_required'), db);
    expect(result.ok).toBe(true);
    expect(db.updateOrgBillingStatus).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('an invoice with no subscription changes no org', async () => {
    const db = makeDb();
    const read = current('active');
    const result = await handleInvoicePaymentFailed(
      { ...makeEvent({ customer: 'cus_1', subscription: null }), type: 'invoice.payment_failed' },
      db,
      {},
      read,
    );
    expect(result.ok).toBe(true);
    expect(read).not.toHaveBeenCalled();
    expect(db.updateOrgBillingStatus).not.toHaveBeenCalled();
  });
});
