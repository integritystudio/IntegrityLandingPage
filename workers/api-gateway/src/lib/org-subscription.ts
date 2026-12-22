import { isTerminalSubscriptionStatus } from '../../../lib/billing';
import type { SupabaseClient } from '../../../lib/supabase';
import { supabaseFailure } from './coded-errors';
import type { LoadResult } from './helpers';

/** The org's Stripe subscription as stripe-webhook mirrors it into `subscriptions`. */
export interface OrgSubscription extends Record<string, unknown> {
  stripe_subscription_id: string;
  status: string;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
}

/**
 * The org's subscription, or null when it has none or its last one has ended: a canceled
 * subscription keeps its row, and that row's period end is not a renewal. One row per org
 * (`subscriptions_organization_id_key`).
 */
export async function loadLiveSubscription(sb: SupabaseClient, orgId: string): Promise<LoadResult<OrgSubscription | null>> {
  const result = await sb.query<OrgSubscription>('subscriptions', {
    select: 'stripe_subscription_id, status, current_period_end, cancel_at_period_end',
    filters: [{ column: 'organization_id', operator: 'eq', value: orgId }],
    limit: 1,
  });
  if (!result.ok) return { ok: false, error: supabaseFailure('Subscriptions query failed', result.error) };
  const row = result.data[0];
  return { ok: true, data: row && !isTerminalSubscriptionStatus(row.status) ? row : null };
}
