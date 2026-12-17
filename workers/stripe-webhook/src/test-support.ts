import { vi } from 'vitest';
import { createSupabaseAdmin, type SupabaseAdmin } from './supabase';
import {
  TEST_SUPABASE_URL,
  createSupabaseFetchStub,
  createdRows,
  httpError,
  okRows,
  updatedRows,
  type RecordedRequest,
  type RouteResponder,
  type SupabaseFetchStub,
} from '../../lib/test-helpers/supabase-fetch-stub';

export { httpError, okRows, createdRows, updatedRows };

// ─── The world the Worker talks to ───────────────────────────────────────────
//
// Shared by every suite in this package that needs a database.
//
// Nothing between the router and the database is mocked. The real handlers run over a real
// `createSupabaseAdmin`, which runs over a real `createSupabaseClient`; only the transport is
// stubbed, so filters, `Prefer` headers, status handling and the result shapes each layer
// hands the next are the production ones. (This suite used to mock `./supabase` and all three
// handler modules, so the router, a handler and the database layer were never run together
// outside the opt-in *.live suites.) Tests read what the Worker did from the requests the
// stub recorded, not from calls on a fake.

export const ORG_ID = '11111111-1111-4111-8111-111111111111';
export const PRICE_ID = 'price_abc';

/** Every table answers as it would on the happy path; a test overrides only what it is about. */
export const HAPPY_ROUTES: Record<string, RouteResponder> = {
  'GET webhook_events_log': okRows([]), // event not processed yet
  'POST webhook_events_log': createdRows([{ id: 'log-1' }]), // claimed
  'GET webhook_dead_letters': okRows([]),
  'POST webhook_dead_letters': createdRows([{ id: 'dl-new' }]),
  'PATCH webhook_dead_letters': updatedRows([{ id: 'dl_1' }]),
  'GET subscriptions': okRows([]), // the org holds no live subscription
  'GET plans': okRows([{ key: 'growth', stripe_price_id: PRICE_ID }]),
  'GET organizations': okRows([{ id: ORG_ID }]),
  'PATCH organizations': updatedRows([{ id: ORG_ID }]), // a row matched, so the link took
  'POST subscriptions': createdRows([{ id: 'subrow-1' }]),
  'PATCH subscriptions': updatedRows([]),
};

export interface World {
  supabase: SupabaseFetchStub;
  /** Everything global `fetch` was asked that was not Supabase, i.e. Stripe's API. */
  stripeFetch: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<Response>>>;
  /** `"METHOD table"` for each Supabase request, in order. */
  trail(): string[];
  /** The Worker's real database layer, over the stub: what a handler under test is handed. */
  db: SupabaseAdmin;
}

/** Every world made since the last `takeUnexpected()`, so a suite can check them all at once. */
const created: World[] = [];

/**
 * Requests the Supabase stub received for a route no test declared (answered 501), across every
 * world made in the test that just ran. Call it from `afterEach`: a handler that reaches for a
 * table the test never described then fails the test, instead of only the two that asserted it.
 */
export function takeUnexpected(): RecordedRequest[] {
  const found = created.flatMap((w) => w.supabase.unexpected);
  created.length = 0;
  return found;
}

export function world(
  overrides: Record<string, RouteResponder> = {},
  stripe: (...args: unknown[]) => Promise<Response> = async () => new Response('{}', { status: 404 }),
): World {
  const supabase = createSupabaseFetchStub({ ...HAPPY_ROUTES, ...overrides });
  const stripeFetch = vi.fn<(...args: unknown[]) => Promise<Response>>(stripe);
  vi.stubGlobal('fetch', (input: URL | RequestInfo, init?: RequestInit) =>
    String(input).startsWith(TEST_SUPABASE_URL) ? supabase.fetch(input, init) : stripeFetch(input, init),
  );
  const w: World = {
    supabase,
    stripeFetch,
    trail: () => supabase.requests.map((r) => `${r.method} ${r.table}`),
    db: createSupabaseAdmin(TEST_SUPABASE_URL, 'test-key'),
  };
  created.push(w);
  return w;
}

/** Rows for a request, chosen by the stripe_event_id it filters on (`eq.<id>`). */
export function eventLog(processed: Record<string, 'yes' | 'no' | number>): RouteResponder {
  return (request) => {
    const id = request.url.searchParams.get('stripe_event_id')?.replace(/^eq\./, '') ?? '';
    const answer = processed[id] ?? 'no';
    if (typeof answer === 'number') return new Response('db error', { status: answer });
    return Response.json(answer === 'yes' ? [{ id: 'log' }] : []);
  };
}

/** Request bodies are sent as arrays by the client's insert and upsert, as objects by update. */
export const firstRow = (request: RecordedRequest | undefined): Record<string, unknown> => {
  const body = request?.body;
  return (Array.isArray(body) ? body[0] : body) as Record<string, unknown>;
};

/** The one `organizations` update that writes billing state (the others link or point at a subscription). */
export function billingRequest(supabase: SupabaseFetchStub): RecordedRequest | undefined {
  return supabase.findAll('PATCH', 'organizations').find((request) => 'billing_status' in firstRow(request));
}

/** Its body. */
export function billingWrite(supabase: SupabaseFetchStub): Record<string, unknown> | undefined {
  const request = billingRequest(supabase);
  return request && firstRow(request);
}

/** Dead-letter updates, with the row each addressed. */
export function deadLetterPatches(supabase: SupabaseFetchStub): Array<Record<string, unknown>> {
  return supabase.findAll('PATCH', 'webhook_dead_letters').map((request) => ({
    row: request.url.searchParams.get('id')?.replace(/^eq\./, ''),
    ...firstRow(request),
  }));
}

/** Writes to the tables that hold billing state: any of these means a handler changed something. */
export function stateWrites(world: World): string[] {
  return world.trail().filter((entry) => /^(PATCH|POST) (organizations|subscriptions)$/.test(entry));
}

// A valid event per type. The handlers validate their payloads, so these carry what each reads.
export const subscriptionObject = (over: Record<string, unknown> = {}) => ({
  id: 'sub_1',
  customer: 'cus_1',
  status: 'active',
  items: { data: [{ price: { id: PRICE_ID } }] },
  metadata: { org_id: ORG_ID },
  ...over,
});
export const checkoutObject = (over: Record<string, unknown> = {}) => ({
  customer: 'cus_1',
  subscription: 'sub_1',
  metadata: { org_id: ORG_ID },
  ...over,
});
export const OBJECT_FOR: Record<string, () => Record<string, unknown>> = {
  'checkout.session.completed': checkoutObject,
  'customer.subscription.created': subscriptionObject,
  'customer.subscription.updated': subscriptionObject,
  'customer.subscription.deleted': subscriptionObject,
  'customer.subscription.paused': () => subscriptionObject({ status: 'paused' }),
  'customer.subscription.resumed': subscriptionObject,
  'checkout.session.expired': checkoutObject,
  'checkout.session.async_payment_failed': checkoutObject,
  'invoice.paid': () => ({ customer: 'cus_1', subscription: 'sub_1' }),
  'invoice.payment_failed': () => ({ customer: 'cus_1', subscription: 'sub_1' }),
  'invoice.payment_action_required': () => ({ customer: 'cus_1', subscription: 'sub_1' }),
  'customer.deleted': () => ({ id: 'cus_1' }),
  'charge.refunded': () => ({ id: 'ch_1', customer: 'cus_1', amount: 4900, amount_refunded: 4900, refunded: true, currency: 'usd' }),
  'charge.dispute.created': () => ({ id: 'dp_1', charge: 'ch_1', amount: 4900, currency: 'usd', reason: 'fraudulent', status: 'needs_response' }),
  // Closed as lost: the one closed outcome that alerts (won or withdrawn is only logged).
  'charge.dispute.closed': () => ({ id: 'dp_1', charge: 'ch_1', amount: 4900, currency: 'usd', reason: 'fraudulent', status: 'lost' }),
};
export function stripeEvent(id: string, type: string, object: Record<string, unknown> = OBJECT_FOR[type]?.() ?? {}, created = 1) {
  return { id, type, created, data: { object } };
}
