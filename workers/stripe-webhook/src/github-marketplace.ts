import { z } from 'zod';
import { hmacVerify } from '../../lib/crypto';
import { hexToBytes } from '../../lib/hex-utils';
import { badRequest, ok, serviceUnavailable, unauthorized, unprocessableEntity } from '../../lib/http';
import { alert } from './alert';

/**
 * GitHub Marketplace plan changes (`marketplace_purchase`), delivered by the webhook set on
 * the app's Marketplace listing page. That webhook is separate from the app's own.
 *
 * What this does today: verify GitHub's signature, validate the payload and raise an
 * `ALERT github_marketplace_purchase` for an operator. It writes no billing state, like the
 * refund and dispute handlers in `handlers/lifecycle.ts`, because two things it would need
 * do not exist yet:
 *
 * - a link from a GitHub account (`marketplace_purchase.account.id`) to an organization.
 *   Orgs are reached by Stripe customer or by org id in metadata; nothing stores a GitHub id.
 * - a map from a Marketplace plan id to a `plans.key`.
 *
 * Until both exist an operator applies the plan by hand, as for a contract-billed org.
 *
 * GitHub does not resend a failed delivery, so nothing here depends on a retry: an event
 * that cannot be read is alerted and answered with a 4xx, which the listing's webhook page
 * shows as failed and lets an operator redeliver. GitHub's signature carries no timestamp,
 * so a captured delivery can be replayed; the worst a replay does today is repeat an alert.
 * A handler that writes state must be idempotent and must order events by `effective_date`.
 */

/** The route GitHub posts to; the listing's Payload URL ends in this. */
export const GITHUB_MARKETPLACE_PATH = '/github-marketplace';

const MARKETPLACE_PURCHASE_EVENT = 'marketplace_purchase';
const PING_EVENT = 'ping';
const SIGNATURE_PREFIX = 'sha256=';

/**
 * Actions that announce a change for a later date and change nothing now: GitHub sends
 * `changed` or `cancelled` on the effective date. Logged, not alerted.
 */
const PENDING_ACTIONS: ReadonlySet<string> = new Set(['pending_change', 'pending_change_cancelled']);

const PlanSchema = z.object({
  id: z.number().int(),
  name: z.string(),
}).passthrough();

const PurchaseSchema = z.object({
  account: z.object({
    id: z.number().int(),
    login: z.string(),
    // `User` or `Organization`.
    type: z.string(),
  }).passthrough(),
  plan: PlanSchema,
  billing_cycle: z.string().nullable().optional(),
  unit_count: z.number().int().nullable().optional(),
  on_free_trial: z.boolean().nullable().optional(),
  next_billing_date: z.string().nullable().optional(),
}).passthrough();

export const MarketplacePurchaseEventSchema = z.object({
  // `purchased`, `changed`, `cancelled`, `pending_change`, `pending_change_cancelled`. A
  // string, not an enum, so an action GitHub adds later is alerted instead of rejected.
  action: z.string().min(1),
  // When the change takes effect: a cancellation or downgrade applies from the next cycle.
  effective_date: z.string(),
  marketplace_purchase: PurchaseSchema,
  // The purchase before a `changed` event.
  previous_marketplace_purchase: z.object({ plan: PlanSchema.optional() }).passthrough().nullable().optional(),
}).passthrough();

export type MarketplacePurchaseEvent = z.infer<typeof MarketplacePurchaseEventSchema>;

/**
 * Verify `X-Hub-Signature-256`: `sha256=` plus the lowercase hex HMAC-SHA256 of the raw
 * request body under the listing webhook's secret, compared in constant time.
 */
export async function verifyGithubSignature(
  signatureHeader: string | null,
  rawBody: string,
  webhookSecret: string,
): Promise<{ ok: true } | { ok: false; error: Response }> {
  if (!signatureHeader) {
    return { ok: false, error: unauthorized('Missing x-hub-signature-256 header') };
  }
  if (!signatureHeader.startsWith(SIGNATURE_PREFIX)) {
    return { ok: false, error: unauthorized('Invalid x-hub-signature-256 format') };
  }
  const signature = hexToBytes(signatureHeader.slice(SIGNATURE_PREFIX.length));
  if (!signature || !(await hmacVerify(webhookSecret, signature, rawBody))) {
    return { ok: false, error: unauthorized('Invalid GitHub signature') };
  }
  return { ok: true };
}

/**
 * What an operator needs to apply the change. No email: `sender.email` and the account's
 * `organization_billing_email` stay out of the log line.
 */
function alertDetail(event: MarketplacePurchaseEvent, deliveryId: string | null): Record<string, unknown> {
  const purchase = event.marketplace_purchase;
  return {
    deliveryId,
    action: event.action,
    effectiveDate: event.effective_date,
    accountId: purchase.account.id,
    accountLogin: purchase.account.login,
    accountType: purchase.account.type,
    planId: purchase.plan.id,
    planName: purchase.plan.name,
    previousPlanId: event.previous_marketplace_purchase?.plan?.id ?? null,
    billingCycle: purchase.billing_cycle ?? null,
    unitCount: purchase.unit_count ?? null,
    onFreeTrial: purchase.on_free_trial ?? null,
  };
}

export async function handleGithubMarketplaceWebhook(
  request: Request,
  webhookSecret: string | undefined,
): Promise<Response> {
  // Fail closed, and before reading the body. Not an ALERT: this path is reachable
  // unsigned, and `/health` reports `githubMarketplaceConfigured` for the deploy check.
  if (!webhookSecret) {
    console.error('GITHUB_MARKETPLACE_WEBHOOK_SECRET unbound: rejecting a GitHub Marketplace delivery');
    return serviceUnavailable('GitHub Marketplace webhook is not configured');
  }

  const rawBody = await request.text();
  const verifyResult = await verifyGithubSignature(request.headers.get('x-hub-signature-256'), rawBody, webhookSecret);
  if (!verifyResult.ok) return verifyResult.error;

  // Everything below is signed by GitHub, so an alert here cannot be forged.
  const deliveryId = request.headers.get('x-github-delivery');
  const eventName = request.headers.get('x-github-event');

  if (eventName === PING_EVENT) {
    console.log(`GitHub Marketplace webhook ping (delivery ${deliveryId})`);
    return ok({ ok: true, ping: true });
  }
  if (eventName !== MARKETPLACE_PURCHASE_EVENT) {
    console.log(`Ignoring GitHub event ${eventName} (delivery ${deliveryId})`);
    return ok({ ok: true, ignored: true });
  }

  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    // A form-encoded delivery (`payload=…`) lands here: the listing's content type must be
    // application/json.
    alert('github_marketplace_unreadable', { deliveryId, error: 'body is not JSON; set the content type to application/json' });
    return badRequest('Invalid JSON in request body');
  }

  const parsed = MarketplacePurchaseEventSchema.safeParse(body);
  if (!parsed.success) {
    const error = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    alert('github_marketplace_unreadable', { deliveryId, error });
    return unprocessableEntity('Invalid marketplace_purchase payload');
  }

  const event = parsed.data;
  const detail = alertDetail(event, deliveryId);
  if (PENDING_ACTIONS.has(event.action)) {
    console.log(`GitHub Marketplace ${event.action}: ${JSON.stringify(detail)}`);
    return ok({ ok: true, action: event.action, alerted: false });
  }

  alert('github_marketplace_purchase', detail);
  return ok({ ok: true, action: event.action, alerted: true });
}
