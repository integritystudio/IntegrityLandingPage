import { ok } from '../../../lib/http';
import { createSupabaseClient, type SupabaseClient } from '../../../lib/supabase';
import type { Entitlement, UsageBucket as UsageBucketBase } from '../../../lib/types';
import type { EntitlementMap, PlanRow } from '../../../lib/entitlements';
import { buildEntitlementMap, loadOrgPlan, loadPlanForOrg, type LoadResult, type OrgRequestContext, type OrgRowRead } from '../lib/helpers';
import { getQuotaStatus, type QuotaStatusResponse } from '../lib/quota';
import { supabaseFailure } from '../lib/coded-errors';

// SupabaseRow requires an index signature; UsageBucketBase does not include one.
type UsageBucket = UsageBucketBase & Record<string, unknown>;

interface UsageHandlerOptions {
  supabaseUrl: string;
  serviceRoleKey: string;
}

interface QuotaStatusHandlerOptions extends UsageHandlerOptions {
  doNamespace: DurableObjectNamespace;
}

export interface UsageSummaryPayload {
  org_id: string;
  period_start: string;
  buckets: UsageBucket[];
}

export interface EntitlementsPayload {
  org_id: string;
  entitlements: EntitlementMap;
}

/** `getQuotaStatus`'s answer, or the fail-open marker when the Durable Object is unavailable. */
export type QuotaStatusPayload =
  | ({ org_id: string } & QuotaStatusResponse)
  | { org_id: string; status: 'uninitialized' };

const USAGE_BUCKET_SELECT = 'organization_id, bucket_date, metric_key, total_quantity, request_count, avg_latency_ms';

/**
 * The first day of the current UTC month, `YYYY-MM-01` — the window every usage read covers.
 *
 * Built by formatting the UTC parts rather than via `new Date(y, m, 1).toISOString()`: that
 * constructor reads its arguments as *local* time, so in any zone ahead of UTC local midnight on
 * the 1st is still the previous month in UTC, and the filter sweeps that day's buckets into the
 * month-to-date total. Workers run in UTC, so only developer machines east of UTC saw it (TS06).
 * Pinned by a test that runs under Asia/Tokyo.
 */
export function usageMonthStart(now: Date): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

/**
 * The month-to-date usage buckets for an org. Shared by `GET /v1/orgs/:id/usage/summary`
 * and its staff twin; authorisation is the caller's.
 */
export async function loadUsageSummary(sb: SupabaseClient, orgId: string): Promise<LoadResult<UsageSummaryPayload>> {
  const monthStart = usageMonthStart(new Date());

  // Read in pages: an org that reports many metric keys passes the server's row cap within
  // the month, and a plain `query` would return the newest rows only, as if they were all.
  // `metric_key` completes the order, so that it identifies a row and the pages do not overlap.
  const result = await sb.queryAll<UsageBucket>('usage_buckets_daily', {
    select: USAGE_BUCKET_SELECT,
    filters: [
      { column: 'organization_id', operator: 'eq', value: orgId },
      { column: 'bucket_date', operator: 'gte', value: monthStart },
    ],
    order: [{ column: 'bucket_date', ascending: false }, { column: 'metric_key' }],
  });

  if (!result.ok) {
    return { ok: false, error: supabaseFailure('Failed to load usage data', result.error) };
  }

  return { ok: true, data: { org_id: orgId, period_start: monthStart, buckets: result.data } };
}

/** An org's plan projection overlaid with its explicit `entitlements` rows (UA01). */
export async function loadEntitlements(
  sb: SupabaseClient,
  orgId: string,
  /** The org row the router already read for a customer request; the staff twin reads its own. */
  org?: OrgRowRead,
): Promise<LoadResult<EntitlementsPayload>> {
  const [result, plan] = await Promise.all([
    sb.query<Entitlement>('entitlements', {
      filters: [{ column: 'organization_id', operator: 'eq', value: orgId }],
    }),
    org ? planForRead(sb, orgId, org) : loadOrgPlan(sb, orgId),
  ]);

  if (!result.ok) {
    return { ok: false, error: supabaseFailure('Failed to load entitlements', result.error) };
  }

  return { ok: true, data: { org_id: orgId, entitlements: buildEntitlementMap(result.data, plan) } };
}

/** `loadOrgPlan`'s answer for a row already read: null for a missing org or a failed read (logged). */
function planForRead(sb: SupabaseClient, orgId: string, read: OrgRowRead): Promise<PlanRow | null> {
  if (read.status === 'found') return loadPlanForOrg(sb, read.org);
  if (read.status === 'failed') console.error('[entitlements] organization lookup failed for', orgId, read.error);
  return Promise.resolve(null);
}

/**
 * The quota Durable Object's `/status` for an org. A read, never a reservation: the
 * reservation happens in `enforceOrgQuota`, which the router runs for the customer
 * route and skips for the staff twin.
 */
export async function loadQuotaStatus(doNamespace: DurableObjectNamespace, orgId: string): Promise<QuotaStatusPayload> {
  try {
    const status = await getQuotaStatus(doNamespace, orgId);
    return { org_id: orgId, ...status };
  } catch {
    // Fail-open: if DO is unavailable, return uninitialized status
    return { org_id: orgId, status: 'uninitialized' };
  }
}

// The router has authenticated the caller (an API key of this org, or a member's JWT) and read
// the org row; these handlers take what it resolved (OrgRequestContext).

export async function handleUsageSummary(ctx: OrgRequestContext, opts: UsageHandlerOptions): Promise<Response> {
  const sb = createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey);
  const summary = await loadUsageSummary(sb, ctx.orgId);
  return summary.ok ? ok(summary.data) : summary.error;
}

export async function handleOrgEntitlements(ctx: OrgRequestContext, opts: UsageHandlerOptions): Promise<Response> {
  const sb = createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey);
  const entitlements = await loadEntitlements(sb, ctx.orgId, ctx.org);
  return entitlements.ok ? ok(entitlements.data) : entitlements.error;
}

export async function handleQuotaStatus(ctx: OrgRequestContext, opts: QuotaStatusHandlerOptions): Promise<Response> {
  return ok(await loadQuotaStatus(opts.doNamespace, ctx.orgId));
}
