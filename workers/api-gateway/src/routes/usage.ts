import { ok } from '../../../lib/http';
import { createSupabaseClient, type SupabaseClient } from '../../../lib/supabase';
import type { Entitlement, UsageBucket as UsageBucketBase } from '../../../lib/types';
import type { EntitlementMap } from '../../../lib/entitlements';
import { buildEntitlementMap, loadPlanForOrgRead, type LoadResult, type OrgRequestContext, type OrgRowRead } from '../lib/helpers';
import { getQuotaStatus, ingestQuotaObjectName, type QuotaStatusResponse } from '../lib/quota';
import { supabaseFailure } from '../lib/coded-errors';

// SupabaseRow requires an index signature; UsageBucketBase does not include one.
type UsageBucket = UsageBucketBase & Record<string, unknown>;

interface UsageHandlerOptions {
  supabaseUrl: string;
  serviceRoleKey: string;
}

interface QuotaStatusHandlerOptions {
  doNamespace: DurableObjectNamespace;
}

/**
 * This month's telemetry ingest, from the quota object `obtool-ingest` counts in. One unit is
 * one authenticated ingest request. Its limit is held apart from the gateway's: the two
 * meters each get the plan's whole allowance, so their counts are never added together.
 */
export interface IngestUsage {
  monthly_used: number;
  /** Null for a plan with no monthly limit, and when `plan_key` is null. */
  monthly_limit: number | null;
  /** The plan the limit came from; null when the org has never sent telemetry. */
  plan_key: string | null;
}

export interface UsageSummaryPayload {
  org_id: string;
  period_start: string;
  buckets: UsageBucket[];
  /** Null when the count could not be read, which is not the same as no telemetry. */
  ingest: IngestUsage | null;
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

/** The org's ingest count. Never throws: the rest of the summary is served without it. */
async function loadIngestUsage(doNamespace: DurableObjectNamespace, orgId: string): Promise<IngestUsage | null> {
  try {
    const status = await getQuotaStatus(doNamespace, ingestQuotaObjectName(orgId));
    if (!('planKey' in status)) return { monthly_used: 0, monthly_limit: null, plan_key: null };
    return { monthly_used: status.monthlyUsed, monthly_limit: status.monthlyLimit, plan_key: status.planKey };
  } catch (error) {
    console.error('[usage] ingest usage read failed', error);
    return null;
  }
}

/**
 * The month-to-date usage buckets for an org, and its telemetry ingest count. The buckets
 * come from `usage_events`, which `obtool-ingest` does not write, so telemetry is in `ingest`
 * alone. Shared by `GET /v1/orgs/:id/usage/summary` and its staff twin; authorisation is the
 * caller's.
 */
export async function loadUsageSummary(
  sb: SupabaseClient,
  doNamespace: DurableObjectNamespace,
  orgId: string,
): Promise<LoadResult<UsageSummaryPayload>> {
  const monthStart = usageMonthStart(new Date());

  // Read in pages: an org that reports many metric keys passes the server's row cap within
  // the month, and a plain `query` would return the newest rows only, as if they were all.
  // `metric_key` completes the order, so that it identifies a row and the pages do not overlap.
  const buckets = sb.queryAll<UsageBucket>('usage_buckets_daily', {
    select: USAGE_BUCKET_SELECT,
    filters: [
      { column: 'organization_id', operator: 'eq', value: orgId },
      { column: 'bucket_date', operator: 'gte', value: monthStart },
    ],
    order: [{ column: 'bucket_date', ascending: false }, { column: 'metric_key' }],
  });
  const [result, ingest] = await Promise.all([buckets, loadIngestUsage(doNamespace, orgId)]);

  if (!result.ok) {
    return { ok: false, error: supabaseFailure('Failed to load usage data', result.error) };
  }

  return { ok: true, data: { org_id: orgId, period_start: monthStart, buckets: result.data, ingest } };
}

/** An org's plan projection overlaid with its explicit `entitlements` rows (UA01). */
export async function loadEntitlements(
  sb: SupabaseClient,
  orgId: string,
  /** The org row as read for this request: by the router for a customer, by the staff check for staff. */
  org: OrgRowRead,
): Promise<LoadResult<EntitlementsPayload>> {
  const [result, plan] = await Promise.all([
    sb.query<Entitlement>('entitlements', {
      filters: [{ column: 'organization_id', operator: 'eq', value: orgId }],
    }),
    loadPlanForOrgRead(sb, orgId, org),
  ]);

  if (!result.ok) {
    return { ok: false, error: supabaseFailure('Failed to load entitlements', result.error) };
  }

  return { ok: true, data: { org_id: orgId, entitlements: buildEntitlementMap(result.data, plan) } };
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

export async function handleUsageSummary(
  ctx: OrgRequestContext,
  opts: UsageHandlerOptions & QuotaStatusHandlerOptions,
): Promise<Response> {
  const sb = createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey);
  const summary = await loadUsageSummary(sb, opts.doNamespace, ctx.orgId);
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
