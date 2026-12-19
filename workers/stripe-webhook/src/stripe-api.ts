import { z } from 'zod';
import { orgCustomerIdempotencyKey } from '../../lib/billing';
import { SubscriptionSchema, type Subscription } from './stripe-schemas';

/**
 * The API version the webhook endpoint is pinned to. Reads send it as `Stripe-Version`, so
 * a subscription fetched here has the shape the event payloads have (billing period on the
 * item, not the subscription; see stripe-schemas.ts).
 */
export const STRIPE_API_VERSION = '2025-09-30.clover';

const STRIPE_API_BASE = 'https://api.stripe.com/v1';

export type SubscriptionRead =
  | { ok: true; subscription: Subscription }
  | { ok: false; error: string };

/** Reads a subscription's current state from Stripe. */
export type SubscriptionReader = (subscriptionId: string) => Promise<SubscriptionRead>;

/**
 * A reader over Stripe's REST API, authenticated with the account's secret key.
 *
 * Why read at all (sign-up review S3): webhook events arrive out of order and a
 * dead-lettered one is replayed later, so writing an event's own payload can put a stale
 * state back — a replayed `subscription.updated(active)` after `subscription.deleted`
 * re-granted a paid plan. Every subscription and invoice event therefore writes the
 * subscription as Stripe holds it now, which a late or replayed event cannot regress.
 *
 * A failure is returned, not thrown: the caller fails the event, which dead-letters it and
 * reads again on retry.
 */
export function createSubscriptionReader(
  secretKey: string,
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
): SubscriptionReader {
  return async (subscriptionId) => {
    let response: Response;
    try {
      response = await fetchImpl(`${STRIPE_API_BASE}/subscriptions/${encodeURIComponent(subscriptionId)}`, {
        headers: { authorization: `Bearer ${secretKey}`, 'stripe-version': STRIPE_API_VERSION },
      });
    } catch (e) {
      return { ok: false, error: `Stripe read of ${subscriptionId} failed: ${e instanceof Error ? e.message : String(e)}` };
    }
    if (!response.ok) {
      return { ok: false, error: `Stripe read of ${subscriptionId} failed: HTTP ${response.status}` };
    }
    const parsed = SubscriptionSchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) {
      return { ok: false, error: `Stripe read of ${subscriptionId} returned an invalid subscription: ${parsed.error.issues.map((i) => i.message).join('; ')}` };
    }
    return { ok: true, subscription: parsed.data };
  };
}

/** The most pages of 100 a listing follows before it gives up rather than run unbounded. */
export const MAX_SUBSCRIPTION_LIST_PAGES = 100;
const SUBSCRIPTION_PAGE_SIZE = 100;

export type SubscriptionListing =
  | { ok: true; subscriptions: Subscription[] }
  | { ok: false; error: string };

/** Lists every subscription Stripe has not canceled. */
export type SubscriptionLister = () => Promise<SubscriptionListing>;

/**
 * A lister over Stripe's REST API. Stripe's list leaves canceled subscriptions out by
 * default, so this returns every other status, `incomplete_expired` included; the caller
 * decides what counts as live. Needs read access to Subscriptions, as the reader does.
 */
export function createSubscriptionLister(
  secretKey: string,
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
): SubscriptionLister {
  return async () => {
    const subscriptions: Subscription[] = [];
    let startingAfter: string | undefined;
    for (let page = 0; page < MAX_SUBSCRIPTION_LIST_PAGES; page++) {
      const url = new URL(`${STRIPE_API_BASE}/subscriptions`);
      url.searchParams.set('limit', String(SUBSCRIPTION_PAGE_SIZE));
      if (startingAfter) url.searchParams.set('starting_after', startingAfter);
      let response: Response;
      try {
        response = await fetchImpl(url.toString(), {
          headers: { authorization: `Bearer ${secretKey}`, 'stripe-version': STRIPE_API_VERSION },
        });
      } catch (e) {
        return { ok: false, error: `Stripe subscription list failed: ${e instanceof Error ? e.message : String(e)}` };
      }
      if (!response.ok) {
        return { ok: false, error: `Stripe subscription list failed: HTTP ${response.status}` };
      }
      const body = (await response.json().catch(() => null)) as { data?: unknown; has_more?: unknown } | null;
      if (!body || !Array.isArray(body.data)) {
        return { ok: false, error: 'Stripe subscription list returned no data array' };
      }
      for (const item of body.data) {
        const parsed = SubscriptionSchema.safeParse(item);
        if (!parsed.success) {
          return { ok: false, error: `Stripe subscription list returned an invalid subscription: ${parsed.error.issues.map((i) => i.message).join('; ')}` };
        }
        subscriptions.push(parsed.data);
      }
      if (body.has_more !== true || subscriptions.length === 0) return { ok: true, subscriptions };
      startingAfter = subscriptions[subscriptions.length - 1].id;
    }
    return { ok: false, error: `Stripe subscription list exceeded ${MAX_SUBSCRIPTION_LIST_PAGES} pages` };
  };
}

const CustomerSchema = z.object({ id: z.string().min(1) }).passthrough();

/** Stripe's error body, as far as a log line needs it: identifiers and its own message. */
const StripeErrorSchema = z.object({
  error: z.object({ type: z.string().optional(), code: z.string().optional(), message: z.string().optional() }),
});

const ERROR_MESSAGE_MAX_CHARS = 200;

/** `metadata.source` on a subscription this Worker created, to tell it from a Checkout one. */
export const STARTER_SUBSCRIPTION_SOURCE = 'stripe-webhook:starter-customers';

export type CustomerCreation = { ok: true; customerId: string } | { ok: false; error: string };

/** The two writes that put an org that started on the starter plan into Stripe. */
export interface StarterBillingWriter {
  /** The org's customer, the same one api-gateway's checkout would create. */
  createCustomer(orgId: string): Promise<CustomerCreation>;
  /** A subscription to `priceId` for that customer, naming the org in its metadata. */
  createSubscription(orgId: string, customerId: string, priceId: string): Promise<SubscriptionRead>;
}

/** `HTTP 403 (invalid_request_error: …)`: Stripe says which permission a restricted key lacks. */
async function describeFailure(response: Response): Promise<string> {
  const parsed = StripeErrorSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) return `HTTP ${response.status}`;
  const { type, code, message } = parsed.data.error;
  const detail = [code ?? type, message?.slice(0, ERROR_MESSAGE_MAX_CHARS)].filter(Boolean).join(': ');
  return detail ? `HTTP ${response.status} (${detail})` : `HTTP ${response.status}`;
}

/**
 * A writer over Stripe's REST API. The secret key needs write access to Customers and
 * Subscriptions, which the readers above do not.
 *
 * Both writes carry an idempotency key per org, so a run that repeats one within Stripe's
 * 24 hours (an overlapping cron tick, or a link that failed after the write) gets the first
 * answer back instead of a second object. Stripe replays a stored 5xx under the same key
 * for those 24 hours too; such an org is retried, and alerted, until the key expires.
 *
 * A failure is returned, not thrown, as the readers do.
 */
export function createStarterBillingWriter(
  secretKey: string,
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
): StarterBillingWriter {
  async function post(
    path: string,
    params: Record<string, string>,
    idempotencyKey: string,
    what: string,
  ): Promise<{ ok: true; body: unknown } | { ok: false; error: string }> {
    let response: Response;
    try {
      response = await fetchImpl(`${STRIPE_API_BASE}/${path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${secretKey}`,
          'stripe-version': STRIPE_API_VERSION,
          'content-type': 'application/x-www-form-urlencoded',
          'idempotency-key': idempotencyKey,
        },
        body: new URLSearchParams(params).toString(),
      });
    } catch (e) {
      return { ok: false, error: `${what} failed: ${e instanceof Error ? e.message : String(e)}` };
    }
    if (!response.ok) return { ok: false, error: `${what} failed: ${await describeFailure(response)}` };
    return { ok: true, body: await response.json().catch(() => null) };
  }

  return {
    async createCustomer(orgId) {
      const what = `Stripe customer creation for org ${orgId}`;
      // The body api-gateway's `ensureStripeCustomer` sends: see orgCustomerIdempotencyKey.
      const created = await post('customers', { 'metadata[org_id]': orgId }, orgCustomerIdempotencyKey(orgId), what);
      if (!created.ok) return created;
      const parsed = CustomerSchema.safeParse(created.body);
      if (!parsed.success) return { ok: false, error: `${what} returned no customer id` };
      return { ok: true, customerId: parsed.data.id };
    },

    async createSubscription(orgId, customerId, priceId) {
      const what = `Stripe subscription creation for org ${orgId}`;
      const created = await post(
        'subscriptions',
        {
          customer: customerId,
          'items[0][price]': priceId,
          'metadata[org_id]': orgId,
          'metadata[source]': STARTER_SUBSCRIPTION_SOURCE,
          // The customer has no payment method. A free price needs none and is active at
          // once; a price that charges is refused here (402) instead of leaving every new
          // org with an `incomplete` subscription.
          payment_behavior: 'error_if_incomplete',
        },
        `org-starter-subscription:${orgId}`,
        what,
      );
      if (!created.ok) return created;
      const parsed = SubscriptionSchema.safeParse(created.body);
      if (!parsed.success) {
        return { ok: false, error: `${what} returned an invalid subscription: ${parsed.error.issues.map((i) => i.message).join('; ')}` };
      }
      return { ok: true, subscription: parsed.data };
    },
  };
}
