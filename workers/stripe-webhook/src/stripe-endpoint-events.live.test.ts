/**
 * The Stripe webhook endpoint subscribes to exactly the events this Worker handles
 * (sign-up review S6). An event the endpoint does not send never arrives, whatever its
 * handler: refunds and disputes had neither until 2026-12-10. A handled event the
 * endpoint omits is silently never applied; an extra one is logged and dropped.
 *
 * Read-only: lists the account's webhook endpoints and compares the one whose URL is the
 * target with HANDLED_EVENT_TYPES.
 *
 * Required env (Doppler): STRIPE_SECRET_KEY — `dev` holds the test-mode key, `prd` the
 *   restricted live key; either needs read access to Webhook Endpoints.
 * Optional env: STRIPE_WEBHOOK_TARGET_URL — defaults to the dev Worker.
 *
 * Run via: npm run test:live (dev); for production,
 *   doppler run --project integrity-studio --config prd -- env \
 *     STRIPE_WEBHOOK_TARGET_URL=https://stripe-webhook.alyshia-b38.workers.dev/webhook \
 *     npx vitest run --config vitest.live.config.ts src/stripe-endpoint-events.live.test.ts
 */

import { describe, expect, it } from 'vitest';
import { HANDLED_EVENT_TYPES } from './events';
import { STRIPE_API_VERSION } from './stripe-api';

declare const process: { env: Record<string, string | undefined> };

const DEFAULT_TARGET_URL = 'https://stripe-webhook-dev.alyshia-b38.workers.dev/webhook';
const SECRET_KEY = process.env['STRIPE_SECRET_KEY'];
const TARGET_URL = process.env['STRIPE_WEBHOOK_TARGET_URL'] ?? DEFAULT_TARGET_URL;

if ((process.env['CI'] ?? process.env['LIVE_TESTS']) && !SECRET_KEY) {
  throw new Error('STRIPE_SECRET_KEY is required when CI or LIVE_TESTS is set');
}

interface WebhookEndpoint { url: string; status: string; enabled_events: string[] }

describe.skipIf(!SECRET_KEY)(`Stripe endpoint for ${TARGET_URL}`, () => {
  it('subscribes to exactly HANDLED_EVENT_TYPES', async () => {
    const response = await fetch('https://api.stripe.com/v1/webhook_endpoints?limit=100', {
      headers: { authorization: `Bearer ${SECRET_KEY}`, 'stripe-version': STRIPE_API_VERSION },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: WebhookEndpoint[] };
    const endpoint = body.data.find((e) => e.url === TARGET_URL);
    expect(endpoint, `no Stripe webhook endpoint for ${TARGET_URL}`).toBeDefined();
    expect(endpoint?.status).toBe('enabled');
    // '*' would send every event type, most of them unhandled; list them instead.
    expect([...(endpoint?.enabled_events ?? [])].sort()).toEqual([...HANDLED_EVENT_TYPES].sort());
  });
});
