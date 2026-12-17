import { describe, it, expect } from 'vitest';
import { CheckoutSessionSchema, InvoiceSchema, SubscriptionSchema, getInvoiceOrgId, getInvoiceSubscriptionId } from './stripe-schemas';

describe('CheckoutSessionSchema', () => {
  it('accepts valid checkout session with all fields', () => {
    const result = CheckoutSessionSchema.safeParse({
      customer: 'cus_123',
      subscription: 'sub_456',
      client_reference_id: 'org_789',
      metadata: { org_id: 'org_789' },
    });
    expect(result.success).toBe(true);
  });

  it('accepts minimal checkout session (all optional fields absent)', () => {
    const result = CheckoutSessionSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it('accepts guest checkout session with no customer', () => {
    const result = CheckoutSessionSchema.safeParse({ subscription: 'sub_456' });
    expect(result.success).toBe(true);
  });

  it('accepts null client_reference_id', () => {
    const result = CheckoutSessionSchema.safeParse({ client_reference_id: null });
    expect(result.success).toBe(true);
  });

  it('passes through unknown fields', () => {
    const result = CheckoutSessionSchema.safeParse({ unknown_field: 'value', customer: 'cus_123' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect((result.data as Record<string, unknown>).unknown_field).toBe('value');
    }
  });
});

describe('SubscriptionSchema', () => {
  it('accepts valid subscription with all fields', () => {
    const result = SubscriptionSchema.safeParse({
      id: 'sub_123',
      customer: 'cus_456',
      status: 'active',
      items: { data: [{ price: { id: 'price_789' } }] },
    });
    expect(result.success).toBe(true);
  });

  it('accepts subscription without items (optional)', () => {
    const result = SubscriptionSchema.safeParse({
      id: 'sub_123',
      customer: 'cus_456',
      status: 'active',
    });
    expect(result.success).toBe(true);
  });

  it('rejects subscription missing required customer', () => {
    const result = SubscriptionSchema.safeParse({ id: 'sub_123', status: 'active' });
    expect(result.success).toBe(false);
  });

  it('rejects subscription missing required id', () => {
    const result = SubscriptionSchema.safeParse({ customer: 'cus_123', status: 'active' });
    expect(result.success).toBe(false);
  });

  it('rejects subscription missing required status', () => {
    const result = SubscriptionSchema.safeParse({ id: 'sub_123', customer: 'cus_123' });
    expect(result.success).toBe(false);
  });

  it('accepts items with empty data array', () => {
    const result = SubscriptionSchema.safeParse({
      id: 'sub_123',
      customer: 'cus_456',
      status: 'active',
      items: { data: [] },
    });
    expect(result.success).toBe(true);
  });

  it('passes through unknown fields', () => {
    const result = SubscriptionSchema.safeParse({
      id: 'sub_123',
      customer: 'cus_456',
      status: 'active',
      unknown_field: 'value',
    });
    expect(result.success).toBe(true);
  });
});

describe('InvoiceSchema', () => {
  it('accepts valid invoice with all fields', () => {
    const result = InvoiceSchema.safeParse({
      customer: 'cus_123',
      subscription: 'sub_456',
    });
    expect(result.success).toBe(true);
  });

  it('accepts invoice without subscription (optional)', () => {
    const result = InvoiceSchema.safeParse({ customer: 'cus_123' });
    expect(result.success).toBe(true);
  });

  it('rejects invoice missing required customer', () => {
    const result = InvoiceSchema.safeParse({ subscription: 'sub_456' });
    expect(result.success).toBe(false);
  });

  it('rejects empty object (customer is required)', () => {
    const result = InvoiceSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  it('accepts invoice with null subscription (non-subscription Stripe invoice)', () => {
    // Stripe sends subscription: null for one-time charges and setup intents.
    // Previously this was rejected, dead-lettering all non-subscription invoice events.
    const result = InvoiceSchema.safeParse({ customer: 'cus_123', subscription: null });
    expect(result.success).toBe(true);
  });

  it('passes through unknown fields', () => {
    const result = InvoiceSchema.safeParse({ customer: 'cus_123', amount_due: 2000 });
    expect(result.success).toBe(true);
  });
});

// Both helpers take the parsed invoice, so each case goes through the schema first: a fixture
// the schema would reject cannot reach them in production.
const invoice = (fields: Record<string, unknown>) => InvoiceSchema.parse({ customer: 'cus_1', ...fields });

describe('getInvoiceSubscriptionId', () => {
  it('reads the current location, parent.subscription_details.subscription (API 2025-04-30+)', () => {
    expect(getInvoiceSubscriptionId(invoice({ parent: { subscription_details: { subscription: 'sub_new' } } }))).toBe('sub_new');
  });

  it('falls back to the legacy top-level field (API < 2025-04-30, replays, older dead letters)', () => {
    expect(getInvoiceSubscriptionId(invoice({ subscription: 'sub_legacy' }))).toBe('sub_legacy');
  });

  it('prefers the current location when both are present', () => {
    const both = invoice({ subscription: 'sub_legacy', parent: { subscription_details: { subscription: 'sub_new' } } });
    expect(getInvoiceSubscriptionId(both)).toBe('sub_new');
  });

  // `??` treats null as absent, so a null in the current location must not hide the legacy id.
  it('falls back to the legacy field when the current location is null', () => {
    const nullCurrent = invoice({ subscription: 'sub_legacy', parent: { subscription_details: { subscription: null } } });
    expect(getInvoiceSubscriptionId(nullCurrent)).toBe('sub_legacy');
  });

  // These are the one-time charges and setup intents that callers skip rather than fail.
  it.each([
    ['neither location is present', {}],
    ['the legacy field is null', { subscription: null }],
    ['parent is null', { parent: null }],
    ['parent has no subscription_details', { parent: {} }],
    ['subscription_details is null', { parent: { type: 'invoice_item_details', subscription_details: null } }],
    ['subscription_details has no subscription', { parent: { subscription_details: {} } }],
    ['both locations are null', { subscription: null, parent: { subscription_details: { subscription: null } } }],
  ])('is null when %s', (_label, fields) => {
    expect(getInvoiceSubscriptionId(invoice(fields))).toBeNull();
  });
});

describe('getInvoiceOrgId', () => {
  it('reads metadata.org_id from parent.subscription_details', () => {
    const withOrg = invoice({ parent: { subscription_details: { subscription: 'sub_1', metadata: { org_id: 'org_1' } } } });
    expect(getInvoiceOrgId(withOrg)).toBe('org_1');
  });

  it.each([
    ['parent is absent', {}],
    ['parent is null', { parent: null }],
    ['subscription_details is null', { parent: { subscription_details: null } }],
    ['subscription_details has no metadata', { parent: { subscription_details: { subscription: 'sub_1' } } }],
    ['the metadata is null', { parent: { subscription_details: { subscription: 'sub_1', metadata: null } } }],
    ['the metadata has no org_id', { parent: { subscription_details: { subscription: 'sub_1', metadata: {} } } }],
  ])('is null when %s', (_label, fields) => {
    expect(getInvoiceOrgId(invoice(fields))).toBeNull();
  });

  // The invoice's own metadata is not the subscription's: only the latter names the org, so a
  // top-level `metadata.org_id` (the schema passes unknown fields through) must not be read.
  it('ignores an org_id on the invoice\'s own metadata', () => {
    expect(getInvoiceOrgId(invoice({ metadata: { org_id: 'org_from_invoice' } }))).toBeNull();
  });
});
