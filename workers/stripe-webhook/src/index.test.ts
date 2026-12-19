import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { verifyStripeSignature } from './verify';
import worker, { STARTER_CUSTOMER_CRON, STRIPE_RECONCILE_CRON, type Env } from './index';
import { HANDLED_EVENT_TYPES } from './events';
import { REPLAY_WINDOW_MS } from '../../constants';
import { hmacSignHex } from '../../lib/crypto';
import { TEST_SUPABASE_URL, okRows, httpError } from '../../lib/test-helpers/supabase-fetch-stub';
import {
  ORG_ID,
  PRICE_ID,
  eventLog,
  firstRow,
  billingWrite,
  deadLetterPatches,
  stateWrites,
  checkoutObject,
  subscriptionObject,
  stripeEvent,
  world,
  type World,
} from './test-support';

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

    // A zero-length HMAC key is a real importKey failure (DataError), so this reaches the
    // catch in hmacVerify with the runtime's own error rather than a forced rejection.
    const result = await verifyStripeSignature(`t=${timestamp},v1=${validHex}`, '{}', '');

    expect(result.ok).toBe(false);
  });
});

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
let logSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});


describe('handleWebhook (fetch handler)', () => {
  it.each([
    ['no id', { type: 'checkout.session.completed', data: { object: {} } }],
    ['a non-string id', { id: 42, type: 'checkout.session.completed', data: { object: {} } }],
    ['an empty id', { id: '', type: 'checkout.session.completed', data: { object: {} } }],
    ['no type', { id: 'evt_x', data: { object: {} } }],
  ])('rejects a signed body with %s before it touches the database (SW04)', async (_name, event) => {
    const w = world();

    const response = await deliver(event);

    expect(response.status).toBe(500);
    expect(w.trail()).toEqual([]);
  });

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
  const CRON_ROUTES: Array<[string, (w: World) => void]> = [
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
    // The rest. The cron runs with no STRIPE_SECRET_KEY, so the handlers that need a Stripe
    // reader log that they wrote nothing, each in its own words; the alert-only ones raise their
    // own ALERT and write no state. A type that fell through to the router's default would do
    // none of these, so it fails here rather than passing as an unhandled event.
    ['customer.subscription.paused', (w) => {
      expect(firstRow(w.supabase.find('POST', 'subscriptions'))).toMatchObject({ status: 'paused', stripe_price_id: PRICE_ID });
      expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'paused', current_plan: 'growth' });
    }],
    ['customer.subscription.resumed', (w) => {
      expect(firstRow(w.supabase.find('POST', 'subscriptions'))).toMatchObject({ status: 'active', stripe_price_id: PRICE_ID });
      expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'active', current_plan: 'growth' });
    }],
    ['checkout.session.expired', (w) => {
      expect(logSpy).toHaveBeenCalledWith('checkout.session.expired evt_route: nothing to write');
      expect(stateWrites(w)).toEqual([]);
    }],
    ['checkout.session.async_payment_failed', (w) => {
      expect(logSpy).toHaveBeenCalledWith('checkout.session.async_payment_failed evt_route: nothing to write');
      expect(stateWrites(w)).toEqual([]);
    }],
    ['invoice.payment_action_required', (w) => {
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('invoice.payment_action_required evt_route writes nothing'));
      expect(stateWrites(w)).toEqual([]);
    }],
    ['customer.deleted', (w) => {
      expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/^ALERT stripe_customer_deleted /));
      expect(stateWrites(w)).toEqual([]);
    }],
    ['charge.refunded', (w) => {
      expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/^ALERT stripe_charge_refunded /));
      expect(stateWrites(w)).toEqual([]);
    }],
    ['charge.dispute.created', (w) => {
      expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/^ALERT stripe_dispute_opened /));
      expect(stateWrites(w)).toEqual([]);
    }],
    ['charge.dispute.closed', (w) => {
      expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/^ALERT stripe_dispute_lost /));
      expect(stateWrites(w)).toEqual([]);
    }],
  ];

  // A type added to HANDLED_EVENT_TYPES with no row above would pass as "handled" while the
  // cron never exercised it, which is how nine of fifteen went untested.
  it('cron routing covers every handled event type', () => {
    expect(CRON_ROUTES.map(([type]) => type).sort()).toEqual([...HANDLED_EVENT_TYPES].sort());
  });

  it.each(CRON_ROUTES)('cron routing: a %s dead letter dispatches only the correct handler, then is logged and resolved', async (eventType, assertMark) => {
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

  // SW05 (1/2): with-reader variants for the three "nothing to write" event types. The routing
  // table above tests them without STRIPE_SECRET_KEY; these confirm that binding the key routes
  // through syncSubscription and writes Stripe's current subscription state rather than logging
  // "nothing to write". A test-message assertion tied to log text cannot prove this.
  it.each<[string, Record<string, unknown>]>([
    ['checkout.session.expired', checkoutObject()],
    ['checkout.session.async_payment_failed', checkoutObject()],
    ['invoice.payment_action_required', { customer: 'cus_1', subscription: 'sub_1' }],
  ])('%s: with STRIPE_SECRET_KEY bound the cron writes Stripe\'s current subscription state', async (eventType, object) => {
    const w = world(
      {
        'GET webhook_dead_letters': okRows([
          deadLetter({
            id: 'dl_reader',
            stripe_event_id: 'evt_reader',
            event_type: eventType,
            payload: stripeEvent('evt_reader', eventType, object),
          }),
        ]),
      },
      // Stripe returns the subscription as past_due; a non-terminal status skips the stale check.
      async () => Response.json(subscriptionObject({ status: 'past_due' })),
    );

    await runCron({ ...MOCK_ENV, STRIPE_SECRET_KEY: 'sk_test_1' });

    // The handler wrote Stripe's copy, not the "nothing to write" branch.
    expect(firstRow(w.supabase.find('POST', 'subscriptions'))).toMatchObject({ stripe_subscription_id: 'sub_1', status: 'past_due' });
    expect(billingWrite(w.supabase)).toMatchObject({ billing_status: 'past_due' });
    expect(deadLetterPatches(w.supabase)).toEqual([expect.objectContaining({ row: 'dl_reader', status: 'resolved' })]);
  });

  // SW05 (2/2): stale-delete guard exercised end-to-end through the cron router, not just at
  // handler level. A dead-lettered customer.subscription.deleted for sub_old while the org's
  // live subscription is sub_new must write nothing (the guard) and still resolve the dead
  // letter (success return from the handler → claimEvent + resolveDeadLetter).
  it('stale delete: a dead-lettered customer.subscription.deleted for sub_old while the org holds sub_new writes nothing but resolves the dead letter', async () => {
    const w = world({
      'GET webhook_dead_letters': okRows([
        deadLetter({
          id: 'dl_stale',
          stripe_event_id: 'evt_stale_del',
          event_type: 'customer.subscription.deleted',
          payload: stripeEvent('evt_stale_del', 'customer.subscription.deleted', subscriptionObject({ id: 'sub_old' })),
        }),
      ]),
      // Org's current live subscription is sub_new, not sub_old.
      'GET subscriptions': okRows([{ stripe_subscription_id: 'sub_new', status: 'active' }]),
    });

    await runCron();

    expect(stateWrites(w)).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('sub_old'));
    // The handler returns { ok: true } despite writing nothing, so the cron logs the event
    // and resolves the dead letter — it is not retried.
    expect(firstRow(w.supabase.find('POST', 'webhook_events_log'))).toMatchObject({ stripe_event_id: 'evt_stale_del' });
    expect(deadLetterPatches(w.supabase)).toEqual([expect.objectContaining({ row: 'dl_stale', status: 'resolved' })]);
  });

  // SW01: stale guard when the org's current subscription is itself terminal.
  // The live query returns null, so the guard falls through to findCurrentSubscriptionId.
  it('stale delete: writes nothing when sub_old is replayed and the org now holds sub_new in a terminal status', async () => {
    const w = world({
      'GET webhook_dead_letters': okRows([
        deadLetter({
          id: 'dl_stale_terminal',
          stripe_event_id: 'evt_stale_terminal',
          event_type: 'customer.subscription.deleted',
          payload: stripeEvent('evt_stale_terminal', 'customer.subscription.deleted', subscriptionObject({ id: 'sub_old' })),
        }),
      ]),
      // findLiveSubscriptionId (has status=neq filters) → no live row.
      // findCurrentSubscriptionId (no status filter) → sub_new row.
      'GET subscriptions': (req) => new Response(
        JSON.stringify(req.url.searchParams.has('status') ? [] : [{ stripe_subscription_id: 'sub_new' }]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    });

    await runCron();

    expect(stateWrites(w)).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('sub_old'));
    expect(firstRow(w.supabase.find('POST', 'webhook_events_log'))).toMatchObject({ stripe_event_id: 'evt_stale_terminal' });
    expect(deadLetterPatches(w.supabase)).toEqual([expect.objectContaining({ row: 'dl_stale_terminal', status: 'resolved' })]);
  });

  it('stale delete: re-queues the dead letter when findCurrentSubscriptionId fails after findLiveSubscriptionId returns null', async () => {
    const w = world({
      'GET webhook_dead_letters': okRows([
        deadLetter({
          id: 'dl_current_err',
          stripe_event_id: 'evt_current_err',
          event_type: 'customer.subscription.deleted',
          payload: stripeEvent('evt_current_err', 'customer.subscription.deleted', subscriptionObject({ id: 'sub_old' })),
        }),
      ]),
      // findLiveSubscriptionId (has status=neq filters) → null; findCurrentSubscriptionId → DB error.
      'GET subscriptions': (req) => req.url.searchParams.has('status')
        ? new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } })
        : new Response('DB down', { status: 500 }),
    });

    await runCron();

    // staleForOrg returns ok:false → handler returns ok:false → cron increments retry and re-queues (not resolved).
    expect(stateWrites(w)).toEqual([]);
    // The dead letter was patched (retry count incremented, stays pending) but NOT resolved.
    expect(deadLetterPatches(w.supabase)).toEqual([expect.objectContaining({ row: 'dl_current_err', status: 'pending' })]);
    expect(w.supabase.find('PATCH', 'webhook_dead_letters')).not.toBeUndefined();
    expect(w.supabase.find('POST', 'webhook_events_log')).toBeUndefined();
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

describe('scheduled: starter customers', () => {
  const STARTER_ENV: Env = { ...MOCK_ENV, STRIPE_SECRET_KEY: 'sk_test_1', STARTER_CUSTOMERS_SINCE: '2026-12-19T00:00:00Z' };

  /** One starter org with no customer; `organizations` answers its id to every read. */
  const starterWorld = (stripe: (...args: unknown[]) => Promise<Response>) =>
    world({ 'GET plans': okRows([{ stripe_price_id: 'price_starter' }]) }, stripe);

  const stripeCreates = async (...args: unknown[]): Promise<Response> =>
    String(args[0]).endsWith('/customers')
      ? Response.json({ id: 'cus_new' })
      : Response.json({ id: 'sub_new', customer: 'cus_new', status: 'active' });

  it('does nothing while STARTER_CUSTOMERS_SINCE is unset', async () => {
    const w = world();

    await runCron({ ...MOCK_ENV, STRIPE_SECRET_KEY: 'sk_test_1' }, STARTER_CUSTOMER_CRON);

    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('STARTER_CUSTOMERS_SINCE unset'));
    expect(w.supabase.requests).toEqual([]);
    expect(w.stripeFetch).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('alerts on a STARTER_CUSTOMERS_SINCE that is not a time', async () => {
    const w = world();

    await runCron({ ...STARTER_ENV, STARTER_CUSTOMERS_SINCE: 'true' }, STARTER_CUSTOMER_CRON);

    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/^ALERT stripe_starter_customer_failed .*"step":"config".*ISO-8601/));
    expect(w.supabase.requests).toEqual([]);
    expect(w.stripeFetch).not.toHaveBeenCalled();
  });

  it('alerts when it is switched on with STRIPE_SECRET_KEY unbound', async () => {
    const w = world();

    await runCron({ ...STARTER_ENV, STRIPE_SECRET_KEY: undefined }, STARTER_CUSTOMER_CRON);

    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/^ALERT stripe_starter_customer_failed .*STRIPE_SECRET_KEY is unbound/));
    expect(w.supabase.requests).toEqual([]);
  });

  it('creates the customer and subscription in Stripe and links the customer, and drains no dead letter', async () => {
    const w = starterWorld(stripeCreates);

    await runCron(STARTER_ENV, STARTER_CUSTOMER_CRON);

    expect(w.stripeFetch.mock.calls.map(([url]) => String(url))).toEqual([
      'https://api.stripe.com/v1/customers',
      'https://api.stripe.com/v1/subscriptions',
    ]);
    expect(w.stripeFetch.mock.calls[0][1]).toMatchObject({ method: 'POST', headers: { authorization: 'Bearer sk_test_1' } });
    expect(firstRow(w.supabase.find('PATCH', 'organizations'))).toEqual({ stripe_customer_id: 'cus_new' });
    expect(w.trail()).toEqual(['GET plans', 'GET organizations', 'PATCH organizations']);
    expect(logSpy).toHaveBeenCalledWith('Starter customers: 1 created of 1 orgs found');
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('alerts with the org and the step when Stripe refuses', async () => {
    const w = starterWorld(async () => new Response('{}', { status: 403 }));

    await runCron(STARTER_ENV, STARTER_CUSTOMER_CRON);

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`^ALERT stripe_starter_customer_failed .*"step":"create_customer".*HTTP 403.*"orgId":"${ORG_ID}"`)),
    );
    expect(w.supabase.find('PATCH', 'organizations')).toBeUndefined();
    expect(logSpy).toHaveBeenCalledWith('Starter customers: 0 created of 1 orgs found');
  });
});
