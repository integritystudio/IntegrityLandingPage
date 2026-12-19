import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import worker, { type Env } from './index';
import { GITHUB_MARKETPLACE_PATH, verifyGithubSignature } from './github-marketplace';
import { hmacSignHex } from '../../lib/crypto';
import { TEST_SUPABASE_URL } from '../../lib/test-helpers/supabase-fetch-stub';
import { takeUnexpected, world } from './test-support';

const SECRET = 'marketplace-secret';
const DELIVERY_ID = '72d3162e-cc78-11e3-81ab-4c9367dc0958';

const ENV: Env = {
  STRIPE_WEBHOOK_SECRET: 'stripe-secret',
  SUPABASE_URL: TEST_SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY: 'test-key',
  GITHUB_MARKETPLACE_WEBHOOK_SECRET: SECRET,
};

function makeMockCtx(): ExecutionContext {
  return { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
}

const sign = async (body: string, secret = SECRET) => `sha256=${await hmacSignHex(secret, body)}`;

/** A `marketplace_purchase` payload with the fields GitHub sends that the handler reads. */
function purchaseEvent(action: string, over: Record<string, unknown> = {}) {
  return {
    action,
    effective_date: '2026-12-20T00:00:00+00:00',
    sender: { login: 'octocat', id: 1, email: 'octocat@example.com' },
    marketplace_purchase: {
      account: { type: 'Organization', id: 18404719, login: 'octo-org', organization_billing_email: 'billing@example.com' },
      billing_cycle: 'monthly',
      unit_count: 3,
      on_free_trial: false,
      free_trial_ends_on: null,
      next_billing_date: '2027-01-20T00:00:00+00:00',
      plan: { id: 435, name: 'Growth', monthly_price_in_cents: 7900 },
    },
    ...over,
  };
}

interface DeliveryOptions {
  /** `null` omits the header; unset signs the body with the bound secret. */
  signature?: string | null;
  event?: string;
  env?: Env;
}

async function deliver(body: string, options: DeliveryOptions = {}): Promise<Response> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-github-event': options.event ?? 'marketplace_purchase',
    'x-github-delivery': DELIVERY_ID,
  };
  const signature = options.signature === undefined ? await sign(body) : options.signature;
  if (signature !== null) headers['x-hub-signature-256'] = signature;
  return worker.fetch(
    new Request(`https://example.com${GITHUB_MARKETPLACE_PATH}`, { method: 'POST', headers, body }),
    options.env ?? ENV,
    makeMockCtx(),
  );
}

describe('verifyGithubSignature', () => {
  const body = '{"action":"purchased"}';

  it('accepts the sha256 HMAC of the raw body', async () => {
    expect((await verifyGithubSignature(await sign(body), body, SECRET)).ok).toBe(true);
  });

  it('rejects a missing header', async () => {
    expect((await verifyGithubSignature(null, body, SECRET)).ok).toBe(false);
  });

  it('rejects a signature made with another secret', async () => {
    expect((await verifyGithubSignature(await sign(body, 'other-secret'), body, SECRET)).ok).toBe(false);
  });

  it('rejects a signature over a different body', async () => {
    expect((await verifyGithubSignature(await sign(body), `${body} `, SECRET)).ok).toBe(false);
  });

  it('rejects the legacy sha1 header value and a bare hex digest', async () => {
    const hex = await hmacSignHex(SECRET, body);
    expect((await verifyGithubSignature(`sha1=${hex}`, body, SECRET)).ok).toBe(false);
    expect((await verifyGithubSignature(hex, body, SECRET)).ok).toBe(false);
  });

  it('rejects non-hex and empty digests', async () => {
    expect((await verifyGithubSignature('sha256=ZZZZ', body, SECRET)).ok).toBe(false);
    expect((await verifyGithubSignature('sha256=', body, SECRET)).ok).toBe(false);
  });
});

describe(`POST ${GITHUB_MARKETPLACE_PATH}`, () => {
  let error: ReturnType<typeof vi.spyOn>;
  let supabaseTrail: () => string[];

  beforeEach(() => {
    // The route must not reach the database: any Supabase request is a failure below.
    supabaseTrail = world().trail;
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    expect(supabaseTrail()).toEqual([]);
    expect(takeUnexpected()).toEqual([]);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const alerts = (): string[] =>
    (error.mock.calls as unknown[][]).map((call) => String(call[0])).filter((line) => line.startsWith('ALERT '));

  it.each(['purchased', 'changed', 'cancelled'])('%s → 200 and one alert naming the account and plan', async (action) => {
    const response = await deliver(JSON.stringify(purchaseEvent(action)));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, action, alerted: true });
    expect(alerts()).toHaveLength(1);
    const detail = JSON.parse(alerts()[0].replace('ALERT github_marketplace_purchase ', ''));
    expect(detail).toMatchObject({
      deliveryId: DELIVERY_ID,
      action,
      effectiveDate: '2026-12-20T00:00:00+00:00',
      accountId: 18404719,
      accountLogin: 'octo-org',
      accountType: 'Organization',
      planId: 435,
      planName: 'Growth',
      previousPlanId: null,
      unitCount: 3,
    });
  });

  it('changed → the alert carries the previous plan', async () => {
    const event = purchaseEvent('changed', { previous_marketplace_purchase: { plan: { id: 434, name: 'Starter' } } });
    await deliver(JSON.stringify(event));

    expect(alerts()[0]).toContain('"previousPlanId":434');
  });

  it('keeps email addresses out of the alert', async () => {
    await deliver(JSON.stringify(purchaseEvent('purchased')));

    expect(alerts()[0]).not.toContain('@example.com');
  });

  it.each(['pending_change', 'pending_change_cancelled'])('%s → 200, logged, no alert', async (action) => {
    const response = await deliver(JSON.stringify(purchaseEvent(action)));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, action, alerted: false });
    expect(alerts()).toEqual([]);
  });

  it('an action GitHub adds later → alerted, not rejected', async () => {
    const response = await deliver(JSON.stringify(purchaseEvent('paused')));

    expect(response.status).toBe(200);
    expect(alerts()[0]).toContain('"action":"paused"');
  });

  it('ping → 200 without reading the body as a purchase', async () => {
    const response = await deliver(JSON.stringify({ zen: 'Keep it logically awesome.', hook_id: 1 }), { event: 'ping' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, ping: true });
    expect(alerts()).toEqual([]);
  });

  it('another signed event → 200 ignored', async () => {
    const response = await deliver('{}', { event: 'installation' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, ignored: true });
    expect(alerts()).toEqual([]);
  });

  it('missing signature → 401 and no alert', async () => {
    const response = await deliver(JSON.stringify(purchaseEvent('purchased')), { signature: null });

    expect(response.status).toBe(401);
    expect(alerts()).toEqual([]);
  });

  it('a signature from another secret → 401 and no alert', async () => {
    const body = JSON.stringify(purchaseEvent('purchased'));
    const response = await deliver(body, { signature: await sign(body, 'other-secret') });

    expect(response.status).toBe(401);
    expect(alerts()).toEqual([]);
  });

  it('the Stripe secret does not open the route', async () => {
    const body = JSON.stringify(purchaseEvent('purchased'));
    const response = await deliver(body, { signature: await sign(body, ENV.STRIPE_WEBHOOK_SECRET) });

    expect(response.status).toBe(401);
  });

  it.each([undefined, ''])('secret %j → 503 even for a body signed with an empty key', async (unbound) => {
    const body = JSON.stringify(purchaseEvent('purchased'));
    const response = await deliver(body, {
      env: { ...ENV, GITHUB_MARKETPLACE_WEBHOOK_SECRET: unbound },
      signature: 'sha256=' + 'a'.repeat(64),
    });

    expect(response.status).toBe(503);
    expect(alerts()).toEqual([]);
  });

  it('a signed form-encoded body → 400 and an alert that names the content type', async () => {
    const response = await deliver(`payload=${encodeURIComponent(JSON.stringify(purchaseEvent('purchased')))}`);

    expect(response.status).toBe(400);
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toMatch(/^ALERT github_marketplace_unreadable .*application\/json/);
  });

  it('a signed payload without an account id → 422 and an alert naming the field', async () => {
    const event = purchaseEvent('purchased');
    const { id: _id, ...account } = event.marketplace_purchase.account;
    const response = await deliver(JSON.stringify({ ...event, marketplace_purchase: { ...event.marketplace_purchase, account } }));

    expect(response.status).toBe(422);
    expect(alerts()[0]).toMatch(/^ALERT github_marketplace_unreadable .*marketplace_purchase\.account\.id/);
  });

  it('GET → 404', async () => {
    const response = await worker.fetch(new Request(`https://example.com${GITHUB_MARKETPLACE_PATH}`), ENV, makeMockCtx());

    expect(response.status).toBe(404);
  });
});

describe('GET /health', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    [SECRET, true],
    [undefined, false],
  ])('reports whether the Marketplace secret is bound (%j → %j)', async (secret, configured) => {
    world();
    const response = await worker.fetch(
      new Request('https://example.com/health'),
      { ...ENV, GITHUB_MARKETPLACE_WEBHOOK_SECRET: secret },
      makeMockCtx(),
    );

    expect(await response.json()).toMatchObject({ githubMarketplaceConfigured: configured });
  });
});
