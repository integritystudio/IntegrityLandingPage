/**
 * Test adapters for the `/v1/orgs/:id/*` handlers. In production the router authenticates the
 * caller, checks membership and reads the org row, then hands the handler an
 * `OrgRequestContext`. These adapters do the same against the stubbed Supabase and keep the
 * request-shaped signature the route tests were written against, so a test exercises what the
 * router and the handler do together.
 */
import { createSupabaseClient } from '../../../lib/supabase';
import { preVerifyToken, readOrgRow, type OrgRequestContext, type UserTokenOptions } from '../lib/helpers';
import * as orgs from '../routes/orgs';
import * as usage from '../routes/usage';
import * as apiKeys from '../routes/api-keys';

interface RoutedOptions extends UserTokenOptions {
  supabaseUrl: string;
  serviceRoleKey: string;
  hmacSecret?: string;
}

/** What the router does before dispatching an org route, then the handler. */
export async function routed(
  request: Request,
  orgId: string,
  opts: RoutedOptions,
  handler: (ctx: OrgRequestContext) => Promise<Response>,
): Promise<Response> {
  const pre = await preVerifyToken(request, { ...opts, orgId });
  if (!pre.ok) return pre.error;
  const org = await readOrgRow(createSupabaseClient(opts.supabaseUrl, opts.serviceRoleKey), orgId);
  return handler({ orgId, caller: pre.caller, org });
}

type Opts<F extends (...args: never[]) => unknown> = Parameters<F> extends [...unknown[], infer O] ? O & RoutedOptions : never;

export const handleOrgDashboard = (req: Request, orgId: string, opts: Opts<typeof orgs.handleOrgDashboard>) =>
  routed(req, orgId, opts, (ctx) => orgs.handleOrgDashboard(ctx, opts));
export const handleOrgBillingStatus = (req: Request, orgId: string, opts: Opts<typeof orgs.handleOrgBillingStatus>) =>
  routed(req, orgId, opts, (ctx) => orgs.handleOrgBillingStatus(ctx, opts));
export const handleBillingPortal = (req: Request, orgId: string, opts: Opts<typeof orgs.handleBillingPortal>) =>
  routed(req, orgId, opts, (ctx) => orgs.handleBillingPortal(ctx, opts));
export const handleCreateCheckoutSession = (req: Request, orgId: string, opts: Opts<typeof orgs.handleCreateCheckoutSession>) =>
  routed(req, orgId, opts, (ctx) => orgs.handleCreateCheckoutSession(req, ctx, opts));
export const handleUsageSummary = (req: Request, orgId: string, opts: Opts<typeof usage.handleUsageSummary>) =>
  routed(req, orgId, opts, (ctx) => usage.handleUsageSummary(ctx, opts));
export const handleOrgEntitlements = (req: Request, orgId: string, opts: Opts<typeof usage.handleOrgEntitlements>) =>
  routed(req, orgId, opts, (ctx) => usage.handleOrgEntitlements(ctx, opts));
export const handleQuotaStatus = (req: Request, orgId: string, opts: Opts<typeof usage.handleQuotaStatus>) =>
  routed(req, orgId, opts, (ctx) => usage.handleQuotaStatus(ctx, opts));
export const handleCreateApiKey = (req: Request, orgId: string, opts: Opts<typeof apiKeys.handleCreateApiKey>) =>
  routed(req, orgId, opts, (ctx) => apiKeys.handleCreateApiKey(req, ctx, opts));
export const handleRevokeApiKey = (req: Request, orgId: string, keyId: string, opts: Opts<typeof apiKeys.handleRevokeApiKey>) =>
  routed(req, orgId, opts, (ctx) => apiKeys.handleRevokeApiKey(ctx, keyId, opts));
