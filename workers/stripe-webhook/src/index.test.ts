import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { verifyStripeSignature } from './verify';
import worker, { STRIPE_RECONCILE_CRON, type Env } from './index';
import { REPLAY_WINDOW_MS } from '../../constants';
import { hmacSignHex } from '../../lib/crypto';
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

// Seconds past the replay window, guaranteeing the timestamp is rejected as stale.
const STALE_OFFSET_SECONDS = (REPLAY_WINDOW_MS / 1000) * 2;

const MOCK_ENV: Env = {
  STRIPE_WEBHOOK_SECRET: 'test-secret',
  SUPABASE_URL: TEST_SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY: 'test-key',
};

/** A minimal ExecutionContext. Sentry's wrapper may register its own flush with waitUntil. */
function makeMockCtx(): ExecutionContext {
  // Cast to avoid providing the readonly `props` field that only exists in the type definition.
  return { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
}

async function computeStripeSignature(timestamp: number, body: string, secret: string): Promise<string> {
  const hex = await hmacSignHex(secret, `${timestamp}.${body}`);
  return `t=${timestamp},v1=${hex}`;
}

describe('Stripe webhook verification', () => {
  it('should reject missing signature header', async () => {
    const result = await verifyStripeSignature(null, '{}', 'secret');
    expect(result.ok).toBe(false);
  });

  it('should reject invalid signature format', async () => {
    const result = await verifyStripeSignature('invalid', '{}', 'secret');
    expect(result.ok).toBe(false);
  });

  it('should reject stale timestamp', async () => {
    const staleTimestamp = Math.floor(Date.now() / 1000) - STALE_OFFSET_SECONDS;
    const result = await verifyStripeSignature(`t=${staleTimestamp},v1=anyhex`, '{}', 'secret');
    expect(result.ok).toBe(false);
  });

  it('should accept valid signature', async () => {
    const timestamp = Math.floor(Date.now() / 1000);
    const body = '{"type":"test"}';
    const secret = 'test_secret';

    const signature = await computeStripeSignature(timestamp, body, secret);
    const result = await verifyStripeSignature(signature, body, secret);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.timestamp).toBe(timestamp);
    }
  });

  it('should reject signature with non-hex v1 value', async () => {
    const timestamp = Math.floor(Date.now() / 1000);
    // Non-hex characters (Z is not hex) trigger the sigBytes null path
    const result = await verifyStripeSignature(`t=${timestamp},v1=ZZZZZZZZ`, '{}', 'secret');
    expect(result.ok).toBe(false);
  });

  it('should reject valid hex but wrong signature (mismatch)', async () => {
    const timestamp = Math.floor(Date.now() / 1000);
    // Valid hex format but wrong HMAC value
    const wrongHex = 'a'.repeat(64);
    const result = await verifyStripeSignature(`t=${timestamp},v1=${wrongHex}`, '{}', 'secret');
    expect(result.ok).toBe(false);
  });

  it('should reject header with timestamp but no v1 field', async () => {
    const timestamp = Math.floor(Date.now() / 1000);
    // Header has t= but no v1= — signature will be undefined
    const result = await verifyStripeSignature(`t=${timestamp},other=value`, '{}', 'secret');
    expect(result.ok).toBe(false);
  });

  it('accepts when the second of two v1 entries matches (Stripe secret rotation)', async () => {
    const timestamp = Math.floor(Date.now() / 1000);
    const body = '{"type":"test"}';
    const secret = 'new-secret';
    const validHex = await hmacSignHex(secret, `${timestamp}.${body}`);
    const oldHex = 'a'.repeat(64); // Stale key — wrong signature, valid hex.

    // Stripe sends both old and new v1 entries during key rotation.
    const sigHeader = `t=${timestamp},v1=${oldHex},v1=${validHex}`;
    const result = await verifyStripeSignature(sigHeader, body, secret);
    expect(result.ok).toBe(true);
  });

  it('rejects when multiple v1 entries are present and none match', async () => {
    const timestamp = Math.floor(Date.now() / 1000);
    const wrongHex1 = 'a'.repeat(64);
    const wrongHex2 = 'b'.repeat(64);
    const sigHeader = `t=${timestamp},v1=${wrongHex1},v1=${wrongHex2}`;
    const result = await verifyStripeSignature(sigHeader, '{}', 'secret');
    expect(result.ok).toBe(false);
  });

  it('should handle crypto.subtle errors gracefully and return { ok: false }', async () => {
    const timestamp = Math.floor(Date.now() / 1000);
    const validHex = 'ab'.repeat(32);
    const importKeySpy = vi.spyOn(crypto.subtle, 'importKey').mockRejectedValueOnce(new Error('Crypto failure'));

    const result = await verifyStripeSignature(`t=${timestamp},v1=${validHex}`, '{}', 'secret');

    expect(result.ok).toBe(false);

    importKeySpy.mockRestore();
  });
});

// ─── The world the Worker talks to ───────────────────────────────────────────
//
// Nothing between the router and the database is mocked. The real handlers run over a real
// `createSupabaseAdmin`, which runs over a real `createSupabaseClient`; only the transport is
// stubbed, so filters, `Prefer` headers, status handling and the result shapes each layer
// hands the next are the production ones. (This suite used to mock `./supabase` and all three
// handler modules, so the router, a handler and the database layer were never run together
// outside the opt-in *.live suites.) Tests read what the Worker did from the requests the
// stub recorded, not from calls on a fake.

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const PRICE_ID = 'price_abc';

/** Every table answers as it would on the happy path; a test overrides only what it is about. */
const HAPPY_ROUTES: Record<string, RouteResponder> = {
  'GET webhook_events_log': okRows([]), // event not processed yet
  'POST webhook_events_log': createdRows([{ id: 'log-1' }]), // claimed
  'GET webhook_dead_letters': okRows([]),
  'POST webhook_dead_letters': createdRows([{ id: 'dl-new' }]),
  'PATCH webhook_dead_letters': updatedRows([{ id: 'dl_1' }]),
  'GET plans': okRows([{ key: 'growth', stripe_price_id: PRICE_ID }]),
  'GET organizations': okRows([{ id: ORG_ID }]),
  'PATCH organizations': updatedRows([{ id: ORG_ID }]), // a row matched, so the link took
  'POST subscriptions': createdRows([{ id: 'subrow-1' }]),
  'PATCH subscriptions': updatedRows([]),
};

interface World {
  supabase: SupabaseFetchStub;
  /** Everything global `fetch` was asked that was not Supabase, i.e. Stripe's API. */
  stripeFetch: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<Response>>>;
  /** `"METHOD table"` for each Supabase request, in order. */
  trail(): string[];
}

function world(
  overrides: Record<string, RouteResponder> = {},
  stripe: (...args: unknown[]) => Promise<Response> = async () => new Response('{}', { status: 404 }),
): World {
  const supabase = createSupabaseFetchStub({ ...HAPPY_ROUTES, ...overrides });
  const stripeFetch = vi.fn<(...args: unknown[]) => Promise<Response>>(stripe);
  vi.stubGlobal('fetch', (input: URL | RequestInfo, init?: RequestInit) =>
    String(input).startsWith(TEST_SUPABASE_URL) ? supabase.fetch(input, init) : stripeFetch(input, init),
  );
  return { supabase, stripeFetch, trail: () => supabase.requests.map((r) => `${r.method} ${r.table}`) };
}

/** Rows for a request, chosen by the stripe_event_id it filters on (`eq.<id>`). */
function eventLog(processed: Record<string, 'yes' | 'no' | number>): RouteResponder {
  return (request) => {
    const id = request.url.searchParams.get('stripe_event_id')?.replace(/^eq\./, '') ?? '';
    const answer = processed[id] ?? 'no';
    if (typeof answer === 'number') return new Response('db error', { status: answer });
    return Response.json(answer === 'yes' ? [{ id: 'log' }] : []);
  };
}

/** Request bodies are sent as arrays by the client's insert and upsert, as objects by update. */
const firstRow = (request: RecordedRequest | undefined): Record<string, unknown> => {
  const body = request?.body;
  return (Array.isArray(body) ? body[0] : body) as Record<string, unknown>;
};

/** The one `organizations` update that writes billing state (the others link or point at a subscription). */
function billingWrite(supabase: SupabaseFetchStub): Record<string, unknown> | undefined {
  return supabase.findAll('PATCH', 'organizations').map(firstRow).find((row) => 'billing_status' in row);
}

/** Dead-letter updates, with the row each addressed. */
function deadLetterPatches(supabase: SupabaseFetchStub): Array<Record<string, unknown>> {
  return supabase.findAll('PATCH', 'webhook_dead_letters').map((request) => ({
    row: request.url.searchParams.get('id')?.replace(/^eq\./, ''),
    ...firstRow(request),
  }));
}

/** Writes to the tables that hold billing state: any of these means a handler changed something. */
function stateWrites(world: World): string[] {
  return world.trail().filter((entry) => /^(PATCH|POST) (organizations|subscriptions)$/.test(entry));
}

// A valid event per type. The handlers validate their payloads, so these carry what each reads.
const subscriptionObject = (over: Record<string, unknown> = {}) => ({
  id: 'sub_1',
  customer: 'cus_1',
  status: 'active',
  items: { data: [{ price: { id: PRICE_ID } }] },
  metadata: { org_id: ORG_ID },
  ...over,
});
const checkoutObject = (over: Record<string, unknown> = {}) => ({
  customer: 'cus_1',
  subscription: 'sub_1',
  metadata: { org_id: ORG_ID },
  ...over,
});
const OBJECT_FOR: Record<string, () => Record<string, unknown>> = {
  'checkout.session.completed': checkoutObject,
  'customer.subscription.created': subscriptionObject,
  'customer.subscription.updated': subscriptionObject,
  'customer.subscription.deleted': subscriptionObject,
  'invoice.paid': () => ({ customer: 'cus_1', subscription: 'sub_1' }),
  'invoice.payment_failed': () => ({ customer: 'cus_1', subscription: 'sub_1' }),
};
function stripeEvent(id: string, type: string, object: Record<string, unknown> = OBJECT_FOR[type]?.() ?? {}, created = 1) {
  return { id, type, created, data: { object } };
}

async function webhookRequest(event: unknown, secret = 'test-secret'): Promise<Request> {
  const body = typeof event === 'string' ? event : JSON.stringify(event);
  const timestamp = Math.floor(Date.now() / 1000);
  return new Request('https://example.com/webhook', {
    method: 'POST',
    headers: { 'stripe-signature': await computeStripeSignature(timestamp, body, secret), 'content-type': 'application/json' },
    body,
  });
}

const deliver = async (event: unknown, env: Env = MOCK_ENV) => worker.fetch(await webhookRequest(event), env, makeMockCtx());

const CRON = '*/15 * * * *';
const runCron = (env: Env = MOCK_ENV, cron = CRON) =>
  worker.scheduled({ scheduledTime: Date.now(), cron } as ScheduledEvent, env, makeMockCtx());

let errorSpy: ReturnType<typeof vi.spyOn>;
let warnSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  errorSpy.mockRestore();
  warnSpy.mockRestore();
  vi.unstubAllGlobals();
});


describe('handleWebhook (fetch handler)', () => {
  it('invalid signature → 401 rejected, and nothing is read or written', async () => {
    const w = world();
    const request = new Request('https://example.com/webhook', {
      method: 'POST',
      headers: { 'stripe-signature': 'invalid', 'content-type': 'application/json' },
      body: '{"type":"checkout.session.completed","id":"evt_abc"}',
    });

    const response = await worker.fetch(request, MOCK_ENV, makeMockCtx());

    expect(response.status).toBe(401);
    expect(w.supabase.requests).toEqual([]);
  });

  it('already processed → skipped, handler not run, nothing logged again', async () => {
    const w = world({ 'GET webhook_events_log': eventLog({ evt_dup: 'yes' }) });

    const response = await deliver(stripeEvent('evt_dup', 'checkout.session.completed'));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ processed: false, skipped: true });
    expect(w.trail()).toEqual(['GET webhook_events_log']);
  });

  // S5: the response waits for the handler; nothing is left to waitUntil.
  it('success → handler writes before the response, then the event is logged as processed', async () => {
    const w = world();

    const response = await deliver(stripeEvent('evt_ok', 'checkout.session.completed'));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, processed: true });
    const trail = w.trail();
    expect(trail).toContain('POST subscriptions');
    expect(trail.indexOf('POST subscriptions')).toBeLessThan(trail.indexOf('POST webhook_events_log'));
    expect(firstRow(w.supabase.find('POST', 'webhook_events_log'))).toMatchObject({
      stripe_event_id: 'evt_ok',
      event_type: 'checkout.session.completed',
    });
    expect(w.supabase.find('POST', 'webhook_dead_letters')).toBeUndefined();
    expect(w.supabase.unexpected).toEqual([]);
  });

  it('records the event with an insert that ignores duplicates, so two deliveries cannot both claim it', async () => {
    const w = world();

    await deliver(stripeEvent('evt_ok', 'checkout.session.completed'));

    const claim = w.supabase.find('POST', 'webhook_events_log')!;
    expect(claim.url.searchParams.get('on_conflict')).toBe('stripe_event_id');
    expect(claim.headers.prefer).toContain('resolution=ignore-duplicates');
  });

  it('the idempotency check fails → 500 so Stripe retries, handler not run', async () => {
    const w = world({ 'GET webhook_events_log': httpError(500, 'DB down') });

    const response = await deliver(stripeEvent('evt_x', 'checkout.session.completed'));

    expect(response.status).toBe(500);
    expect(stateWrites(w)).toEqual([]);
  });

  it('success but the processed-log write fails → 500 so Stripe retries the (idempotent) event', async () => {
    const w = world({ 'POST webhook_events_log': httpError(500, 'DB down') });

    const response = await deliver(stripeEvent('evt_nolog', 'checkout.session.completed'));

    expect(response.status).toBe(500);
    expect(w.supabase.find('POST', 'webhook_dead_letters')).toBeUndefined();
  });

  it('handler failure → dead letter written before the response, 200 deadLettered, event not logged', async () => {
    const w = world({ 'PATCH organizations': httpError(500, 'DB write failed') });
    const event = stripeEvent('evt_fail', 'checkout.session.completed');

    const response = await deliver(event);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, processed: false, deadLettered: true });
    const deadLetter = w.supabase.find('POST', 'webhook_dead_letters')!;
    expect(firstRow(deadLetter)).toMatchObject({
      stripe_event_id: 'evt_fail',
      event_type: 'checkout.session.completed',
      error_message: 'Failed to link Stripe customer: HTTP 500: DB write failed',
      status: 'pending',
      retry_count: 0,
      payload: event,
    });
    // Re-armed on a second delivery rather than rejected: the upsert is keyed on the event id.
    expect(deadLetter.url.searchParams.get('on_conflict')).toBe('stripe_event_id');
    // Logged only on success, so the cron's idempotency guard does not resolve it unprocessed.
    expect(w.supabase.find('POST', 'webhook_events_log')).toBeUndefined();
  });

  it('dead-letter write failure → ALERT logged and 500, so Stripe keeps and retries the event', async () => {
    const w = world({
      'PATCH organizations': httpError(500, 'handler error'),
      'POST webhook_dead_letters': httpError(500, 'DB unavailable'),
    });

    const response = await deliver(stripeEvent('evt_lost', 'checkout.session.completed'));

    expect(response.status).toBe(500);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/^ALERT stripe_dead_letter_write_failed .*evt_lost.*DB unavailable/));
    expect(w.supabase.find('POST', 'webhook_events_log')).toBeUndefined();
  });

  it('health endpoint → 200 with 0 priceToPlanEntries and a CR38 warning when plans has no price', async () => {
    world({ 'GET plans': okRows([]) });

    const response = await worker.fetch(new Request('https://example.com/health'), MOCK_ENV, makeMockCtx());

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, priceToPlanEntries: 0 });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('CR38'));
  });

  it('health endpoint reports the number of priced plans read from the table', async () => {
    world({
      'GET plans': okRows([
        { key: 'growth', stripe_price_id: 'price_abc' },
        { key: 'starter', stripe_price_id: 'price_xyz' },
        { key: 'enterprise', stripe_price_id: null }, // billed by contract: no entry
      ]),
    });

    const response = await worker.fetch(new Request('https://example.com/health'), MOCK_ENV, makeMockCtx());

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ priceToPlanEntries: 2 });
  });

  it('health endpoint → 500 when the plans table cannot be read', async () => {
    world({ 'GET plans': httpError(500, 'timeout') });

    const response = await worker.fetch(new Request('https://example.com/health'), MOCK_ENV, makeMockCtx());

    expect(response.status).toBe(500);
  });

  it('unknown route → 404', async () => {
    const w = world();

    const response = await worker.fetch(new Request('https://example.com/unknown'), MOCK_ENV, makeMockCtx());

    expect(response.status).toBe(404);
    expect(w.supabase.requests).toEqual([]);
  });

  // The one way a real handler throws rather than returns a failure: PostgREST answering `null`
  // for the plans select, which the client wraps as [null] and the price map's loop then
  // destructures.
  it('a handler that throws → CRITICAL logged, dead letter written, 200 deadLettered', async () => {
    const w = world({ 'GET plans': () => new Response('null', { status: 200 }) });

    const response = await deliver(stripeEvent('evt_throw', 'customer.subscription.updated'));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ deadLettered: true });
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('CRITICAL: Unhandled exception'), expect.any(TypeError));
    expect(firstRow(w.supabase.find('POST', 'webhook_dead_letters'))).toMatchObject({
      stripe_event_id: 'evt_throw',
      event_type: 'customer.subscription.updated',
      error_message: expect.stringMatching(/null|undefined/),
    });
  });

  it('org-not-found result → dead letter written (event not silently dropped)', async () => {
    const w = world({ 'GET organizations': okRows([]) });

    const response = await deliver(
      stripeEvent('evt_orphan', 'customer.subscription.updated', subscriptionObject({ customer: 'cus_orphan', metadata: {} })),
    );

    expect(response.status).toBe(200);
    expect(firstRow(w.supabase.find('POST', 'webhook_dead_letters'))).toMatchObject({
      stripe_event_id: 'evt_orphan',
      error_message: 'No org found for Stripe customer cus_orphan',
    });
    expect(stateWrites(w)).toEqual([]);
  });

  it('customer.subscription.created → the plan its price maps to is written to the org', async () => {
    const w = world();

    const response = await deliver(stripeEvent('evt_created', 'customer.subscription.created'));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, processed: true });
    expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'active', current_plan: 'growth', quota_version: expect.any(Number) });
    expect(firstRow(w.supabase.find('POST', 'subscriptions'))).toMatchObject({ organization_id: ORG_ID, stripe_subscription_id: 'sub_1', stripe_price_id: PRICE_ID });
    expect(firstRow(w.supabase.find('POST', 'webhook_events_log'))).toMatchObject({ stripe_event_id: 'evt_created' });
  });

  // S3: with STRIPE_SECRET_KEY bound, handlers write the subscription as Stripe holds it now.
  it('reads the subscription from Stripe once STRIPE_SECRET_KEY is bound, and writes Stripe\'s copy over the event\'s', async () => {
    const w = world({}, async () => Response.json(subscriptionObject({ status: 'past_due' })));

    const response = await deliver(
      stripeEvent('evt_keyed', 'customer.subscription.updated', subscriptionObject({ status: 'active' })),
      { ...MOCK_ENV, STRIPE_SECRET_KEY: 'sk_test_1' },
    );

    expect(response.status).toBe(200);
    const [url, init] = w.stripeFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.stripe.com/v1/subscriptions/sub_1');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer sk_test_1');
    expect(firstRow(w.supabase.find('POST', 'subscriptions'))).toMatchObject({ status: 'past_due' });
    expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'past_due' });
  });

  it('a failed Stripe read dead-letters the event instead of writing the event\'s own copy', async () => {
    const w = world({}, async () => new Response('{}', { status: 500 }));

    const response = await deliver(stripeEvent('evt_stale', 'customer.subscription.updated'), { ...MOCK_ENV, STRIPE_SECRET_KEY: 'sk_test_1' });

    expect(await response.json()).toMatchObject({ deadLettered: true });
    expect(stateWrites(w)).toEqual([]);
    expect(firstRow(w.supabase.find('POST', 'webhook_dead_letters'))).toMatchObject({ error_message: expect.stringContaining('Stripe read of sub_1 failed: HTTP 500') });
  });

  it('customer.subscription.deleted → the org is downgraded to starter and canceled, processed:true returned', async () => {
    const w = world();

    const response = await deliver(stripeEvent('evt_del', 'customer.subscription.deleted'));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, processed: true });
    expect(firstRow(w.supabase.find('POST', 'subscriptions'))).toMatchObject({ status: 'canceled' });
    expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'canceled', current_plan: 'starter' });
  });

  it('invoice.paid → the org is set active without touching its plan, processed:true returned', async () => {
    const w = world();

    const response = await deliver(stripeEvent('evt_invpaid', 'invoice.paid'));

    expect(await response.json()).toEqual({ ok: true, processed: true });
    expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'active' });
    expect(billingWrite(w.supabase)).not.toHaveProperty('current_plan');
  });

  it('invoice.payment_failed → the org is set past_due, processed:true returned', async () => {
    const w = world();

    const response = await deliver(stripeEvent('evt_invfailed', 'invoice.payment_failed'));

    expect(await response.json()).toEqual({ ok: true, processed: true });
    expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'past_due' });
  });
});

describe('price → plan map from the plans table', () => {
  it('maps the price on the subscription through the plans table', async () => {
    const w = world();

    await deliver(stripeEvent('evt_sub', 'customer.subscription.updated'));

    expect(billingWrite(w.supabase)).toMatchObject({ current_plan: 'growth' });
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('CR38'));
  });

  // CR38 + S7: with no priced plan every price is unmapped, so an entitled subscription is
  // written as the unpaid plan and its event fails rather than passing silently.
  it('no priced plan → CR38 warning, the org is set to the unpaid plan and the event dead-letters', async () => {
    const w = world({ 'GET plans': okRows([]) });

    const response = await deliver(stripeEvent('evt_sub', 'customer.subscription.updated'));

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('CR38'));
    expect(billingWrite(w.supabase)).toMatchObject({ current_plan: 'starter' });
    expect(await response.json()).toMatchObject({ deadLettered: true });
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/^ALERT stripe_unmapped_price /));
    expect(firstRow(w.supabase.find('POST', 'webhook_dead_letters'))).toMatchObject({ error_message: expect.stringContaining('maps to no plan') });
  });

  it('a failed plans read dead-letters the event instead of handling it without a plan', async () => {
    const w = world({ 'GET plans': httpError(500, 'timeout') });

    const response = await deliver(stripeEvent('evt_sub', 'customer.subscription.updated'));

    expect(response.status).toBe(200);
    expect(stateWrites(w)).toEqual([]);
    expect(w.supabase.find('POST', 'webhook_events_log')).toBeUndefined();
    expect(firstRow(w.supabase.find('POST', 'webhook_dead_letters'))).toMatchObject({
      stripe_event_id: 'evt_sub',
      event_type: 'customer.subscription.updated',
      error_message: 'Failed to load plans: HTTP 500: timeout',
    });
  });
});

describe('runReconciliation', () => {
  const deadLetter = (over: Record<string, unknown> = {}) => ({
    id: 'dl_1',
    stripe_event_id: 'evt_123',
    event_type: 'checkout.session.completed',
    payload: stripeEvent('evt_123', 'checkout.session.completed'),
    retry_count: 0,
    max_retries: 5,
    ...over,
  });

  it('retries successfully: the event is logged as processed and the dead letter resolved', async () => {
    const w = world({ 'GET webhook_dead_letters': okRows([deadLetter()]) });

    await runCron();

    expect(w.trail()).toContain('POST subscriptions');
    expect(firstRow(w.supabase.find('POST', 'webhook_events_log'))).toMatchObject({ stripe_event_id: 'evt_123', event_type: 'checkout.session.completed' });
    expect(deadLetterPatches(w.supabase)).toEqual([expect.objectContaining({ row: 'dl_1', status: 'resolved' })]);
  });

  it('asks only for pending, due, unexhausted dead letters', async () => {
    const w = world();

    await runCron();

    const { url } = w.supabase.find('GET', 'webhook_dead_letters')!;
    expect(url.searchParams.get('status')).toBe('eq.pending');
    expect(url.searchParams.get('next_retry_at')).toMatch(/^lte\./);
    expect(url.searchParams.get('retry_count')).toMatch(/^lt\./);
    expect(url.searchParams.get('order')).toBe('created_at.asc');
  });

  it('idempotency guard: already processed → dead letter resolved, handler skipped', async () => {
    const w = world({
      'GET webhook_dead_letters': okRows([deadLetter()]),
      'GET webhook_events_log': eventLog({ evt_123: 'yes' }),
    });

    await runCron();

    expect(stateWrites(w)).toEqual([]);
    expect(w.supabase.find('POST', 'webhook_events_log')).toBeUndefined();
    expect(deadLetterPatches(w.supabase)).toEqual([expect.objectContaining({ row: 'dl_1', status: 'resolved' })]);
  });

  it('handler failure → the retry counter is incremented and the error recorded', async () => {
    const w = world({
      'GET webhook_dead_letters': okRows([deadLetter()]),
      'PATCH organizations': httpError(500, 'DB write failed'),
    });

    await runCron();

    expect(deadLetterPatches(w.supabase)).toEqual([
      expect.objectContaining({
        row: 'dl_1',
        retry_count: 1,
        status: 'pending',
        error_message: 'Failed to link Stripe customer: HTTP 500: DB write failed',
        next_retry_at: expect.any(String),
      }),
    ]);
    expect(w.supabase.find('POST', 'webhook_events_log')).toBeUndefined();
  });

  it('the last retry failing → abandoned, with ALERT stripe_dead_letter_abandoned (S5)', async () => {
    const w = world({
      'GET webhook_dead_letters': okRows([deadLetter({ retry_count: 4 })]),
      'PATCH organizations': httpError(500, 'still failing'),
    });

    await runCron();

    expect(deadLetterPatches(w.supabase)).toEqual([expect.objectContaining({ row: 'dl_1', retry_count: 5, status: 'abandoned' })]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/^ALERT stripe_dead_letter_abandoned .*evt_123.*still failing/));
  });

  it('a retry that fails with retries left raises no alert', async () => {
    world({
      'GET webhook_dead_letters': okRows([deadLetter({ retry_count: 3 })]),
      'PATCH organizations': httpError(500, 'still failing'),
    });

    await runCron();

    expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('ALERT'));
  });

  it('unhandled event type → abandoned, with an alert, and no handler runs', async () => {
    const w = world({ 'GET webhook_dead_letters': okRows([deadLetter({ event_type: 'unknown.event.type' })]) });

    await runCron();

    expect(deadLetterPatches(w.supabase)).toEqual([expect.objectContaining({ row: 'dl_1', status: 'abandoned', resolved_at: expect.any(String) })]);
    expect(stateWrites(w)).toEqual([]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/^ALERT stripe_dead_letter_abandoned .*no handler/));
  });

  it('idempotency check DB error → that dead letter is skipped with no mutation, the next still runs', async () => {
    const second = deadLetter({ id: 'dl_2', stripe_event_id: 'evt_456', payload: stripeEvent('evt_456', 'checkout.session.completed') });
    const w = world({
      'GET webhook_dead_letters': okRows([deadLetter(), second]),
      'GET webhook_events_log': eventLog({ evt_123: 500, evt_456: 'no' }),
    });

    await runCron();

    expect(deadLetterPatches(w.supabase)).toEqual([expect.objectContaining({ row: 'dl_2', status: 'resolved' })]);
    expect(w.supabase.findAll('POST', 'webhook_events_log').map(firstRow)).toEqual([expect.objectContaining({ stripe_event_id: 'evt_456' })]);
  });

  it('claim failure → logged, and the dead letter is NOT resolved (left pending for the next run)', async () => {
    const w = world({
      'GET webhook_dead_letters': okRows([deadLetter()]),
      'POST webhook_events_log': httpError(500, 'Write failed'),
    });

    await runCron();

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to claim event evt_123'), 'HTTP 500: Write failed');
    // Without a log row the idempotency guard cannot see the event as processed, so resolving
    // here would lose it; leaving it pending retries the whole sequence.
    expect(deadLetterPatches(w.supabase)).toEqual([]);
  });

  it('resolve failure → logged; the event is already in the log so it still counts as processed', async () => {
    const w = world({
      'GET webhook_dead_letters': okRows([deadLetter()]),
      'PATCH webhook_dead_letters': httpError(500, 'Update failed'),
    });

    await runCron();

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to resolve dead letter dl_1'), 'HTTP 500: Update failed');
    expect(w.supabase.find('POST', 'webhook_events_log')).toBeDefined();
  });

  it('fail-counter write failure → logged', async () => {
    world({
      'GET webhook_dead_letters': okRows([deadLetter()]),
      'PATCH organizations': httpError(500, 'handler error'),
      'PATCH webhook_dead_letters': httpError(500, 'DB failure'),
    });

    await runCron();

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to increment retry count for dead letter dl_1'), 'HTTP 500: DB failure');
  });

  it('orphaned dead letter whose resolve fails → logged', async () => {
    world({
      'GET webhook_dead_letters': okRows([deadLetter()]),
      'GET webhook_events_log': eventLog({ evt_123: 'yes' }),
      'PATCH webhook_dead_letters': httpError(500, 'Resolve failed'),
    });

    await runCron();

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to resolve orphaned dead letter dl_1'), 'HTTP 500: Resolve failed');
  });

  // A stored payload that is not an event (here null) makes the handler throw outside the live
  // path's try/catch; the loop's own catch must keep the rest of the batch going.
  it('an exception while replaying one dead letter → logged, and the loop continues', async () => {
    const second = deadLetter({ id: 'dl_2', stripe_event_id: 'evt_456', payload: stripeEvent('evt_456', 'checkout.session.completed') });
    const w = world({ 'GET webhook_dead_letters': okRows([deadLetter({ payload: null }), second]) });

    await runCron();

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Reconciliation error for dead letter dl_1'), expect.any(Error));
    expect(deadLetterPatches(w.supabase)).toEqual([expect.objectContaining({ row: 'dl_2', status: 'resolved' })]);
  });

  // TS03: assert which handler ran. Each handler leaves a different mark on the database, so
  // swapping any two cases in the cron router's switch fails this table.
  it.each<[string, (w: World) => void]>([
    ['checkout.session.completed', (w) => {
      expect(firstRow(w.supabase.find('POST', 'subscriptions'))).toMatchObject({ status: 'active', stripe_price_id: null });
      expect(billingWrite(w.supabase)).toBeUndefined();
    }],
    ['customer.subscription.created', (w) => {
      expect(firstRow(w.supabase.find('POST', 'subscriptions'))).toMatchObject({ status: 'active', stripe_price_id: PRICE_ID });
      expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'active', current_plan: 'growth' });
    }],
    ['customer.subscription.updated', (w) => {
      expect(firstRow(w.supabase.find('POST', 'subscriptions'))).toMatchObject({ status: 'active', stripe_price_id: PRICE_ID });
      expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'active', current_plan: 'growth' });
    }],
    ['customer.subscription.deleted', (w) => {
      expect(firstRow(w.supabase.find('POST', 'subscriptions'))).toMatchObject({ status: 'canceled' });
      expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'canceled', current_plan: 'starter' });
    }],
    ['invoice.paid', (w) => {
      expect(w.supabase.find('POST', 'subscriptions')).toBeUndefined();
      expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'active' });
      expect(billingWrite(w.supabase)).not.toHaveProperty('current_plan');
    }],
    ['invoice.payment_failed', (w) => {
      expect(w.supabase.find('POST', 'subscriptions')).toBeUndefined();
      expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'past_due' });
    }],
  ])('cron routing: a %s dead letter dispatches only the correct handler, then is logged and resolved', async (eventType, assertMark) => {
    const w = world({
      'GET webhook_dead_letters': okRows([
        deadLetter({ id: 'dl_route', stripe_event_id: 'evt_route', event_type: eventType, payload: stripeEvent('evt_route', eventType) }),
      ]),
    });

    await runCron();

    assertMark(w);
    expect(firstRow(w.supabase.find('POST', 'webhook_events_log'))).toMatchObject({ stripe_event_id: 'evt_route', event_type: eventType });
    expect(deadLetterPatches(w.supabase)).toEqual([expect.objectContaining({ row: 'dl_route', status: 'resolved' })]);
  });

  it('ordering: events replay in Stripe event creation order regardless of dead-letter insertion order', async () => {
    // dlB was dead-lettered first but was created later at Stripe; replay must be A, then B.
    const dlA = deadLetter({ id: 'dl_a', stripe_event_id: 'evt_a', payload: stripeEvent('evt_a', 'checkout.session.completed', checkoutObject({ customer: 'cus_a' }), 100) });
    const dlB = deadLetter({ id: 'dl_b', stripe_event_id: 'evt_b', payload: stripeEvent('evt_b', 'checkout.session.completed', checkoutObject({ customer: 'cus_b' }), 200) });
    const w = world({ 'GET webhook_dead_letters': okRows([dlB, dlA]) });

    await runCron();

    const linked = w.supabase.findAll('PATCH', 'organizations').map(firstRow).filter((row) => 'stripe_customer_id' in row).map((row) => row.stripe_customer_id);
    expect(linked).toEqual(['cus_a', 'cus_b']);
    expect(w.supabase.findAll('POST', 'webhook_events_log').map((r) => firstRow(r).stripe_event_id)).toEqual(['evt_a', 'evt_b']);
  });
});

describe('handleWebhook edge cases', () => {
  it('invalid JSON body → 500 returned', async () => {
    const w = world();

    const response = await deliver('not-json{{{');

    expect(response.status).toBe(500);
    expect(w.supabase.requests).toEqual([]);
  });

  it('valid JSON but no event.type → 500 returned', async () => {
    const response = await deliver({ id: 'evt_notype' });
    expect(response.status).toBe(500);
  });

  // S6: paused and resumed carry the full subscription, so they take the updated path.
  it.each(['customer.subscription.paused', 'customer.subscription.resumed'])('%s writes the subscription as the updated path does', async (type) => {
    const w = world();

    const response = await deliver(stripeEvent('evt_pause', type, subscriptionObject({ status: type.endsWith('paused') ? 'paused' : 'active' })));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, processed: true });
    expect(firstRow(w.supabase.find('POST', 'subscriptions'))).toMatchObject({ stripe_subscription_id: 'sub_1', stripe_price_id: PRICE_ID });
  });

  // S6: a full refund alerts, reads no plan map and writes no org state.
  it('charge.refunded → ALERT, no plan read, no org write', async () => {
    const w = world();
    const charge = { id: 'ch_1', customer: 'cus_1', amount: 100, amount_refunded: 100, refunded: true };

    const response = await deliver(stripeEvent('evt_refund', 'charge.refunded', charge), { ...MOCK_ENV, STRIPE_SECRET_KEY: 'sk_test_1' });

    expect(response.status).toBe(200);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/^ALERT stripe_charge_refunded /));
    expect(w.trail()).not.toContain('GET plans');
    expect(stateWrites(w)).toEqual([]);
    expect(firstRow(w.supabase.find('POST', 'webhook_events_log'))).toMatchObject({ stripe_event_id: 'evt_refund', event_type: 'charge.refunded' });
  });

  it('unhandled event type → logged as processed, 200 processed:true, nothing else touched', async () => {
    const w = world();

    const response = await deliver(stripeEvent('evt_unhandled', 'payment_intent.created'));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, processed: true });
    expect(w.trail()).toEqual(['GET webhook_events_log', 'POST webhook_events_log']);
    expect(firstRow(w.supabase.find('POST', 'webhook_events_log'))).toMatchObject({ stripe_event_id: 'evt_unhandled', event_type: 'payment_intent.created' });
  });
});

describe('scheduled: daily Stripe reconciliation (S5)', () => {
  it('the daily cron skips with a warning and touches nothing when STRIPE_SECRET_KEY is unbound', async () => {
    const w = world();

    await runCron(MOCK_ENV, STRIPE_RECONCILE_CRON);

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('skipping the daily Stripe reconciliation'));
    expect(w.supabase.requests).toEqual([]);
    expect(w.stripeFetch).not.toHaveBeenCalled();
  });

  it('the daily cron alerts on a failed Stripe listing and drains no dead letter', async () => {
    const w = world({}, async () => new Response('{}', { status: 401 }));

    await runCron({ ...MOCK_ENV, STRIPE_SECRET_KEY: 'sk_test_1' }, STRIPE_RECONCILE_CRON);

    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/^ALERT stripe_reconcile_failed .*HTTP 401/));
    expect(w.supabase.find('GET', 'webhook_dead_letters')).toBeUndefined();
  });

  it('the 15-minute cron still drains dead letters', async () => {
    const w = world();

    await runCron();

    expect(w.supabase.find('GET', 'webhook_dead_letters')).toBeDefined();
  });
});
