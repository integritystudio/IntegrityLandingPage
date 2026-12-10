/**
 * Event types this Worker handles; anything else is logged (live) or abandoned (cron).
 *
 * Also the list the Stripe endpoint must subscribe to, in both modes: an event the
 * endpoint does not send never arrives, whatever the handler (sign-up review S6, where
 * refunds and disputes had neither). `stripe-endpoint-events.live.test.ts` compares the
 * registered endpoints with this list.
 */
export const HANDLED_EVENT_TYPES: ReadonlySet<string> = new Set([
  'checkout.session.completed',
  'checkout.session.expired',
  'checkout.session.async_payment_failed',
  'invoice.paid',
  'invoice.payment_failed',
  'invoice.payment_action_required',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.paused',
  'customer.subscription.resumed',
  'customer.subscription.deleted',
  'customer.deleted',
  'charge.refunded',
  'charge.dispute.created',
  'charge.dispute.closed',
]);
