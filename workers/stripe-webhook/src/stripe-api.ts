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
