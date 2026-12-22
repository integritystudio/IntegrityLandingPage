import { z } from 'zod';

// `current_period_*` live on the item, not the subscription: Stripe moved them there
// in API version 2025-03-31 (the endpoint runs 2025-09-30.clover), and the
// subscription-level fields now arrive `null`. Optional because a Checkout stub
// subscription has no items yet.
const SubscriptionItemSchema = z.object({
  price: z.object({ id: z.string() }),
  current_period_start: z.number().int().optional(),
  current_period_end: z.number().int().optional(),
}).passthrough();

export type SubscriptionItem = z.infer<typeof SubscriptionItemSchema>;

/** Both checkout paths copy the org id into session and subscription metadata. */
const OrgMetadataSchema = z.object({ org_id: z.string().optional() }).passthrough();

export const CheckoutSessionSchema = z.object({
  customer: z.string().optional(),
  subscription: z.string().optional(),
  client_reference_id: z.string().nullable().optional(),
  metadata: OrgMetadataSchema.optional(),
}).passthrough();

export const SubscriptionSchema = z.object({
  id: z.string(),
  customer: z.string(),
  status: z.string(),
  items: z.object({ data: z.array(SubscriptionItemSchema) }).optional(),
  metadata: OrgMetadataSchema.nullable().optional(),
  cancel_at_period_end: z.boolean().nullable().optional(),
  // Epoch seconds. A subscription can be set to end on a date without the flag above.
  cancel_at: z.number().int().nullable().optional(),
}).passthrough();

// Stripe API 2025-04-30 removed the top-level `invoice.subscription` field and moved
// the reference to `parent.subscription_details.subscription`. Events are delivered
// using the API version pinned on the endpoint, so both shapes can legitimately be in
// flight (a version bump, replayed events, older dead-letter retries) — accept either.
const InvoiceParentSchema = z.object({
  subscription_details: z
    .object({
      subscription: z.string().nullable().optional(),
      // The subscription's metadata as of the invoice.
      metadata: OrgMetadataSchema.nullable().optional(),
    })
    .passthrough()
    .nullable()
    .optional(),
}).passthrough();

export const InvoiceSchema = z.object({
  customer: z.string(),
  // Legacy location (API < 2025-04-30). Stripe sends null for non-subscription invoices
  // (one-time charges, setup intents). Accepting null prevents those events from being
  // dead-lettered.
  subscription: z.string().nullable().optional(),
  parent: InvoiceParentSchema.nullable().optional(),
}).passthrough();

export type CheckoutSession = z.infer<typeof CheckoutSessionSchema>;
export type Subscription = z.infer<typeof SubscriptionSchema>;
export type Invoice = z.infer<typeof InvoiceSchema>;

/**
 * Resolves an invoice's subscription id from either location, preferring the current
 * one. Returns null only for genuine non-subscription invoices, which callers treat as
 * a skip rather than a failure.
 */
export function getInvoiceSubscriptionId(invoice: Invoice): string | null {
  return invoice.parent?.subscription_details?.subscription ?? invoice.subscription ?? null;
}

/** The org id the invoice's subscription carries in its metadata, if any. */
export function getInvoiceOrgId(invoice: Invoice): string | null {
  return invoice.parent?.subscription_details?.metadata?.org_id ?? null;
}
