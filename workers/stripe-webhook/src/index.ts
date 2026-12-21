import * as Sentry from '@sentry/cloudflare';
import { notFound, ok, serverError } from '../../lib/http';
import { verifyStripeSignature } from './verify';
import { createSupabaseAdmin, type SupabaseAdmin } from './supabase';
import { handleCheckoutSessionCompleted } from './handlers/checkout';
import { handleSubscriptionUpdated, handleSubscriptionDeleted } from './handlers/subscription';
import { handleInvoicePaid, handleInvoicePaymentActionRequired, handleInvoicePaymentFailed } from './handlers/invoice';
import { handleChargeDispute, handleChargeRefunded, handleCheckoutSessionUnpaid, handleCustomerDeleted } from './handlers/lifecycle';
import type { ApiKeyTier, StripeEvent, HandlerResult } from '../../lib/types';
import { createStarterBillingWriter, createSubscriptionLister, createSubscriptionReader, type SubscriptionReader } from './stripe-api';
import { alert } from './alert';
import { reconcileWithStripe } from './stripe-reconcile';
import { syncStarterCustomers } from './starter-customers';
import { HANDLED_EVENT_TYPES } from './events';
import { GITHUB_MARKETPLACE_PATH, handleGithubMarketplaceWebhook } from './github-marketplace';

/** The daily schedule in wrangler.toml that compares Stripe with `organizations` (S5). */
export const STRIPE_RECONCILE_CRON = '30 6 * * *';

/**
 * The schedule in wrangler.toml that gives new starter orgs a Stripe customer. Every 15
 * minutes, five after the dead-letter retry, so each runs in an invocation of its own.
 */
export const STARTER_CUSTOMER_CRON = '5,20,35,50 * * * *';

export interface Env {
  STRIPE_WEBHOOK_SECRET: string;
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  /**
   * Secret. Lets subscription and invoice events read the subscription's current state
   * from Stripe instead of trusting the event's copy (sign-up review S3). Unset: the
   * handlers write the event's copy, as before, and log each time.
   */
  STRIPE_SECRET_KEY?: string;
  /**
   * Secret. The secret of the webhook on the app's GitHub Marketplace listing page, which
   * signs each `marketplace_purchase` delivery. Unset: the route answers 503.
   */
  GITHUB_MARKETPLACE_WEBHOOK_SECRET?: string;
  /** Secret. Unset disables Sentry reporting; nothing else changes. */
  SENTRY_DSN?: string;
  /** Read by the Sentry SDK itself; set per environment in wrangler.toml. */
  SENTRY_ENVIRONMENT?: string;
  /**
   * Var. An ISO-8601 time: starter orgs created from then on get a Stripe customer on the
   * starter price (starter-customers.ts). Unset: that schedule does nothing. An early
   * enough time also covers the orgs that already exist.
   */
  STARTER_CUSTOMERS_SINCE?: string;
}

/** Attaches the request, body included: a webhook body is a customer's billing record. */
const REQUEST_DATA_INTEGRATION = 'RequestData';

/**
 * What the code captures and unhandled exceptions, with nothing from the request.
 * Breadcrumbs are off too: the console lines they would record name customers and orgs
 * beyond the ids a capture chooses to send.
 */
const sentryOptions = (env: Env): Sentry.CloudflareOptions => ({
  dsn: env.SENTRY_DSN,
  maxBreadcrumbs: 0,
  integrations: (defaults) => defaults.filter((integration) => integration.name !== REQUEST_DATA_INTEGRATION),
});


/** The Stripe reader, when STRIPE_SECRET_KEY is bound. */
function subscriptionReader(env: Env): SubscriptionReader | undefined {
  return env.STRIPE_SECRET_KEY ? createSubscriptionReader(env.STRIPE_SECRET_KEY) : undefined;
}

/** Handlers that only raise an ALERT for an operator and write no subscription state (S6). */
const ALERT_ONLY_EVENT_TYPES: ReadonlySet<string> = new Set([
  'charge.refunded',
  'charge.dispute.created',
  'charge.dispute.closed',
  'customer.deleted',
]);

/**
 * Run the handler for `event`, live or from a dead letter. Every handler that writes a
 * subscription's state gets the price → plan map from the `plans` table, the one
 * api-gateway's checkout prices from; a failed read fails the event, so it is
 * dead-lettered and retried instead of processed without a plan.
 *
 * `loadPlans` lets the dead-letter cron read the map once per run rather than once per letter.
 */
async function dispatchEvent(
  event: StripeEvent,
  db: SupabaseAdmin,
  readSubscription: SubscriptionReader | undefined,
  loadPlans: () => ReturnType<SupabaseAdmin['loadPriceToPlan']> = () => db.loadPriceToPlan(),
): Promise<HandlerResult> {
  if (event.type === 'customer.subscription.deleted') return handleSubscriptionDeleted(event, db);
  if (ALERT_ONLY_EVENT_TYPES.has(event.type)) return dispatchAlertOnly(event, db);

  // Without a reader, checkout and invoice events write no plan, so they need no map.
  const writesPlan = readSubscription !== undefined || event.type.startsWith('customer.subscription.');
  let priceToPlan: Record<string, ApiKeyTier> = {};
  if (writesPlan) {
    const plans = await loadPlans();
    if (!plans.ok) return { ok: false, error: `Failed to load plans: ${plans.error}` };
    // CR38: with no priced plan every price is unmapped, so an entitled subscription is
    // written as UNPAID_PLAN and its event fails (S7).
    if (Object.keys(plans.priceToPlan).length === 0) {
      console.warn(`CR38: plans has no stripe_price_id — every price is unmapped for event ${event.id}`);
    }
    priceToPlan = plans.priceToPlan;
  }

  switch (event.type) {
    case 'checkout.session.completed':
      return handleCheckoutSessionCompleted(event, db, priceToPlan, readSubscription);
    case 'invoice.paid':
      return handleInvoicePaid(event, db, priceToPlan, readSubscription);
    case 'invoice.payment_failed':
      return handleInvoicePaymentFailed(event, db, priceToPlan, readSubscription);
    case 'invoice.payment_action_required':
      return handleInvoicePaymentActionRequired(event, db, priceToPlan, readSubscription);
    case 'checkout.session.expired':
    case 'checkout.session.async_payment_failed':
      return handleCheckoutSessionUnpaid(event, db, priceToPlan, readSubscription);
    // A subscription created outside Checkout sends `created` and no `updated`; both
    // carry the full subscription, so one handler writes the row and the plan. Paused and
    // resumed carry it too, with the new status (`paused` is unentitled).
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.paused':
    case 'customer.subscription.resumed':
      return handleSubscriptionUpdated(event, db, priceToPlan, readSubscription);
    default:
      return { ok: true };
  }
}

/** Refunds, disputes and customer deletion: alert, write nothing (handlers/lifecycle.ts). */
function dispatchAlertOnly(event: StripeEvent, db: SupabaseAdmin): Promise<HandlerResult> {
  switch (event.type) {
    case 'charge.refunded':
      return handleChargeRefunded(event, db);
    case 'customer.deleted':
      return handleCustomerDeleted(event, db);
    default:
      return handleChargeDispute(event);
  }
}

/**
 * Run the handler for a live event. A thrown handler becomes a failed result, so the
 * caller's failure path runs instead of the request erroring out.
 */
async function processEvent(
  event: StripeEvent,
  db: SupabaseAdmin,
  readSubscription: SubscriptionReader | undefined,
): Promise<HandlerResult> {
  if (!HANDLED_EVENT_TYPES.has(event.type)) {
    console.log(`Unhandled Stripe event type: ${event.type}`);
    return { ok: true };
  }
  try {
    return await dispatchEvent(event, db, readSubscription);
  } catch (err) {
    console.error(`CRITICAL: Unhandled exception in handler for event ${event.id} (${event.type}):`, err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Sign-up review S5: an event is answered only once its outcome is durable.
 *
 * Until 2026-12-09 the event was claimed in `webhook_events_log` and answered 200 before
 * its handler ran in `waitUntil`. Stripe then never retried, so a handler cut off by the
 * time limit or a deploy left a claimed, unprocessed event with no dead letter; a failed
 * dead-letter insert was only logged; and a failed un-claim made the cron resolve the
 * dead letter unprocessed. Now, synchronously:
 *
 * - success → the event is logged as processed, then 200. A failed log write answers 500:
 *   Stripe retries and the handler runs again, which is safe because every handler is
 *   idempotent (each writes a state, and with STRIPE_SECRET_KEY bound, Stripe's current one).
 * - failure → a dead letter, then 200; the cron owns the retry, in Stripe's event order.
 *   A failed dead-letter write answers 500, so Stripe keeps the event instead.
 *
 * The log row is written only after success, so "processed" means processed, and the
 * cron's idempotency guard can trust it. Two concurrent deliveries of one event may both
 * run the handler; that is the same idempotent repeat.
 */
async function handleWebhook(request: Request, env: Env): Promise<Response> {
  const rawBody = await request.text();

  const signatureHeader = request.headers.get('stripe-signature');
  const verifyResult = await verifyStripeSignature(
    signatureHeader,
    rawBody,
    env.STRIPE_WEBHOOK_SECRET,
  );

  if (!verifyResult.ok) {
    return verifyResult.error;
  }

  let event: StripeEvent;
  try {
    event = JSON.parse(rawBody) as StripeEvent;
  } catch {
    return serverError('Invalid JSON in request body');
  }

  // Both keys the idempotency log and the dead letters are written under: a body without a
  // string `id` would be looked up as `eq.undefined` and logged under a null key (SW04).
  if (!event.type || typeof event.id !== 'string' || event.id === '') {
    return serverError('Invalid Stripe event');
  }

  const db = createSupabaseAdmin(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);

  const processed = await db.isEventProcessed(event.id);
  if (!processed.ok) {
    return serverError('Failed to check idempotency');
  }
  if (processed.processed) {
    return ok({ ok: true, processed: false, skipped: true, reason: 'already_processed' });
  }

  const result = await processEvent(event, db, subscriptionReader(env));

  if (result.ok) {
    const claimResult = await db.claimEvent(event.id, event.type);
    if (!claimResult.ok) {
      console.error(`Failed to log processed event ${event.id} (${event.type}); answering 500 so Stripe retries:`, claimResult.error);
      return serverError('Failed to record event');
    }
    return ok({ ok: true, processed: true });
  }

  console.error(`Failed to handle Stripe event ${event.type}:`, result.error);
  const deadLetterResult = await db.addDeadLetter(event.id, event.type, event, result.error);
  if (!deadLetterResult.ok) {
    alert('stripe_dead_letter_write_failed', {
      eventId: event.id,
      eventType: event.type,
      handlerError: result.error,
      error: deadLetterResult.error,
    });
    return serverError('Failed to process event');
  }
  return ok({ ok: true, processed: false, deadLettered: true });
}

/**
 * Dead-letter cron: runs every 15 min (DEAD_LETTER_CRON in wrangler.toml).
 * Retries pending dead letters with exponential backoff. It replays only what was
 * dead-lettered; an event Stripe never delivered is found by runStripeReconciliation.
 */
async function runReconciliation(env: Env): Promise<void> {
  const db = createSupabaseAdmin(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  const readSubscription = subscriptionReader(env);
  const pending = await db.fetchPendingDeadLetters(50);
  // One `plans` read serves the whole run; a failed read is not kept, so the next letter retries it.
  let plansRead: ReturnType<SupabaseAdmin['loadPriceToPlan']> | undefined;
  const loadPlans = () => {
    plansRead ??= db.loadPriceToPlan().then((plans) => {
      if (!plans.ok) plansRead = undefined;
      return plans;
    });
    return plansRead;
  };

  // Sort by Stripe event creation time (payload.created, Unix seconds) so retries replay
  // events in the order Stripe originally created them. This prevents billing state
  // regression when e.g. subscription.updated is dead-lettered before subscription.deleted
  // but Stripe's event.created timestamp shows the opposite order.
  const ordered = [...pending].sort((a, b) => {
    const aCreated = (a.payload as { created?: number })?.created ?? 0;
    const bCreated = (b.payload as { created?: number })?.created ?? 0;
    return aCreated - bCreated;
  });

  for (const dl of ordered) {
    try {
      // Idempotency guard: resolve and skip dead letters whose event was already processed (e.g. overlapping cron ticks).
      // Fail-closed on DB error: skip event to prevent double-processing if the outage masks a duplicate.
      const guardResult = await db.isEventProcessed(dl.stripe_event_id);
      if (!guardResult.ok) {
        console.error(`isEventProcessed DB error for ${dl.stripe_event_id}:`, guardResult.error);
        continue;
      }
      if (guardResult.processed) {
        // Recovery path: event was already logged but dead-letter row was not resolved
        // (e.g. resolveDeadLetter failed on a prior run). Clean up now.
        const resolveResult = await db.resolveDeadLetter(dl.id);
        if (!resolveResult.ok) {
          console.error(`Failed to resolve orphaned dead letter ${dl.id}:`, resolveResult.error);
        }
        continue;
      }

      const event = dl.payload as StripeEvent;

      if (!HANDLED_EVENT_TYPES.has(dl.event_type)) {
        await db.abandonDeadLetter(dl.id);
        alert('stripe_dead_letter_abandoned', { deadLetterId: dl.id, eventId: dl.stripe_event_id, eventType: dl.event_type, error: 'no handler' });
        continue;
      }
      const result = await dispatchEvent({ ...event, type: dl.event_type }, db, readSubscription, loadPlans);

      if (result.ok) {
        const claimResult = await db.claimEvent(dl.stripe_event_id, dl.event_type);
        if (!claimResult.ok) {
          // Leave dead-letter pending — do not resolve. Next cron run will retry.
          console.error(`Failed to claim event ${dl.stripe_event_id} (${dl.event_type}):`, claimResult.error);
          continue;
        }
        // claimed=false means another concurrent cron tick already claimed the event —
        // safe to resolve the dead-letter row since the event is now logged.
        // If resolveDeadLetter fails here, the event is already in webhook_events_log.
        // The idempotency guard will detect it as processed on the next run and call
        // resolveDeadLetter again to clean up the orphaned dead-letter row.
        const resolveResult = await db.resolveDeadLetter(dl.id);
        if (!resolveResult.ok) {
          console.error(`Failed to resolve dead letter ${dl.id} for event ${dl.stripe_event_id}:`, resolveResult.error);
        }
      } else {
        const failResult = await db.failDeadLetter(dl.id, dl.retry_count, dl.max_retries, result.error);
        if (!failResult.ok) {
          console.error(`Failed to increment retry count for dead letter ${dl.id}:`, failResult.error);
        } else if (dl.retry_count + 1 >= dl.max_retries) {
          // The last retry failed: nothing will process this event again (S5).
          alert('stripe_dead_letter_abandoned', {
            deadLetterId: dl.id,
            eventId: dl.stripe_event_id,
            eventType: dl.event_type,
            error: result.error,
          });
        }
      }
    } catch (err) {
      console.error(`Reconciliation error for dead letter ${dl.id}:`, err);
    }
  }
}

/**
 * Daily: compare Stripe's live subscriptions with `organizations` and alert on every
 * difference (S5). It reports and writes nothing; see stripe-reconcile.ts.
 */
async function runStripeReconciliation(env: Env): Promise<void> {
  if (!env.STRIPE_SECRET_KEY) {
    console.warn('STRIPE_SECRET_KEY unbound: skipping the daily Stripe reconciliation (S5)');
    return;
  }
  const db = createSupabaseAdmin(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  const report = await reconcileWithStripe(createSubscriptionLister(env.STRIPE_SECRET_KEY), db);
  if (!report.ok) {
    alert('stripe_reconcile_failed', { error: report.error });
    return;
  }
  for (const drift of report.drifts) alert('stripe_reconcile_drift', { ...drift });
  console.log(`Stripe reconciliation: ${report.checkedSubscriptions} subscriptions, ${report.checkedOrgs} orgs, ${report.drifts.length} drifts`);
}

/**
 * Every 15 minutes: give starter orgs created since STARTER_CUSTOMERS_SINCE a Stripe
 * customer on the starter price (starter-customers.ts). Off until that var is set. Once
 * it is, a run that cannot work is an ALERT, not a skip: the operator asked for it.
 */
async function runStarterCustomerSync(env: Env): Promise<void> {
  if (!env.STARTER_CUSTOMERS_SINCE) {
    console.log('STARTER_CUSTOMERS_SINCE unset: starter orgs get no Stripe customer');
    return;
  }
  const since = new Date(env.STARTER_CUSTOMERS_SINCE);
  if (Number.isNaN(since.getTime())) {
    alert('stripe_starter_customer_failed', { step: 'config', error: 'STARTER_CUSTOMERS_SINCE is not an ISO-8601 time' });
    return;
  }
  if (!env.STRIPE_SECRET_KEY) {
    alert('stripe_starter_customer_failed', { step: 'config', error: 'STRIPE_SECRET_KEY is unbound' });
    return;
  }
  const db = createSupabaseAdmin(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  const report = await syncStarterCustomers(createStarterBillingWriter(env.STRIPE_SECRET_KEY), db, since);
  if (report.failure) alert('stripe_starter_customer_failed', { ...report.failure });
  console.log(`Starter customers: ${report.created} created of ${report.candidates} orgs found`);
}

export default Sentry.withSentry(sentryOptions, {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === '/health' && request.method === 'GET') {
      // CR38: an empty map means subscription events cannot write current_plan. Read the
      // table the handlers read, so /health reports what an event would actually get.
      const plans = await createSupabaseAdmin(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY).loadPriceToPlan();
      if (!plans.ok) return serverError('Failed to load plans');
      const planMapSize = Object.keys(plans.priceToPlan).length;
      if (planMapSize === 0) {
        console.warn('CR38: plans has no stripe_price_id — subscription events will not update current_plan');
      }
      return ok({ ok: true, service: 'stripe-webhook', priceToPlanEntries: planMapSize, stripeReadsCurrentState: Boolean(env.STRIPE_SECRET_KEY), githubMarketplaceConfigured: Boolean(env.GITHUB_MARKETPLACE_WEBHOOK_SECRET) });
    }

    if (pathname === '/webhook' && request.method === 'POST') {
      return handleWebhook(request, env);
    }

    if (pathname === GITHUB_MARKETPLACE_PATH && request.method === 'POST') {
      return handleGithubMarketplaceWebhook(request, env.GITHUB_MARKETPLACE_WEBHOOK_SECRET);
    }

    return notFound();
  },

  async scheduled(event: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    if (event.cron === STRIPE_RECONCILE_CRON) {
      await runStripeReconciliation(env);
      return;
    }
    if (event.cron === STARTER_CUSTOMER_CRON) {
      await runStarterCustomerSync(env);
      return;
    }
    await runReconciliation(env);
  },
} satisfies ExportedHandler<Env>);
